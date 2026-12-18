"""OPNsense API client: the firewall itself, its DHCP clients and its ARP table.

OPNsense serves its API under ``/api/<module>/<controller>/<command>`` on the
web GUI's address, with HTTP Basic auth: the API key as user, the secret as
password (System > Access > Users > key icon). Every call here is a GET; a key
whose user only holds the read privileges below is enough.

What is read, as recorded from a live 26.7 (``tests/fixtures/opnsense/26.7``):

- ``core/firmware/status``: ``product.CORE_VERSION``, the release.
- ``interfaces/overview/interfaces_info``: the assigned interfaces, each with
  its ``identifier`` (lan, wan, opt1…), device, address and MAC. They describe
  the firewall, and their MACs are its own, kept out of the client list.
- ``diagnostics/interface/get_arp``: who answered recently. The firewall's own
  addresses are listed as ``permanent``.
- DHCP leases, from whichever server runs: Dnsmasq (the default since 25.7),
  Kea, or ISC (gone from 26.7 core, still answers on older releases). Each is
  asked; one that is not installed answers 404, one installed but stopped
  answers an empty list, so the leases of all of them are merged.

One client is one MAC. A MAC can hold several leases (a renewal with another
client id is a new lease, at another address); its address is the one ARP
sees it at, else its newest lease's. A lease hostname of ``*`` means none.

Identity: ``opnsense-{mac}``, for the clients and for the firewall itself (its
LAN MAC), matched on the MAC after that like UniFi and Omada.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.services.mac_utils import normalize_mac

logger = logging.getLogger(__name__)

# discovery_source values: the firewall itself, and what it sees.
SOURCE_INFRA = "opnsense"
SOURCE_CLIENT = "opnsense-client"
IEEE_PREFIX = "opnsense-"

PATH_FIRMWARE = "/api/core/firmware/status"
PATH_INTERFACES = "/api/interfaces/overview/interfaces_info"
PATH_ARP = "/api/diagnostics/interface/get_arp"
# DHCP server → its lease search. Order is only the order of the properties.
LEASE_PATHS: dict[str, str] = {
    "dnsmasq": "/api/dnsmasq/leases/search",
    "kea": "/api/kea/leases4/search",
    "isc": "/api/dhcpv4/leases/search_lease",
}

_TIMEOUT = httpx.Timeout(15.0, connect=8.0)

# A lease hostname that names nothing.
_NO_HOSTNAME = {"", "*"}

_URL_HINT = "use the address of the OPNsense web GUI, e.g. https://192.168.1.1"
_KEY_HINT = (
    "create one under System > Access > Users, with the key icon of the user; "
    "the API key is the user name, the secret the password"
)


class OpnsenseAuthError(ConnectionError):
    """The firewall refused the key (401), or its user may read nothing useful."""


class OpnsenseApiError(ConnectionError):
    """The firewall could not be reached, or answered something unexpected."""


def normalize_opnsense_url(raw: str) -> str:
    """``scheme://host[:port]`` without trailing slash; a bare host gets ``https://``. ValueError otherwise."""
    value = raw.strip()
    if not value:
        raise ValueError("Enter the OPNsense URL")
    if "://" not in value:
        value = f"https://{value}"
    parts = urlsplit(value)
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        raise ValueError(f"Not an OPNsense URL: {raw!r} — {_URL_HINT}")
    if parts.query or parts.fragment:
        raise ValueError(f"The OPNsense URL takes no query string: {raw!r}")
    # The API lives under /api at the GUI root; a pasted page path is dropped.
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}"


def opnsense_target(url: str) -> str:
    """The host[:port] of a firewall URL, as Scan History lists a run."""
    return urlsplit(url).netloc or url


# --- reading ---------------------------------------------------------------

@dataclass
class OpnsenseSnapshot:
    """What one read of the firewall returned. ``None``: not readable."""

    version: str | None = None
    interfaces: list[dict[str, Any]] | None = None
    arp: list[dict[str, Any]] | None = None
    # DHCP server → its lease rows, only for the servers that answered.
    leases: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    # Endpoints the key's user may not read (403), by path.
    forbidden: list[str] = field(default_factory=list)


def _api_base(url: str) -> str:
    """The prefix every call starts with: http or https, then host[:port] — no path, query or other scheme."""
    try:
        parts = urlsplit(normalize_opnsense_url(url))
    except ValueError as exc:
        raise OpnsenseApiError(str(exc)) from exc
    scheme = "https" if parts.scheme == "https" else "http"
    return f"{scheme}://{parts.netloc}"


class _Api:
    def __init__(self, client: httpx.AsyncClient, url: str) -> None:
        self._client = client
        self._url = _api_base(url)

    async def get(self, path: str, snap: OpnsenseSnapshot) -> Any | None:
        """The JSON answer; None for an endpoint that is absent (404) or forbidden (403)."""
        try:
            r = await self._client.get(self._url + path)
        except httpx.TimeoutException as exc:
            raise OpnsenseApiError(f"OPNsense did not answer in time ({opnsense_target(self._url)})") from exc
        except httpx.ConnectError as exc:
            if "CERTIFICATE_VERIFY_FAILED" in str(exc):
                raise OpnsenseApiError(
                    "The firewall's TLS certificate is not trusted — turn Verify TLS off for a self-signed one"
                ) from exc
            raise OpnsenseApiError(f"Cannot reach {opnsense_target(self._url)} — {_URL_HINT}") from exc
        except httpx.HTTPError as exc:
            raise OpnsenseApiError(f"Cannot reach {opnsense_target(self._url)} — {type(exc).__name__}") from exc
        if r.status_code == 401:
            raise OpnsenseAuthError(f"OPNsense rejected the API key and secret — {_KEY_HINT}")
        if r.status_code == 403:
            snap.forbidden.append(path)
            return None
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            raise OpnsenseApiError(f"OPNsense answered HTTP {r.status_code} to {path}")
        try:
            return r.json()
        except ValueError as exc:
            # A login page instead of JSON: the URL is not the GUI root.
            raise OpnsenseApiError(f"OPNsense answered {path} with no JSON — {_URL_HINT}") from exc


def _rows(body: Any) -> list[dict[str, Any]] | None:
    """The records of a search answer (``{rows: [...]}``) or of a bare list."""
    if isinstance(body, dict):
        body = body.get("rows")
    if isinstance(body, list):
        return [r for r in body if isinstance(r, dict)]
    return None


def _version(body: Any) -> str | None:
    if not isinstance(body, dict):
        return None
    raw = body.get("product")
    product: dict[str, Any] = raw if isinstance(raw, dict) else {}
    value = product.get("CORE_VERSION") or product.get("product_version") or body.get("product_version")
    return str(value) if value else None


async def read_snapshot(client: httpx.AsyncClient, url: str) -> OpnsenseSnapshot:
    """Read everything the importer uses. Raises when nothing useful may be read."""
    api = _Api(client, url)
    snap = OpnsenseSnapshot()
    snap.version = _version(await api.get(PATH_FIRMWARE, snap))
    snap.interfaces = _rows(await api.get(PATH_INTERFACES, snap))
    snap.arp = _rows(await api.get(PATH_ARP, snap))
    for server, path in LEASE_PATHS.items():
        rows = _rows(await api.get(path, snap))
        if rows is not None:
            snap.leases[server] = rows
    if snap.interfaces is None and snap.arp is None and not snap.leases:
        if snap.forbidden:
            raise OpnsenseAuthError(
                "The API key's user may read neither the interfaces, the ARP table nor any DHCP "
                "lease — give it the Diagnostics: ARP Table, Status: DHCP leases and "
                "Interfaces: Overview privileges"
            )
        raise OpnsenseApiError(f"No OPNsense API at {opnsense_target(url)} — {_URL_HINT}")
    return snap


# --- building the inventory ------------------------------------------------

def _prop(key: str, value: str, icon: str | None = None) -> dict[str, Any]:
    """One NodeProperty row, hidden until the user opts in (inventory convention)."""
    return {"key": key, "value": value, "icon": icon, "visible": False}


def _assigned(interfaces: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """The interfaces OPNsense has assigned (lan, wan, optN), loopback aside."""
    return [
        i for i in interfaces or []
        if i.get("identifier") and not str(i.get("device") or "").startswith("lo")
    ]


def own_macs(snap: OpnsenseSnapshot) -> set[str]:
    """The firewall's own MACs: its interfaces', and the ARP entries it pins."""
    macs: set[str] = set()
    for iface in snap.interfaces or []:
        for key in ("macaddr", "macaddr_hw"):
            mac = normalize_mac(iface.get(key))
            if mac:
                macs.add(mac)
    for entry in snap.arp or []:
        if entry.get("permanent"):
            mac = normalize_mac(entry.get("mac"))
            if mac:
                macs.add(mac)
    return macs


def _ipv4(cidr: Any) -> str | None:
    value = str(cidr or "").split("/", 1)[0].strip()
    return value or None


def firewall_device(snap: OpnsenseSnapshot, url: str) -> dict[str, Any] | None:
    """The firewall as one inventory device, keyed on its LAN MAC; None without interfaces."""
    assigned = _assigned(snap.interfaces)
    if not assigned:
        return None
    lan = next((i for i in assigned if i.get("identifier") == "lan"), None)
    anchor = lan or next((i for i in assigned if normalize_mac(i.get("macaddr"))), None)
    mac = normalize_mac((anchor or {}).get("macaddr"))
    if not mac:
        return None

    props: list[dict[str, Any]] = []
    if snap.version:
        props.append(_prop("OPNsense version", snap.version, "CircuitBoard"))
    for iface in assigned:
        parts = [str(iface.get("device") or "")]
        if iface.get("vlan_tag") not in (None, ""):
            parts.append(f"VLAN {iface['vlan_tag']}")
        if iface.get("addr4"):
            parts.append(str(iface["addr4"]))
        if iface.get("status"):
            parts.append(str(iface["status"]))
        name = str(iface.get("description") or iface["identifier"])
        props.append(_prop(f"Interface {name}", " · ".join(p for p in parts if p), "EthernetPort"))

    host = urlsplit(url).hostname or None
    ip = _ipv4((lan or {}).get("addr4")) or host
    return {
        "ieee_address": f"{IEEE_PREFIX}{mac}",
        "mac": mac,
        "ip": ip,
        "hostname": None,
        "label": "OPNsense",
        "type": "firewall",
        "os": f"OPNsense {snap.version}" if snap.version else "OPNsense",
        "vendor": None,
        "model": None,
        "properties": props,
        "source": SOURCE_INFRA,
    }


@dataclass
class _Lease:
    server: str
    ip: str | None
    hostname: str | None
    interface: str | None
    expire: int | None
    reserved: bool


def _lease(server: str, row: dict[str, Any]) -> tuple[str, _Lease] | None:
    """One lease row as (mac, lease); None without a MAC. Field names differ per server."""
    mac = normalize_mac(row.get("hwaddr") or row.get("mac") or row.get("hw_address"))
    if not mac:
        return None
    hostname = str(row.get("hostname") or "").strip()
    expire = row.get("expire") if isinstance(row.get("expire"), int) else None
    # dnsmasq: a list naming the reservation; ISC: type "static"; Kea: a reservation flag.
    reserved = bool(row.get("is_reserved")) or row.get("type") == "static" or bool(row.get("reserved"))
    return mac, _Lease(
        server=server,
        ip=str(row.get("address") or row.get("ip") or "").strip() or None,
        hostname=None if hostname in _NO_HOSTNAME else hostname,
        interface=str(row.get("if_descr") or row.get("descr") or row.get("if") or "").strip() or None,
        expire=expire,
        reserved=reserved,
    )


def _newest(leases: list[_Lease]) -> list[_Lease]:
    """Newest first; a lease with no expiry (a reservation) counts as newest."""
    return sorted(leases, key=lambda lease: lease.expire if lease.expire is not None else 2**63, reverse=True)


def _iso(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def client_devices(
    snap: OpnsenseSnapshot, *, dhcp_clients: bool = True, arp_clients: bool = False
) -> list[dict[str, Any]]:
    """One device per client MAC, from the leases and/or the ARP table, the firewall left out.

    ``dhcp_clients`` brings in every MAC holding a lease; ``arp_clients`` every
    MAC the ARP table lists (fixed addresses, the hypervisor…). Either way a
    device takes what both sources know of it.
    """
    mine = own_macs(snap)

    leases: dict[str, list[_Lease]] = {}
    for server, rows in snap.leases.items():
        for row in rows:
            parsed = _lease(server, row)
            if parsed and parsed[0] not in mine:
                leases.setdefault(parsed[0], []).append(parsed[1])

    arp: dict[str, dict[str, Any]] = {}
    for entry in snap.arp or []:
        mac = normalize_mac(entry.get("mac"))
        if mac and mac not in mine and not entry.get("expired") and not entry.get("permanent"):
            arp.setdefault(mac, entry)

    macs: list[str] = []
    if dhcp_clients:
        macs += list(leases)
    if arp_clients:
        macs += list(arp)
    out: list[dict[str, Any]] = []
    for mac in dict.fromkeys(macs):
        out.append(_client(mac, _newest(leases.get(mac, [])), arp.get(mac)))
    return out


def _client(mac: str, leases: list[_Lease], arp: dict[str, Any] | None) -> dict[str, Any]:
    arp_ip = str((arp or {}).get("ip") or "").strip() or None
    # Live first: the address ARP sees it at, else its newest lease's.
    ip = arp_ip or next((lease.ip for lease in leases if lease.ip), None)
    hostname = (
        next((lease.hostname for lease in leases if lease.hostname), None)
        or (str((arp or {}).get("hostname") or "").strip() or None)
    )
    lease_interfaces = [lease.interface for lease in leases if lease.interface]
    interface = (
        str((arp or {}).get("intf_description") or "").strip()
        or (lease_interfaces[0] if lease_interfaces else None)
    )
    vendor = str((arp or {}).get("manufacturer") or "").strip() or None

    props: list[dict[str, Any]] = []
    if interface:
        props.append(_prop("Firewall interface", interface, "EthernetPort"))
    if leases:
        reserved = any(lease.reserved for lease in leases)
        props.append(_prop("DHCP", "reserved" if reserved else "dynamic", "Network"))
        props.append(_prop("DHCP server", ", ".join(dict.fromkeys(lease.server for lease in leases)), "Server"))
        addresses = list(dict.fromkeys(lease.ip for lease in leases if lease.ip))
        if len(addresses) > 1:
            props.append(_prop("DHCP leases", ", ".join(addresses), "Layers"))
        expire = next((lease.expire for lease in leases if lease.expire is not None), None)
        if expire is not None:
            props.append(_prop("Lease expires", _iso(expire), "Clock"))
    props.append(_prop("Seen by", " + ".join(s for s, on in (("DHCP", leases), ("ARP", arp)) if on), "Eye"))

    return {
        "ieee_address": f"{IEEE_PREFIX}{mac}",
        "mac": mac,
        "ip": ip,
        "hostname": hostname,
        "label": hostname or ip or mac,
        "type": "generic",
        "os": None,
        "vendor": vendor,
        "model": None,
        "properties": props,
        "source": SOURCE_CLIENT,
    }


def build_inventory(
    snap: OpnsenseSnapshot,
    url: str,
    *,
    infrastructure: bool = True,
    dhcp_clients: bool = True,
    arp_clients: bool = False,
) -> list[dict[str, Any]]:
    """The inventory dicts of one snapshot, the firewall first."""
    out: list[dict[str, Any]] = []
    if infrastructure:
        fw = firewall_device(snap, url)
        if fw is not None:
            out.append(fw)
    if dhcp_clients or arp_clients:
        out += client_devices(snap, dhcp_clients=dhcp_clients, arp_clients=arp_clients)
    return out


# --- entry points ----------------------------------------------------------

def _client_for(api_key: str, api_secret: str, verify_tls: bool) -> httpx.AsyncClient:
    return httpx.AsyncClient(auth=(api_key, api_secret), verify=verify_tls, timeout=_TIMEOUT)


async def fetch_opnsense_inventory(
    *,
    url: str,
    api_key: str,
    api_secret: str,
    verify_tls: bool = False,
    infrastructure: bool = True,
    dhcp_clients: bool = True,
    arp_clients: bool = False,
) -> list[dict[str, Any]]:
    """Read the firewall and return its normalized inventory dicts."""
    async with _client_for(api_key, api_secret, verify_tls) as client:
        snap = await read_snapshot(client, url)
    if snap.forbidden:
        logger.info("OPNsense import: the key may not read %s", ", ".join(snap.forbidden))
    return build_inventory(
        snap, url, infrastructure=infrastructure, dhcp_clients=dhcp_clients, arp_clients=arp_clients,
    )


@dataclass(frozen=True)
class OpnsenseCounts:
    infrastructure: int
    clients: int
    dhcp_servers: tuple[str, ...]


async def test_opnsense_connection(
    *,
    url: str,
    api_key: str,
    api_secret: str,
    verify_tls: bool = False,
    infrastructure: bool = True,
    dhcp_clients: bool = True,
    arp_clients: bool = False,
) -> tuple[bool, str, OpnsenseCounts | None]:
    """Check the key and say what an import would bring in."""
    try:
        async with _client_for(api_key, api_secret, verify_tls) as client:
            snap = await read_snapshot(client, url)
    except ConnectionError as exc:
        return False, str(exc), None
    except Exception:
        logger.exception("Unexpected error testing the OPNsense connection")
        return False, "Unexpected error talking to OPNsense", None

    devices = build_inventory(
        snap, url, infrastructure=infrastructure, dhcp_clients=dhcp_clients, arp_clients=arp_clients,
    )
    servers = tuple(s for s, rows in snap.leases.items() if rows)
    counts = OpnsenseCounts(
        infrastructure=sum(1 for d in devices if d["source"] == SOURCE_INFRA),
        clients=sum(1 for d in devices if d["source"] == SOURCE_CLIENT),
        dhcp_servers=servers,
    )
    message = f"Connected to OPNsense {snap.version or ''}".rstrip()
    message += f" — {counts.clients} client(s) to import"
    if servers:
        message += f" (DHCP: {', '.join(servers)})"
    if snap.forbidden:
        message += f"; the key may not read {len(snap.forbidden)} endpoint(s): {', '.join(snap.forbidden)}"
    return True, message, counts
