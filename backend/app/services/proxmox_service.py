"""Proxmox VE inventory service: fetch hosts + VMs + LXC via the PVE REST API.

Mirrors the Zigbee/Z-Wave import pipeline, but talks to the Proxmox VE REST API
(``/api2/json``) over HTTPS with an API token instead of MQTT. It returns plain
homelable node dicts + parent→child edge hints; DB persistence lives in the
route layer (``app.api.routes.proxmox``).

Auth uses a Proxmox **API token** (never a password):
``Authorization: PVEAPIToken=<token_id>=<secret>`` where ``token_id`` looks like
``user@realm!tokenname``. A read-only ``PVEAuditor`` role is all that is needed.
"""

from __future__ import annotations

import logging
import re
from typing import Any

import httpx

from app.services.mac_utils import normalize_mac
from app.services.zigbee_service import merge_zigbee_properties

logger = logging.getLogger(__name__)

# Reuse the zigbee property-merge contract verbatim (same NodeProperty shape +
# visibility-preservation rules) for re-sync updates.
merge_proxmox_properties = merge_zigbee_properties

_CONNECT_TIMEOUT = 8.0
_READ_TIMEOUT = 20.0
_BYTES_PER_GB = 1024 ** 3

# net0 config line: "name=eth0,bridge=vmbr0,ip=192.168.1.5/24,gw=..."
_LXC_IP_RE = re.compile(r"(?:^|,)ip=([0-9]{1,3}(?:\.[0-9]{1,3}){3})(?:/\d+)?")
# NIC MAC inside a net0 string — qemu "virtio=BC:24:11:..,bridge=.." or lxc
# "..,hwaddr=BC:24:11:..,..". A bare 6-octet MAC match works for both forms.
_NET_MAC_RE = re.compile(r"([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})")
_IPV4_RE = re.compile(r"[0-9]{1,3}(?:\.[0-9]{1,3}){3}")
# Container-internal bridges / virtual links whose addresses are not the
# container's LAN address and repeat across guests (docker0 is 172.17.0.1 on
# every Docker host). Skipped by the no-MAC fallback only.
_VIRTUAL_IFACE_RE = re.compile(
    r"^(?:docker\d*|br-|veth|cni|flannel|cali|vxlan|virbr|lxcbr|lxdbr|podman|tun|tap|wg|tailscale|zt)",
    re.IGNORECASE,
)


def _sanitize_proxmox_error(exc: BaseException) -> str:
    """Return a generic, credential-free message for a Proxmox/HTTP error.

    Raw httpx errors can echo the request URL and, worse, an
    ``Authorization: PVEAPIToken=...=<secret>`` header in some stacks. Map known
    patterns to coarse categories so the token never reaches an API client. The
    original exception is logged at WARNING for operators.
    """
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
    """The guest's LAN IPv4 from a qemu guest-agent interfaces reply.

    Prefer the interface whose ``hardware-address`` is the NIC MAC from the
    guest ``/config`` — the agent lists every interface, and on a guest running
    Docker/k8s the bridge (``cni0``, ``flannel``, ``docker0``) can come first.
    Those addresses repeat across guests, and a shared address is what let one
    guest's import land on another's inventory row. Fall back to the first
    non-loopback IPv4 when no MAC is known or none matches.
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
    """Live ``(ip, mac)`` of a running container from ``/lxc/{vmid}/interfaces``.

    Covers ``ip=dhcp`` containers, whose config holds no address — e.g. a fixed
    address handed out by a router's static DHCP mapping. Prefer the interface
    whose ``hwaddr`` is the ``net0`` MAC: a container running Docker lists
    ``docker0`` / ``br-*`` bridges whose addresses repeat across guests. If that
    interface is listed but has no IPv4 yet (link still coming up), return no IP
    so the caller keeps the static config address rather than a bridge's.

    With no ``net0`` MAC, or none listed, fall back to the first usable IPv4 on
    an interface that is not a known bridge / virtual link
    (``_VIRTUAL_IFACE_RE``); loopback and link-local are never used. The
    returned MAC is the one of the interface the IP came from, so a ``net0``
    without ``hwaddr`` still yields one.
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
    """Parse the NIC MAC from a qemu/lxc ``net0`` config string (normalized).

    Works agent-free for both guest kinds and for stopped guests — the sole
    identity we can reliably cross-match against an ARP-scanned device.
    """
    if not config_payload:
        return None
    net0 = config_payload.get("net0")
    if not isinstance(net0, str):
        return None
    match = _NET_MAC_RE.search(net0)
    return normalize_mac(match.group(1)) if match else None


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
    """Build a NodeProperty list for a Proxmox device (specs + identity).

    Icons match the existing hardware-property convention (``Cpu`` /
    ``MemoryStick`` / ``HardDrive``). All rows default ``visible=False`` — the
    user opts in from the right panel, same as the mesh importers."""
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
    props.append({"key": "Source", "value": "Proxmox VE", "icon": None, "visible": False})
    return props


def build_proxmox_cluster_links(nodes: list[dict[str, Any]]) -> list[tuple[str, str]]:
    """Chain host nodes (``type == 'proxmox'``) into cluster links.

    Hosts from one import belong to the same cluster, so they are linked
    host↔host (rendered as ``cluster`` edges via left/right handles, distinct
    from the vertical host→guest ``virtual`` edges). Returns consecutive
    ``(source_ieee, target_ieee)`` pairs, or ``[]`` for a single host. Mirrors
    the frontend ``buildProxmoxClusterEdges``.
    """
    hosts = [n["ieee_address"] for n in nodes if n.get("type") == "proxmox" and n.get("ieee_address")]
    if len(hosts) < 2:
        return []
    return [(hosts[i], hosts[i + 1]) for i in range(len(hosts) - 1)]


def _parse_inventory(
    hosts_raw: list[dict[str, Any]],
    guests_by_host: dict[str, list[dict[str, Any]]],
    scope: str = "",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Assemble (nodes, edges) from fetched host + guest data.

    ``guests_by_host`` maps host name → list of already-normalized guest node
    dicts. Edges are one host→guest link per guest (materialized as canvas
    edges on approval, mirroring the zigbee/zwave link mechanism).
    """
    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    seen: set[str] = set()

    for raw in hosts_raw:
        host = _host_node(raw, scope)
        if host is None or host["id"] in seen:
            continue
        seen.add(host["id"])
        nodes.append(host)

    for host_name, guests in guests_by_host.items():
        host_ieee = _host_ieee(host_name, scope)
        for guest in guests:
            if guest["id"] in seen:
                continue
            seen.add(guest["id"])
            nodes.append(guest)
            edges.append({"source": host_ieee, "target": guest["id"]})

    return nodes, edges


async def _get_json(client: httpx.AsyncClient, path: str) -> Any:
    resp = await client.get(path)
    resp.raise_for_status()
    return resp.json().get("data")


async def _token_has_permissions(client: httpx.AsyncClient) -> bool:
    """True if the API token holds *any* ACL.

    Proxmox list endpoints (``/qemu``, ``/lxc``) silently return an empty
    ``200`` when the token lacks ``VM.Audit`` — indistinguishable from a host
    that genuinely has no guests. ``GET /access/permissions`` returns ``{}`` for
    a token with no ACL at all, which is the common misconfiguration (a
    privilege-separated token created without its own permission). Best-effort:
    on any error assume permissions exist so we never block a valid import.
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
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Fetch hosts + VMs + LXC from a Proxmox VE host, return (nodes, edges).

    ``name`` is the configured endpoint name; when set it scopes every
    synthetic id (see ``ProxmoxEndpoint``).

    Raises:
        ConnectionError: transport/DNS/TLS failures (sanitized message).
        ValueError: malformed API response.
    """
    base_url = f"https://{host}:{port}/api2/json"
    timeout = httpx.Timeout(_READ_TIMEOUT, connect=_CONNECT_TIMEOUT)
    guests_by_host: dict[str, list[dict[str, Any]]] = {}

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
                guests_by_host[node_name] = await _fetch_host_guests(client, node_name, name)
    except httpx.HTTPStatusError as exc:
        raise ConnectionError(_sanitize_proxmox_error(exc)) from exc
    except httpx.HTTPError as exc:
        raise ConnectionError(_sanitize_proxmox_error(exc)) from exc

    return _parse_inventory(hosts_raw, guests_by_host, name)


async def _fetch_host_guests(
    client: httpx.AsyncClient, host_name: str, scope: str = ""
) -> list[dict[str, Any]]:
    """Fetch qemu + lxc guests for one host, resolving guest IPs best-effort."""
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
            ip, mac = await _resolve_guest_net(client, host_name, kind, raw)
            node = _guest_node(raw, host_name, kind, ip, mac, scope)
            if node:
                guests.append(node)

    return guests


async def _resolve_guest_net(
    client: httpx.AsyncClient, host_name: str, kind: str, raw: dict[str, Any]
) -> tuple[str | None, str | None]:
    """Best-effort (ip, mac) for a guest. Never raises.

    - MAC comes from the guest ``/config`` net0 line for both kinds (agent-free,
      works for stopped guests) — the cross-source dedup key.
    - IP: qemu → guest agent (running only); lxc → live ``/interfaces`` when
      running (covers ``ip=dhcp``), else the static net0 config.
    Partial results are returned even if a later call fails (e.g. config MAC is
    kept when the qemu agent call errors).
    """
    vmid = raw.get("vmid")
    if vmid is None:
        return None, None
    ip: str | None = None
    mac: str | None = None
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
        # Guest agent not installed / container stopped / no perms / PVE too old
        # for /interfaces. Keep whatever was resolved before the failure.
        pass
    return ip, mac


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
