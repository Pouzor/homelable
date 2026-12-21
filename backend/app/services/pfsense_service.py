"""pfSense API client: the firewall itself, its DHCP clients and its ARP table.

pfSense has no API of its own. This reads the REST API v2 package
(``pfSense-pkg-RESTAPI``, https://pfrest.org), which serves ``/api/v2/...`` on
the web GUI's address. The key comes from System > REST API > Keys and is sent
in the ``X-API-Key`` header. Every call here is a GET. The key uses the
privileges of the user that made it, so a user with read access is enough.

Field names come from the package source (``Models/*.inc``) and were checked
against the answers of one live pfSense 2.9.0-RELEASE. Those answers are the
fixtures under ``tests/fixtures/pfsense/2.9.0``. No other release was tried.

What is read:

- ``system/version``: ``version``, the release.
- ``status/interfaces``: the assigned interfaces, each with its ``name``
  (wan, lan, opt1…), ``descr``, ``hwif`` (device), ``macaddr``, ``ipaddr``,
  ``subnet`` (a netmask such as ``255.255.255.0``) and ``status``. They describe
  the firewall. Their MACs are its own and stay out of the client list.
- ``diagnostics/arp_table``: ``ip_address``, ``mac_address``, ``hostname``,
  ``dnsresolve``, ``interface``, ``permanent`` and ``expires``. ``hostname`` is
  ``?`` on every entry of the live box tested. ``dnsresolve`` holds the
  reverse-DNS name when there is one. The firewall's own addresses are
  ``permanent``. An address the firewall asked for and nobody answered has the
  MAC ``(Incomplete)``: it is not a host and is skipped.
- ``status/dhcp_server/leases``: ``ip``, ``mac``, ``hostname``, ``if``, ``ends``,
  ``active_status`` and ``online_status``.

One client is one MAC. Expired leases are skipped: pfSense keeps listing them
after the device leaves. A MAC can hold several leases (a static mapping and a
dynamic lease, or two interfaces). Its address is the one ARP sees it at, else
its newest lease's. A lease with no end date (a static mapping) counts as the
newest. A hostname of ``*`` or ``?`` means none.

Identity: ``pfsense-{mac}``, for the clients and for the firewall itself (its
LAN MAC). A device matches on that value first, then on the MAC.

Every response wraps its result as ``{"code", "status", "data": ...}``. A list
endpoint puts a list in ``data``. ``system/version`` puts one object there.
"""

from __future__ import annotations

import ipaddress
import logging
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.services.mac_utils import normalize_mac

logger = logging.getLogger(__name__)

# discovery_source values: the firewall itself, and what it sees.
SOURCE_INFRA = "pfsense"
SOURCE_CLIENT = "pfsense-client"
IEEE_PREFIX = "pfsense-"

PATH_VERSION = "/api/v2/system/version"
PATH_INTERFACES = "/api/v2/status/interfaces"
PATH_ARP = "/api/v2/diagnostics/arp_table"
PATH_LEASES = "/api/v2/status/dhcp_server/leases"

_TIMEOUT = httpx.Timeout(15.0, connect=8.0)

# A hostname that names nothing: pfSense shows "*" for a lease and "?" for an ARP entry.
_NO_HOSTNAME = {"", "*", "?"}

_MAC = re.compile(r"^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$", re.IGNORECASE)


def _mac(value: Any) -> str | None:
    """A normalized MAC, or None for anything else: a blank, ``(Incomplete)``, a non-string."""
    if not isinstance(value, str) or not _MAC.match(value.strip()):
        return None
    return normalize_mac(value)


def _prefix(mask: Any) -> str | None:
    """``255.255.255.0`` as ``24``. A bare prefix length passes through. Anything else is None."""
    text = str(mask or "").strip()
    if text.isdigit() and 0 <= int(text) <= 32:
        return text
    try:
        return str(ipaddress.IPv4Network(f"0.0.0.0/{text}").prefixlen)
    except ValueError:
        return None


def _ipv4(value: Any) -> str | None:
    try:
        return str(ipaddress.IPv4Address(str(value or "").strip()))
    except ValueError:
        return None

_URL_HINT = "use the address of the pfSense web GUI, e.g. https://192.168.1.1"
_KEY_HINT = (
    "create one under System > REST API > Keys. "
    "The REST API package must be installed (https://pfrest.org)"
)


class PfsenseAuthError(ConnectionError):
    """The firewall refused the key (401), or its user may read nothing useful."""


class PfsenseApiError(ConnectionError):
    """The firewall could not be reached, or answered something unexpected."""


def normalize_pfsense_url(raw: str) -> str:
    """``scheme://host[:port]`` without trailing slash. A bare host gets ``https://``. ValueError otherwise."""
    value = raw.strip()
    if not value:
        raise ValueError("Enter the pfSense URL")
    if "://" not in value:
        value = f"https://{value}"
    parts = urlsplit(value)
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        raise ValueError(f"Not a pfSense URL: {raw!r} — {_URL_HINT}")
    if parts.query or parts.fragment:
        raise ValueError(f"The pfSense URL takes no query string: {raw!r}")
    if parts.username is not None or parts.password is not None:
        # The URL is shown in Settings and in Scan History. A key does not belong in it.
        raise ValueError("The pfSense URL takes no user name or password: the API key goes in its own field")
    # The API lives under /api at the GUI root. A pasted page path is dropped.
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}"


def pfsense_target(url: str) -> str:
    """The host[:port] of a firewall URL, as Scan History lists a run."""
    return urlsplit(url).netloc or url


# --- reading ---------------------------------------------------------------

@dataclass
class PfsenseSnapshot:
    """What one read of the firewall returned. ``None``: not readable."""

    version: str | None = None
    interfaces: list[dict[str, Any]] | None = None
    arp: list[dict[str, Any]] | None = None
    leases: list[dict[str, Any]] | None = None
    # Endpoints the key's user may not read (403), by path.
    forbidden: list[str] = field(default_factory=list)


def _api_base(url: str) -> str:
    """The prefix every call starts with: http or https, then host[:port]. No path or query."""
    try:
        parts = urlsplit(normalize_pfsense_url(url))
    except ValueError as exc:
        raise PfsenseApiError(str(exc)) from exc
    scheme = "https" if parts.scheme == "https" else "http"
    return f"{scheme}://{parts.netloc}"


class _Api:
    def __init__(self, client: httpx.AsyncClient, url: str) -> None:
        self._client = client
        self._url = _api_base(url)

    async def get(self, path: str, snap: PfsenseSnapshot) -> Any | None:
        """The ``data`` of the answer. None for an endpoint that is absent (404) or forbidden (403)."""
        try:
            r = await self._client.get(self._url + path)
        except httpx.TimeoutException as exc:
            raise PfsenseApiError(f"pfSense did not answer in time ({pfsense_target(self._url)})") from exc
        except httpx.ConnectError as exc:
            if "CERTIFICATE_VERIFY_FAILED" in str(exc):
                raise PfsenseApiError(
                    "The firewall's TLS certificate is not trusted — turn Verify TLS off for a self-signed one"
                ) from exc
            raise PfsenseApiError(f"Cannot reach {pfsense_target(self._url)} — {_URL_HINT}") from exc
        except httpx.HTTPError as exc:
            raise PfsenseApiError(f"Cannot reach {pfsense_target(self._url)} — {type(exc).__name__}") from exc
        if r.status_code == 401:
            raise PfsenseAuthError(f"pfSense rejected the API key — {_KEY_HINT}")
        if r.status_code == 403:
            snap.forbidden.append(path)
            return None
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            raise PfsenseApiError(f"pfSense answered HTTP {r.status_code} to {path}")
        try:
            body = r.json()
        except ValueError as exc:
            # A login page instead of JSON: the URL is not the GUI root.
            raise PfsenseApiError(f"pfSense answered {path} with no JSON — {_URL_HINT}") from exc
        return body.get("data") if isinstance(body, dict) else None


def _rows(data: Any) -> list[dict[str, Any]] | None:
    if isinstance(data, list):
        return [r for r in data if isinstance(r, dict)]
    return None


def _version(data: Any) -> str | None:
    if not isinstance(data, dict):
        return None
    value = data.get("version")
    return str(value) if value else None


async def read_snapshot(client: httpx.AsyncClient, url: str) -> PfsenseSnapshot:
    """Read everything the importer uses. Raises when nothing useful may be read."""
    api = _Api(client, url)
    snap = PfsenseSnapshot()
    snap.version = _version(await api.get(PATH_VERSION, snap))
    snap.interfaces = _rows(await api.get(PATH_INTERFACES, snap))
    snap.arp = _rows(await api.get(PATH_ARP, snap))
    snap.leases = _rows(await api.get(PATH_LEASES, snap))
    if snap.interfaces is None and snap.arp is None and snap.leases is None:
        if snap.forbidden:
            raise PfsenseAuthError(
                "The API key's user may read neither the interfaces, the ARP table nor the DHCP "
                "leases — give it the matching System > REST API privileges"
            )
        raise PfsenseApiError(f"No pfSense REST API at {pfsense_target(url)} — {_URL_HINT}")
    return snap


# --- building the inventory ------------------------------------------------

def _prop(key: str, value: str, icon: str | None = None) -> dict[str, Any]:
    """One NodeProperty row, hidden until the user opts in (inventory convention)."""
    return {"key": key, "value": value, "icon": icon, "visible": False}


def _assigned(interfaces: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """The interfaces pfSense has assigned (wan, lan, optN), loopback aside."""
    return [
        i for i in interfaces or []
        if i.get("name") and not str(i.get("hwif") or "").startswith("lo")
    ]


def own_macs(snap: PfsenseSnapshot) -> set[str]:
    """The firewall's own MACs: its interfaces', and the ARP entries it pins."""
    macs: set[str] = set()
    for iface in snap.interfaces or []:
        mac = _mac(iface.get("macaddr"))
        if mac:
            macs.add(mac)
    for entry in snap.arp or []:
        if entry.get("permanent"):
            mac = _mac(entry.get("mac_address"))
            if mac:
                macs.add(mac)
    return macs


def firewall_device(snap: PfsenseSnapshot, url: str) -> dict[str, Any] | None:
    """The firewall as one inventory device, keyed on its LAN MAC. None without interfaces."""
    assigned = _assigned(snap.interfaces)
    if not assigned:
        return None
    lan = next((i for i in assigned if i.get("name") == "lan"), None)
    anchor = lan or next((i for i in assigned if _mac(i.get("macaddr"))), None)
    mac = _mac((anchor or {}).get("macaddr"))
    if not mac:
        return None

    props: list[dict[str, Any]] = []
    if snap.version:
        props.append(_prop("pfSense version", snap.version, "CircuitBoard"))
    for iface in assigned:
        parts = [str(iface.get("hwif") or "")]
        prefix = _prefix(iface.get("subnet"))
        if iface.get("ipaddr") and prefix:
            parts.append(f"{iface['ipaddr']}/{prefix}")
        elif iface.get("ipaddr"):
            parts.append(str(iface["ipaddr"]))
        if iface.get("status"):
            parts.append(str(iface["status"]))
        name = str(iface.get("descr") or iface["name"])
        props.append(_prop(f"Interface {name}", " · ".join(p for p in parts if p), "EthernetPort"))

    # ``ipaddr`` is "dhcp" on an interface that takes its address from DHCP. Then the address
    # the GUI was reached at is the best there is, if it is an address and not a name.
    ip = _ipv4((lan or {}).get("ipaddr")) or _ipv4(urlsplit(url).hostname)
    return {
        "ieee_address": f"{IEEE_PREFIX}{mac}",
        "mac": mac,
        "ip": ip,
        "hostname": None,
        "label": "pfSense",
        "type": "firewall",
        "os": f"pfSense {snap.version}" if snap.version else "pfSense",
        "vendor": None,
        "model": None,
        "properties": props,
        "source": SOURCE_INFRA,
    }


@dataclass
class _Lease:
    ip: str | None
    hostname: str | None
    interface: str | None
    ends: str | None
    reserved: bool


def _lease(row: dict[str, Any]) -> tuple[str, _Lease] | None:
    """One lease row as (mac, lease). None without a MAC."""
    mac = _mac(row.get("mac"))
    if not mac:
        return None
    hostname = str(row.get("hostname") or "").strip()
    return mac, _Lease(
        ip=str(row.get("ip") or "").strip() or None,
        hostname=None if hostname in _NO_HOSTNAME else hostname,
        interface=str(row.get("if") or "").strip() or None,
        ends=str(row.get("ends") or "").strip() or None,
        reserved=str(row.get("active_status") or "").lower() == "static",
    )


def _newest(leases: list[_Lease]) -> list[_Lease]:
    """Newest first. The end dates (``2026/12/20 19:12:05``) sort as text. No end date is a static mapping."""
    return sorted(leases, key=lambda lease: lease.ends or "9999", reverse=True)


def client_devices(
    snap: PfsenseSnapshot, *, dhcp_clients: bool = True, arp_clients: bool = False
) -> list[dict[str, Any]]:
    """One device per client MAC, from the leases and/or the ARP table, the firewall left out.

    ``dhcp_clients`` brings in every MAC holding a lease. ``arp_clients`` brings in
    every MAC the ARP table lists (fixed addresses, the hypervisor…). Either way a
    device takes what both sources know of it.
    """
    mine = own_macs(snap)

    leases: dict[str, list[_Lease]] = {}
    for row in snap.leases or []:
        # An expired lease is a device that left. The live pfSense keeps them listed.
        if str(row.get("active_status") or "").lower() == "expired":
            continue
        parsed = _lease(row)
        if parsed and parsed[0] not in mine:
            leases.setdefault(parsed[0], []).append(parsed[1])

    arp: dict[str, dict[str, Any]] = {}
    for entry in snap.arp or []:
        mac = _mac(entry.get("mac_address"))
        if mac and mac not in mine and not entry.get("permanent"):
            # A MAC can sit in the table once per interface, VLANs included. Keep the
            # first entry and take the reverse-DNS name from a later one if it lacks one.
            seen = arp.setdefault(mac, dict(entry))
            if not seen.get("dnsresolve") and entry.get("dnsresolve"):
                seen["dnsresolve"] = entry["dnsresolve"]

    macs: list[str] = []
    if dhcp_clients:
        macs += list(leases)
    if arp_clients:
        macs += list(arp)
    return [_client(mac, _newest(leases.get(mac, [])), arp.get(mac)) for mac in dict.fromkeys(macs)]


def _client(mac: str, leases: list[_Lease], arp: dict[str, Any] | None) -> dict[str, Any]:
    arp_ip = str((arp or {}).get("ip_address") or "").strip() or None
    # Live first: the address ARP sees it at, else its newest lease's.
    ip = arp_ip or next((lease.ip for lease in leases if lease.ip), None)
    arp_names = [str((arp or {}).get(key) or "").strip() for key in ("hostname", "dnsresolve")]
    hostname = (
        next((lease.hostname for lease in leases if lease.hostname), None)
        # ``dnsresolve`` is the reverse-DNS name. ``hostname`` is "?" on every entry seen.
        or next((name for name in arp_names if name not in _NO_HOSTNAME), None)
    )
    lease_interfaces = [lease.interface for lease in leases if lease.interface]
    interface = (
        str((arp or {}).get("interface") or "").strip()
        or (lease_interfaces[0] if lease_interfaces else None)
    )

    props: list[dict[str, Any]] = []
    if interface:
        props.append(_prop("Firewall interface", interface, "EthernetPort"))
    if leases:
        props.append(_prop("DHCP", "reserved" if any(lease.reserved for lease in leases) else "dynamic", "Network"))
        addresses = list(dict.fromkeys(lease.ip for lease in leases if lease.ip))
        if len(addresses) > 1:
            props.append(_prop("DHCP leases", ", ".join(addresses), "Layers"))
        ends = next((lease.ends for lease in leases if lease.ends), None)
        if ends:
            props.append(_prop("Lease expires", ends, "Clock"))
    props.append(_prop("Seen by", " + ".join(s for s, on in (("DHCP", leases), ("ARP", arp)) if on), "Eye"))

    return {
        "ieee_address": f"{IEEE_PREFIX}{mac}",
        "mac": mac,
        "ip": ip,
        "hostname": hostname,
        "label": hostname or ip or mac,
        "type": "generic",
        "os": None,
        "vendor": None,
        "model": None,
        "properties": props,
        "source": SOURCE_CLIENT,
    }


def build_inventory(
    snap: PfsenseSnapshot,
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

def _client_for(api_key: str, verify_tls: bool) -> httpx.AsyncClient:
    return httpx.AsyncClient(headers={"X-API-Key": api_key}, verify=verify_tls, timeout=_TIMEOUT)


async def fetch_pfsense_inventory(
    *,
    url: str,
    api_key: str,
    verify_tls: bool = False,
    infrastructure: bool = True,
    dhcp_clients: bool = True,
    arp_clients: bool = False,
) -> list[dict[str, Any]]:
    """Read the firewall and return its normalized inventory dicts."""
    async with _client_for(api_key, verify_tls) as client:
        snap = await read_snapshot(client, url)
    if snap.forbidden:
        logger.info("pfSense import: the key may not read %s", ", ".join(snap.forbidden))
    return build_inventory(
        snap, url, infrastructure=infrastructure, dhcp_clients=dhcp_clients, arp_clients=arp_clients,
    )


@dataclass(frozen=True)
class PfsenseCounts:
    infrastructure: int
    clients: int


async def test_pfsense_connection(
    *,
    url: str,
    api_key: str,
    verify_tls: bool = False,
    infrastructure: bool = True,
    dhcp_clients: bool = True,
    arp_clients: bool = False,
) -> tuple[bool, str, PfsenseCounts | None]:
    """Check the key and say what an import would bring in."""
    try:
        async with _client_for(api_key, verify_tls) as client:
            snap = await read_snapshot(client, url)
    except ConnectionError as exc:
        return False, str(exc), None
    except Exception:
        logger.exception("Unexpected error testing the pfSense connection")
        return False, "Unexpected error talking to pfSense", None

    devices = build_inventory(
        snap, url, infrastructure=infrastructure, dhcp_clients=dhcp_clients, arp_clients=arp_clients,
    )
    counts = PfsenseCounts(
        infrastructure=sum(1 for d in devices if d["source"] == SOURCE_INFRA),
        clients=sum(1 for d in devices if d["source"] == SOURCE_CLIENT),
    )
    message = f"Connected to pfSense {snap.version or ''}".rstrip()
    message += f" — {counts.clients} client(s) to import"
    if snap.forbidden:
        message += f"; the key may not read {len(snap.forbidden)} endpoint(s): {', '.join(snap.forbidden)}"
    return True, message, counts
