"""Proxmox VE inventory: hosts, VMs and LXC via ``/api2/json`` with an API token.

Returns node dicts and host→guest edge hints; persistence is in the route.
With ``include_network`` it also returns each host's bridges, wires guests to
the bridge their NICs sit on (VLAN tag in the link), and lists storage pools
and guest disks as properties.
"""

from __future__ import annotations

import logging
import re
from typing import Any

import httpx

from app.services.mac_utils import normalize_mac
from app.services.zigbee_service import merge_zigbee_properties

logger = logging.getLogger(__name__)

merge_proxmox_properties = merge_zigbee_properties

_CONNECT_TIMEOUT = 8.0
_READ_TIMEOUT = 20.0
_BYTES_PER_GB = 1024 ** 3

# net0 config line: "name=eth0,bridge=vmbr0,ip=192.168.1.5/24,gw=..."
_LXC_IP_RE = re.compile(r"(?:^|,)ip=([0-9]{1,3}(?:\.[0-9]{1,3}){3})(?:/\d+)?")
# NIC MAC in a qemu ("virtio=BC:24:…") or lxc ("hwaddr=BC:24:…") net0 string.
_NET_MAC_RE = re.compile(r"([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})")
_IPV4_RE = re.compile(r"[0-9]{1,3}(?:\.[0-9]{1,3}){3}")
# Bridges whose addresses repeat across guests (docker0 is always 172.17.0.1).
_VIRTUAL_IFACE_RE = re.compile(
    r"^(?:docker\d*|br-|veth|cni|flannel|cali|vxlan|virbr|lxcbr|lxdbr|podman|tun|tap|wg|tailscale|zt)",
    re.IGNORECASE,
)
# Guest config keys: NICs, and the disks of a VM (qemu) or a container (lxc).
_NET_KEY_RE = re.compile(r"^net(\d+)$")
_DISK_KEY_RE = re.compile(r"^(?:(?:scsi|sata|ide|virtio)\d+|efidisk\d+|tpmstate\d+|rootfs|mp\d+)$")
# `/nodes/{n}/network` types drawn as a bridge.
_BRIDGE_TYPES = {"bridge": "Linux bridge", "OVSBridge": "OVS bridge"}


def _sanitize_proxmox_error(exc: BaseException) -> str:
    """A credential-free message for a Proxmox/HTTP error (the raw one can echo the token header)."""
    logger.warning("Proxmox error (sanitized for client): %r", exc)
    if isinstance(exc, httpx.HTTPStatusError):
        code = exc.response.status_code
        if code in (401, 403):
            return "Authentication failed — check the API token and its permissions"
        if code == 404:
            return "Proxmox API path not found — is this a Proxmox VE host?"
        return f"Proxmox API returned HTTP {code}"
    raw = str(exc).lower()
    if "name or service not known" in raw or "getaddrinfo" in raw or "nodename nor servname" in raw:
        return "Proxmox host could not be resolved"
    if "refused" in raw:
        return "Connection refused by Proxmox host"
    if "certificate" in raw or "ssl" in raw or "tls" in raw:
        return "TLS verification failed — enable 'skip TLS verify' for self-signed certs"
    if "timed out" in raw or "timeout" in raw:
        return "Connection to Proxmox host timed out"
    return "Proxmox connection failed"


def _auth_header(token_id: str, token_secret: str) -> dict[str, str]:
    return {"Authorization": f"PVEAPIToken={token_id}={token_secret}"}


def _gb(value: Any) -> float | None:
    """Convert a byte count to GB (1 decimal). None/0 → None."""
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if num <= 0:
        return None
    return round(num / _BYTES_PER_GB, 1)


def _int_or_none(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _guest_type_to_homelable(kind: str) -> str:
    """qemu → vm, lxc → lxc (both existing homelable node types)."""
    return "vm" if kind == "qemu" else "lxc"


def _iface_ipv4(iface: Any) -> str | None:
    """First non-loopback IPv4 of one guest-agent interface entry."""
    if not isinstance(iface, dict):
        return None
    for addr in iface.get("ip-addresses") or []:
        if not isinstance(addr, dict):
            continue
        if addr.get("ip-address-type") != "ipv4":
            continue
        ip = addr.get("ip-address")
        if isinstance(ip, str) and ip and not ip.startswith("127."):
            return ip
    return None


def _extract_qemu_ip(
    agent_payload: dict[str, Any] | None, mac: str | None = None
) -> str | None:
    """The guest's LAN IPv4 from a qemu agent reply: the NIC MAC's interface, else the first non-loopback.

    A Docker/k8s bridge may be listed first, and its address repeats across guests.
    """
    if not agent_payload:
        return None
    result = agent_payload.get("result")
    if not isinstance(result, list):
        return None
    wanted = normalize_mac(mac)
    if wanted:
        for iface in result:
            if not isinstance(iface, dict):
                continue
            if normalize_mac(iface.get("hardware-address")) != wanted:
                continue
            ip = _iface_ipv4(iface)
            if ip:
                return ip
    for iface in result:
        ip = _iface_ipv4(iface)
        if ip:
            return ip
    return None


def _extract_lxc_ip(config_payload: dict[str, Any] | None) -> str | None:
    """Parse a static IPv4 from an LXC ``net0`` config string (skip dhcp)."""
    if not config_payload:
        return None
    net0 = config_payload.get("net0")
    if not isinstance(net0, str):
        return None
    match = _LXC_IP_RE.search(net0)
    return match.group(1) if match else None


def _lxc_iface_ipv4(iface: Any) -> str | None:
    """Non-loopback IPv4 of one ``/lxc/{vmid}/interfaces`` entry (``inet`` is
    ``"a.b.c.d/nn"``), prefix stripped."""
    if not isinstance(iface, dict):
        return None
    inet = iface.get("inet")
    if not isinstance(inet, str):
        return None
    ip = inet.split("/", 1)[0].strip()
    if not _IPV4_RE.fullmatch(ip) or ip.startswith(("127.", "169.254.")):
        return None
    return ip


def _extract_lxc_live_net(
    payload: Any, mac: str | None = None
) -> tuple[str | None, str | None]:
    """Live ``(ip, mac)`` of a running container, for ``ip=dhcp`` configs.

    The ``net0`` MAC's interface wins (no IP if it has none yet); without it, the
    first usable IPv4 off a bridge (``_VIRTUAL_IFACE_RE``). The MAC returned is
    that interface's.
    """
    if not isinstance(payload, list):
        return None, None
    wanted = normalize_mac(mac)
    if wanted:
        for iface in payload:
            if isinstance(iface, dict) and normalize_mac(iface.get("hwaddr")) == wanted:
                return _lxc_iface_ipv4(iface), wanted
    for iface in payload:
        if not isinstance(iface, dict):
            continue
        name = iface.get("name")
        if isinstance(name, str) and _VIRTUAL_IFACE_RE.match(name):
            continue
        ip = _lxc_iface_ipv4(iface)
        if ip:
            return ip, normalize_mac(iface.get("hwaddr"))
    return None, None


def _extract_net_mac(config_payload: dict[str, Any] | None) -> str | None:
    """The normalized NIC MAC from a ``net0`` string — agent-free, so stopped guests have one too."""
    if not config_payload:
        return None
    net0 = config_payload.get("net0")
    if not isinstance(net0, str):
        return None
    match = _NET_MAC_RE.search(net0)
    return normalize_mac(match.group(1)) if match else None


def _config_options(value: str) -> dict[str, str]:
    """``"virtio=AA:…,bridge=vmbr1,tag=150"`` → ``{"virtio": "AA:…", "bridge": "vmbr1", "tag": "150"}``.

    A bare leading value (a disk's ``"local-lvm:vm-110-disk-0"``) lands under ``""``.
    """
    out: dict[str, str] = {}
    for part in value.split(","):
        key, sep, val = part.partition("=")
        if sep:
            out[key.strip()] = val.strip()
        elif part.strip() and "" not in out:
            out[""] = part.strip()
    return out


def _extract_guest_nics(config_payload: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Every ``netN`` of a guest config as ``{name, bridge, tag, trunks}``, in index order.

    A NIC without a bridge (SDN-less ``user`` networking) is skipped.
    """
    if not isinstance(config_payload, dict):
        return []
    nics: list[tuple[int, dict[str, Any]]] = []
    for key, value in config_payload.items():
        match = _NET_KEY_RE.match(str(key))
        if not match or not isinstance(value, str):
            continue
        opts = _config_options(value)
        bridge = opts.get("bridge")
        if not bridge:
            continue
        nics.append((int(match.group(1)), {
            "name": key,
            "bridge": bridge,
            "tag": _int_or_none(opts.get("tag")),
            "trunks": opts.get("trunks") or None,
        }))
    return [nic for _, nic in sorted(nics, key=lambda n: n[0])]


def _extract_guest_disks(config_payload: dict[str, Any] | None) -> list[dict[str, Any]]:
    """The disks of a guest config as ``{name, storage, size}``; CD-ROMs and passthrough skipped."""
    if not isinstance(config_payload, dict):
        return []
    disks: list[dict[str, Any]] = []
    for key in sorted(config_payload, key=str):
        value = config_payload[key]
        if not _DISK_KEY_RE.match(str(key)) or not isinstance(value, str):
            continue
        opts = _config_options(value)
        volume = opts.get("", "")
        storage, sep, _ = volume.partition(":")
        if not sep or not storage or opts.get("media") == "cdrom":
            continue
        disks.append({"name": key, "storage": storage, "size": opts.get("size")})
    return disks


def _nic_label(nic: dict[str, Any]) -> str:
    """``net0``, ``net0 · VLAN 150`` or ``net0 · trunk 10;20``."""
    if nic.get("tag") is not None:
        return f"{nic['name']} · VLAN {nic['tag']}"
    if nic.get("trunks"):
        return f"{nic['name']} · trunk {nic['trunks']}"
    return str(nic["name"])


def _guest_storage_property(disks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A hidden ``Storage`` row (``scsi0 local-lvm 32G, mp0 nas``), or nothing."""
    if not disks:
        return []
    value = ", ".join(
        " ".join(str(p) for p in (d["name"], d["storage"], d.get("size")) if p) for d in disks
    )
    return [{"key": "Storage", "value": value, "icon": "HardDrive", "visible": False}]


def _host_storage_property(pools: Any) -> list[dict[str, Any]]:
    """A hidden ``Storage`` row listing a host's active pools (``local-lvm (lvmthin) 40/832 GB``)."""
    if not isinstance(pools, list):
        return []
    parts: list[str] = []
    for pool in pools:
        if not isinstance(pool, dict) or not pool.get("storage") or pool.get("active") == 0:
            continue
        text = str(pool["storage"])
        if pool.get("type"):
            text += f" ({pool['type']})"
        used, total = _gb(pool.get("used")), _gb(pool.get("total"))
        if total is not None:
            text += f" {used or 0}/{total} GB"
        parts.append(text)
    if not parts:
        return []
    return [{"key": "Storage", "value": ", ".join(parts), "icon": "HardDrive", "visible": False}]


def _bridge_ieee(host_name: str, iface: str, scope: str = "") -> str:
    """Synthetic id of a host bridge: bridges are per host, even in a cluster."""
    return f"pve-bridge-{scope}-{host_name}-{iface}" if scope else f"pve-bridge-{host_name}-{iface}"


def _bridge_nodes(host_name: str, network: Any, scope: str = "") -> list[dict[str, Any]]:
    """Homelable ``switch`` nodes for the bridges of one ``/nodes/{n}/network`` reply.

    No IP and no MAC on purpose: a bridge often holds the host's own address,
    and the inventory would match it to the host by that IP.
    """
    if not isinstance(network, list):
        return []
    vlans: dict[str, list[str]] = {}
    for iface in network:
        if not isinstance(iface, dict) or iface.get("type") != "vlan":
            continue
        raw_dev = iface.get("vlan-raw-device")
        vid = iface.get("vlan-id")
        name = str(iface.get("iface") or "")
        if not raw_dev and "." in name:
            raw_dev, _, vid = name.rpartition(".")
        if raw_dev and vid is not None:
            vlans.setdefault(str(raw_dev), []).append(str(vid))

    nodes: list[dict[str, Any]] = []
    for iface in sorted(
        (i for i in network if isinstance(i, dict)), key=lambda i: str(i.get("iface") or "")
    ):
        kind = _BRIDGE_TYPES.get(str(iface.get("type")))
        name = iface.get("iface")
        if not kind or not name:
            continue
        props: list[dict[str, Any]] = [
            {"key": "Bridge", "value": name, "icon": None, "visible": False},
            {
                "key": "VLAN aware",
                "value": "yes" if iface.get("bridge_vlan_aware") in (1, "1", True) else "no",
                "icon": None,
                "visible": False,
            },
        ]
        ports = iface.get("bridge_ports") or iface.get("ovs_ports")
        if ports:
            props.append({"key": "Ports", "value": str(ports), "icon": None, "visible": False})
        cidr = iface.get("cidr") or iface.get("address")
        if cidr:
            props.append({"key": "Address", "value": str(cidr), "icon": None, "visible": False})
        if vlans.get(name):
            props.append({"key": "VLANs", "value": ", ".join(vlans[name]), "icon": None, "visible": False})
        ieee = _bridge_ieee(host_name, name, scope)
        nodes.append({
            "id": ieee,
            "label": f"{name} ({host_name})",
            "type": "switch",
            "ieee_address": ieee,
            "hostname": None,
            "ip": None,
            "mac": None,
            "status": "offline" if iface.get("active") in (0, "0") else "online",
            "vendor": "Proxmox VE",
            "model": kind,
            "parent_ieee": _host_ieee(host_name, scope),
            "bridge": name,
            "extra_properties": props,
        })
    return nodes


def _host_ieee(host_name: str, scope: str = "") -> str:
    """Synthetic id of a Proxmox host. ``scope`` is the endpoint's ``name``."""
    return f"pve-node-{scope}-{host_name}" if scope else f"pve-node-{host_name}"


def _guest_ieee(host_name: str, vmid: Any, scope: str = "") -> str:
    """Synthetic id of a guest. Scoped, it drops the host name: a VMID is
    unique across a cluster, so the id survives a migration between nodes."""
    return f"pve-{scope}-{vmid}" if scope else f"pve-{host_name}-{vmid}"


def _host_node(raw: dict[str, Any], scope: str = "") -> dict[str, Any] | None:
    """Build a homelable ``proxmox`` host node from a ``/nodes`` entry."""
    name = raw.get("node")
    if not name:
        return None
    ieee = _host_ieee(name, scope)
    return {
        "id": ieee,
        "label": name,
        "type": "proxmox",
        "ieee_address": ieee,
        "hostname": name,
        "ip": raw.get("ip") or None,
        "status": "online" if raw.get("status") == "online" else "offline",
        "cpu_count": _int_or_none(raw.get("maxcpu")),
        "ram_gb": _gb(raw.get("maxmem")),
        "disk_gb": _gb(raw.get("maxdisk")),
        "vendor": "Proxmox VE",
        "model": None,
        "parent_ieee": None,
    }


def _guest_node(
    raw: dict[str, Any],
    host_name: str,
    kind: str,
    ip: str | None,
    mac: str | None = None,
    scope: str = "",
) -> dict[str, Any] | None:
    """Build a homelable vm/lxc node from a ``/qemu`` or ``/lxc`` list entry."""
    vmid = raw.get("vmid")
    if vmid is None:
        return None
    ieee = _guest_ieee(host_name, vmid, scope)
    node_type = _guest_type_to_homelable(kind)
    name = raw.get("name") or f"{node_type}-{vmid}"
    return {
        "id": ieee,
        "label": name,
        "type": node_type,
        "ieee_address": ieee,
        "hostname": name,
        "ip": ip,
        "mac": mac,
        "status": "online" if raw.get("status") == "running" else "offline",
        "cpu_count": _int_or_none(raw.get("maxcpu") or raw.get("cpus")),
        "ram_gb": _gb(raw.get("maxmem")),
        "disk_gb": _gb(raw.get("maxdisk")),
        "vendor": "Proxmox VE",
        "model": kind.upper(),
        "vmid": vmid,
        "parent_ieee": _host_ieee(host_name, scope),
    }


def build_proxmox_properties(node: dict[str, Any]) -> list[dict[str, Any]]:
    """NodeProperty rows for a Proxmox device (specs + identity), hidden by default."""
    props: list[dict[str, Any]] = []
    vmid = node.get("vmid")
    if vmid is not None:
        props.append({"key": "VMID", "value": str(vmid), "icon": None, "visible": False})
    if node.get("model"):
        props.append({"key": "Kind", "value": node["model"], "icon": None, "visible": False})
    if node.get("cpu_count") is not None:
        props.append({"key": "CPU Cores", "value": str(node["cpu_count"]), "icon": "Cpu", "visible": False})
    if node.get("ram_gb") is not None:
        props.append({"key": "RAM", "value": f"{node['ram_gb']} GB", "icon": "MemoryStick", "visible": False})
    if node.get("disk_gb") is not None:
        props.append({"key": "Disk", "value": f"{node['disk_gb']} GB", "icon": "HardDrive", "visible": False})
    # Bridge facts and storage, from an import with the network option on.
    props.extend(node.get("extra_properties") or [])
    props.append({"key": "Source", "value": "Proxmox VE", "icon": None, "visible": False})
    return props


def build_proxmox_cluster_links(nodes: list[dict[str, Any]]) -> list[tuple[str, str]]:
    """Chain one import's hosts into host↔host cluster links; ``[]`` for a single host.

    Mirrors the frontend ``buildProxmoxClusterEdges``.
    """
    hosts = [n["ieee_address"] for n in nodes if n.get("type") == "proxmox" and n.get("ieee_address")]
    if len(hosts) < 2:
        return []
    return [(hosts[i], hosts[i + 1]) for i in range(len(hosts) - 1)]


def _parse_inventory(
    hosts_raw: list[dict[str, Any]],
    guests_by_host: dict[str, list[dict[str, Any]]],
    scope: str = "",
    network_by_host: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Assemble (nodes, edges) from hosts and their normalized guests.

    One host→guest edge per guest — unless ``network_by_host`` (the network
    option) puts the guest on one of its host's bridges: then the path is
    host→bridge→guest, one bridge→guest edge per bridge, labelled with its NICs.
    Bridge edges (host→bridge, bridge→guest) carry ``kind: "bridge"``.
    """
    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    seen: set[str] = set()
    network_by_host = network_by_host or {}

    for raw in hosts_raw:
        host = _host_node(raw, scope)
        if host is None or host["id"] in seen:
            continue
        net = network_by_host.get(raw.get("node") or "")
        if net is not None:
            host["extra_properties"] = _host_storage_property(net.get("storage"))
        seen.add(host["id"])
        nodes.append(host)

    for host_name, guests in guests_by_host.items():
        host_ieee = _host_ieee(host_name, scope)
        bridges: dict[str, str] = {}
        net = network_by_host.get(host_name)
        if net is not None:
            for bridge in _bridge_nodes(host_name, net.get("network"), scope):
                if bridge["id"] in seen:
                    continue
                seen.add(bridge["id"])
                nodes.append(bridge)
                bridges[bridge["bridge"]] = bridge["id"]
                edges.append({"source": host_ieee, "target": bridge["id"], "kind": "bridge"})

        for guest in guests:
            if guest["id"] in seen:
                continue
            seen.add(guest["id"])
            nodes.append(guest)
            by_bridge: dict[str, list[dict[str, Any]]] = {}
            for nic in guest.get("nics") or []:
                if nic["bridge"] in bridges:
                    by_bridge.setdefault(nic["bridge"], []).append(nic)
            if not by_bridge:
                edges.append({"source": host_ieee, "target": guest["id"]})
                continue
            for bridge_name, nics in by_bridge.items():
                tags = {nic["tag"] for nic in nics}
                vlan_id = next(iter(tags)) if len(tags) == 1 else None
                edges.append({
                    "source": bridges[bridge_name],
                    "target": guest["id"],
                    "kind": "bridge",
                    "label": ", ".join(_nic_label(nic) for nic in nics),
                    "edge_type": "vlan" if vlan_id is not None else None,
                    "vlan_id": vlan_id,
                })

    return nodes, edges


async def _get_json(client: httpx.AsyncClient, path: str) -> Any:
    resp = await client.get(path)
    resp.raise_for_status()
    return resp.json().get("data")


async def _token_has_permissions(client: httpx.AsyncClient) -> bool:
    """True if the token holds any ACL (without ``VM.Audit`` guest lists come back empty, not 403).

    Assumes True on error, so a valid import is never blocked.
    """
    try:
        perms = await _get_json(client, "/access/permissions")
    except httpx.HTTPError:
        return True
    return bool(perms) if isinstance(perms, dict) else True


async def fetch_proxmox_inventory(
    host: str,
    port: int,
    token_id: str,
    token_secret: str,
    verify_tls: bool = True,
    name: str = "",
    include_network: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Fetch hosts + VMs + LXC from a Proxmox VE host, return (nodes, edges).

    ``name`` is the configured endpoint name; when set it scopes every
    synthetic id (see ``ProxmoxEndpoint``). ``include_network`` adds bridges,
    guest NIC wiring and storage (see ``_parse_inventory``).

    Raises:
        ConnectionError: transport/DNS/TLS failures (sanitized message).
        ValueError: malformed API response.
    """
    base_url = f"https://{host}:{port}/api2/json"
    timeout = httpx.Timeout(_READ_TIMEOUT, connect=_CONNECT_TIMEOUT)
    guests_by_host: dict[str, list[dict[str, Any]]] = {}
    network_by_host: dict[str, dict[str, Any]] = {}

    try:
        async with httpx.AsyncClient(
            base_url=base_url,
            headers=_auth_header(token_id, token_secret),
            verify=verify_tls,
            timeout=timeout,
        ) as client:
            hosts_raw = await _get_json(client, "/nodes")
            if not isinstance(hosts_raw, list):
                raise ValueError("Malformed /nodes response")

            for host_entry in hosts_raw:
                node_name = host_entry.get("node")
                if not node_name or host_entry.get("status") != "online":
                    # Offline nodes can't be queried for guests; still shown as host.
                    continue
                guests_by_host[node_name] = await _fetch_host_guests(
                    client, node_name, name, include_network
                )
                if include_network:
                    network_by_host[node_name] = await _fetch_host_network(client, node_name)
    except httpx.HTTPStatusError as exc:
        raise ConnectionError(_sanitize_proxmox_error(exc)) from exc
    except httpx.HTTPError as exc:
        raise ConnectionError(_sanitize_proxmox_error(exc)) from exc

    return _parse_inventory(hosts_raw, guests_by_host, name, network_by_host if include_network else None)


async def _fetch_host_network(client: httpx.AsyncClient, host_name: str) -> dict[str, Any]:
    """``{"network": [...], "storage": [...]}`` for one host; a failed call leaves its key ``None``."""
    out: dict[str, Any] = {}
    for key in ("network", "storage"):
        try:
            out[key] = await _get_json(client, f"/nodes/{host_name}/{key}")
        except httpx.HTTPError as exc:
            logger.warning("Proxmox %s list failed for %s: %s", key, host_name, exc)
            out[key] = None
    return out


async def _fetch_host_guests(
    client: httpx.AsyncClient, host_name: str, scope: str = "", include_network: bool = False
) -> list[dict[str, Any]]:
    """Fetch qemu + lxc guests for one host, resolving guest IPs best-effort.

    ``include_network`` keeps each guest's NICs and disks (``nics``, and a
    ``Storage`` row in ``extra_properties``).
    """
    guests: list[dict[str, Any]] = []

    for kind in ("qemu", "lxc"):
        try:
            entries = await _get_json(client, f"/nodes/{host_name}/{kind}")
        except httpx.HTTPError as exc:
            logger.warning("Proxmox %s list failed for %s: %s", kind, host_name, exc)
            continue
        if not isinstance(entries, list):
            continue
        for raw in entries:
            ip, mac, config = await _resolve_guest_net(client, host_name, kind, raw)
            node = _guest_node(raw, host_name, kind, ip, mac, scope)
            if node:
                if include_network:
                    node["nics"] = _extract_guest_nics(config)
                    node["extra_properties"] = _guest_storage_property(_extract_guest_disks(config))
                guests.append(node)

    return guests


async def _resolve_guest_net(
    client: httpx.AsyncClient, host_name: str, kind: str, raw: dict[str, Any]
) -> tuple[str | None, str | None, dict[str, Any] | None]:
    """Best-effort (ip, mac, config) for a guest; never raises, keeps partial results.

    MAC from ``/config``; IP from the agent (qemu) or ``/interfaces`` then
    ``net0`` (lxc), for running guests only.
    """
    vmid = raw.get("vmid")
    if vmid is None:
        return None, None, None
    ip: str | None = None
    mac: str | None = None
    config: Any = None
    try:
        if kind == "qemu":
            config = await _get_json(client, f"/nodes/{host_name}/qemu/{vmid}/config")
            mac = _extract_net_mac(config)
            if raw.get("status") == "running":
                data = await _get_json(
                    client, f"/nodes/{host_name}/qemu/{vmid}/agent/network-get-interfaces"
                )
                ip = _extract_qemu_ip(data, mac)
        else:
            config = await _get_json(client, f"/nodes/{host_name}/lxc/{vmid}/config")
            ip = _extract_lxc_ip(config)
            mac = _extract_net_mac(config)
            if raw.get("status") == "running":
                data = await _get_json(client, f"/nodes/{host_name}/lxc/{vmid}/interfaces")
                live_ip, live_mac = _extract_lxc_live_net(data, mac)
                ip = live_ip or ip
                mac = mac or live_mac
    except httpx.HTTPError:
        # No agent, no permission, or PVE without /interfaces.
        pass
    return ip, mac, config if isinstance(config, dict) else None


async def test_proxmox_connection(
    host: str,
    port: int,
    token_id: str,
    token_secret: str,
    verify_tls: bool = True,
) -> tuple[bool, str]:
    """Quick reachability + auth check via ``GET /version``.

    Returns (connected, message). Never raises credentials outward.
    """
    base_url = f"https://{host}:{port}/api2/json"
    timeout = httpx.Timeout(_READ_TIMEOUT, connect=_CONNECT_TIMEOUT)
    try:
        async with httpx.AsyncClient(
            base_url=base_url,
            headers=_auth_header(token_id, token_secret),
            verify=verify_tls,
            timeout=timeout,
        ) as client:
            data = await _get_json(client, "/version")
            has_perms = await _token_has_permissions(client)
        version = (data or {}).get("version", "?") if isinstance(data, dict) else "?"
        message = f"Connected to Proxmox VE {version}"
        if not has_perms:
            message += (
                " — warning: this API token has no permissions, so VMs and LXC "
                "will not be visible. Assign the PVEAuditor role at path '/' to the "
                "token in Proxmox (Datacenter → Permissions → API Token Permission)."
            )
        return True, message
    except httpx.HTTPError as exc:
        return False, _sanitize_proxmox_error(exc)
    except Exception as exc:  # noqa: BLE001 — surface a safe message, log the rest
        logger.exception("Unexpected error during Proxmox connection test")
        return False, _sanitize_proxmox_error(exc)
