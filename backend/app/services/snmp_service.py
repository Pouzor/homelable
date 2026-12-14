"""SNMP / LLDP link discovery.

Each target (a switch, a router, any SNMP agent with LLDP on) is walked for its
own identity and its LLDP neighbour table. The result is inventory rows for the
targets and their neighbours, and one ``snmp_lldp`` link per pair of devices
that are cabled together, labelled with the ports at both ends.

The module is split so the parsing can be tested on recorded walks:

- :func:`walk_target` is the only I/O: a few GETBULK walks, read-only, with
  numeric OIDs and no MIB lookup. It returns a flat ``{oid: value}`` map, values
  as ``bytes`` (OCTET STRING, IpAddress, BITS), ``int`` or ``str`` (OID).
- :func:`parse_target` reads one such map; :func:`build_inventory` merges the
  targets into devices and oriented links.
- :func:`fetch_snmp_inventory` runs the walks concurrently. One target failing
  never fails the others.

Vendors differ, and these are the known traps:

- ``lldpRemLocalPortNum`` is not always an ``ifIndex``; it is resolved through
  ``lldpLocPortTable`` first (see :func:`_local_port`).
- Chassis and port ids come in several subtypes (MAC, network address, name,
  opaque local value), and OCTET STRINGs may be text or raw bytes.
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import re
from collections import deque
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

from app.services.mac_utils import normalize_mac

logger = logging.getLogger(__name__)

# discovery_source of the inventory rows, and of the links.
SOURCE = "snmp"
SOURCE_LINK = "snmp_lldp"

Value = bytes | int | str
Walk = Mapping[str, Value]

# --- OIDs ---------------------------------------------------------------------

SYSTEM = "1.3.6.1.2.1.1"
SYS_DESCR = "1.3.6.1.2.1.1.1.0"
SYS_NAME = "1.3.6.1.2.1.1.5.0"

IF_DESCR = "1.3.6.1.2.1.2.2.1.2"
IF_NAME = "1.3.6.1.2.1.31.1.1.1.1"
IF_HIGH_SPEED = "1.3.6.1.2.1.31.1.1.1.15"

LLDP = "1.0.8802.1.1.2.1"
LLDP_LOCAL = f"{LLDP}.3"
LOC_CHASSIS_SUBTYPE = f"{LLDP}.3.1.0"
LOC_CHASSIS_ID = f"{LLDP}.3.2.0"
LOC_SYS_NAME = f"{LLDP}.3.3.0"
LOC_SYS_CAP_ENABLED = f"{LLDP}.3.6.0"
LOC_PORT_ENTRY = f"{LLDP}.3.7.1"  # index: lldpLocPortNum
LLDP_REMOTE = f"{LLDP}.4"
REM_ENTRY = f"{LLDP}.4.1.1"  # index: timeMark.localPortNum.remIndex
REM_MAN_ADDR_ENTRY = f"{LLDP}.4.2.1"  # index: timeMark.localPortNum.remIndex.subtype.len.addr…

# lldpLocPortTable columns
_LOC_PORT_ID_SUBTYPE, _LOC_PORT_ID, _LOC_PORT_DESC = 2, 3, 4
# lldpRemTable columns
_REM_CHASSIS_SUBTYPE, _REM_CHASSIS_ID = 4, 5
_REM_PORT_ID_SUBTYPE, _REM_PORT_ID, _REM_PORT_DESC = 6, 7, 8
_REM_SYS_NAME, _REM_SYS_DESC, _REM_SYS_CAP_ENABLED = 9, 10, 12

# LldpChassisIdSubtype / LldpPortIdSubtype values used here.
_CHASSIS_MAC, _CHASSIS_NETWORK_ADDRESS = 4, 5
_PORT_ALIAS, _PORT_MAC, _PORT_NAME, _PORT_LOCAL = 1, 3, 5, 7

# LldpSystemCapabilitiesMap: BITS, bit 0 is the most significant bit of octet 0.
CAP_BRIDGE, CAP_WLAN_AP, CAP_ROUTER, CAP_STATION = 2, 3, 4, 7

# What each walk is capped at: a misbehaving agent must not loop forever.
_MAX_ROWS = 4096

# Linux hosts running lldpd advertise "bridge" (a Proxmox vmbr0) or "router"
# (ip_forward on): reading those as gear would type a server as a switch.
_LINUX = re.compile(r"\blinux\b", re.IGNORECASE)
_NETWORK_OS = re.compile(
    r"openwrt|dd-wrt|routeros|mikrotik|edgeos|vyos|pfsense|opnsense|cumulus|sonic|dell os10|aruba|unifi",
    re.IGNORECASE,
)
_MAC_TEXT = re.compile(r"^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$", re.IGNORECASE)


class SnmpError(ConnectionError):
    """An agent did not answer, or refused the walk. The text is shown to the user."""


# --- Credentials ----------------------------------------------------------------

AuthProto = Literal["MD5", "SHA", "SHA224", "SHA256", "SHA384", "SHA512"]
PrivProto = Literal["none", "DES", "3DES", "AES", "AES192", "AES256"]


@dataclass(frozen=True)
class SnmpAuth:
    """A v2c community or a v3 USM user. Secrets stay out of ``repr``."""

    version: Literal["2c", "3"] = "2c"
    community: str = field(default="", repr=False)
    user: str = ""
    auth_proto: str = "SHA256"
    auth_key: str = field(default="", repr=False)
    priv_proto: str = "AES"
    priv_key: str = field(default="", repr=False)

    @property
    def complete(self) -> bool:
        return bool(self.user if self.version == "3" else self.community)


def _auth_data(auth: SnmpAuth) -> Any:
    from pysnmp.hlapi.v3arch import asyncio as hlapi

    if auth.version == "2c":
        return hlapi.CommunityData(auth.community, mpModel=1)
    auth_protocols = {
        "MD5": hlapi.usmHMACMD5AuthProtocol,
        "SHA": hlapi.usmHMACSHAAuthProtocol,
        "SHA224": hlapi.usmHMAC128SHA224AuthProtocol,
        "SHA256": hlapi.usmHMAC192SHA256AuthProtocol,
        "SHA384": hlapi.usmHMAC256SHA384AuthProtocol,
        "SHA512": hlapi.usmHMAC384SHA512AuthProtocol,
    }
    priv_protocols = {
        "DES": hlapi.usmDESPrivProtocol,
        "3DES": hlapi.usm3DESEDEPrivProtocol,
        "AES": hlapi.usmAesCfb128Protocol,
        "AES192": hlapi.usmAesCfb192Protocol,
        "AES256": hlapi.usmAesCfb256Protocol,
    }
    if not auth.auth_key:
        return hlapi.UsmUserData(auth.user)
    auth_protocol = auth_protocols.get(auth.auth_proto.upper(), hlapi.usmHMAC192SHA256AuthProtocol)
    priv = priv_protocols.get(auth.priv_proto.upper()) if auth.priv_key else None
    if priv is None:
        return hlapi.UsmUserData(auth.user, authKey=auth.auth_key, authProtocol=auth_protocol)
    return hlapi.UsmUserData(
        auth.user, authKey=auth.auth_key, privKey=auth.priv_key, authProtocol=auth_protocol, privProtocol=priv
    )


# --- I/O --------------------------------------------------------------------------

def _py(value: Any) -> Value | None:
    """A pyasn1 value as plain Python; None for noSuchObject / endOfMibView."""
    from pyasn1.type import univ

    if isinstance(value, univ.OctetString):
        return bytes(value.asOctets())
    if isinstance(value, univ.Integer):
        return int(value)
    if isinstance(value, univ.ObjectIdentifier):
        return ".".join(str(part) for part in value)
    return None


async def _walk(engine: Any, auth_data: Any, transport: Any, base: str) -> dict[str, Value]:
    from pysnmp.hlapi.v3arch import asyncio as hlapi

    out: dict[str, Value] = {}
    async for error_indication, error_status, _index, var_binds in hlapi.bulk_walk_cmd(
        engine,
        auth_data,
        transport,
        hlapi.ContextData(),
        0,
        25,
        hlapi.ObjectType(hlapi.ObjectIdentity(base)),
        lexicographicMode=False,
        lookupMib=False,
        maxRows=_MAX_ROWS,
    ):
        if error_indication:
            raise SnmpError(str(error_indication))
        if error_status:
            # The agent refuses this subtree (no such MIB): nothing to read here.
            break
        for oid, value in var_binds:
            converted = _py(value)
            if converted is not None:
                out[str(oid)] = converted
    return out


async def walk_target(host: str, port: int, auth: SnmpAuth, *, timeout: float, retries: int) -> dict[str, Value]:
    """Every table this importer reads from one agent, as one flat map."""
    from pysnmp.error import PySnmpError
    from pysnmp.hlapi.v3arch import asyncio as hlapi

    engine = hlapi.SnmpEngine()
    try:
        try:
            transport = await hlapi.UdpTransportTarget.create((host, port), timeout=timeout, retries=retries)
        except PySnmpError as exc:
            raise SnmpError(f"Cannot resolve {host}") from exc
        auth_data = _auth_data(auth)
        # The system group first: it is the reachability and credential check.
        walk = await _walk(engine, auth_data, transport, SYSTEM)
        if not walk:
            raise SnmpError(f"{host} answered nothing for the system group")
        for base in (LLDP_LOCAL, LLDP_REMOTE, IF_NAME, IF_DESCR, IF_HIGH_SPEED):
            walk.update(await _walk(engine, auth_data, transport, base))
        return walk
    finally:
        engine.close_dispatcher()


# --- Parsing ------------------------------------------------------------------------

def _rows(walk: Walk, entry: str) -> dict[tuple[int, ...], dict[int, Value]]:
    """A conceptual table: ``{index: {column: value}}``."""
    prefix = f"{entry}."
    rows: dict[tuple[int, ...], dict[int, Value]] = {}
    for oid, value in walk.items():
        if not oid.startswith(prefix):
            continue
        parts = oid[len(prefix):].split(".")
        try:
            column, index = int(parts[0]), tuple(int(p) for p in parts[1:])
        except ValueError:
            continue
        rows.setdefault(index, {})[column] = value
    return rows


def _column(walk: Walk, column: str) -> dict[int, Value]:
    """A single-index column: ``{index: value}``."""
    prefix = f"{column}."
    out: dict[int, Value] = {}
    for oid, value in walk.items():
        if oid.startswith(prefix):
            rest = oid[len(prefix):]
            if rest.isdigit():
                out[int(rest)] = value
    return out


def _text(value: Value | None) -> str | None:
    """Printable text, or None for raw bytes."""
    if value is None:
        return None
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return value.strip() or None
    raw = value.rstrip(b"\x00")
    try:
        decoded = raw.decode("utf-8").strip()
    except UnicodeDecodeError:
        return None
    return decoded if decoded and decoded.isprintable() else None


def _hex(value: bytes) -> str:
    return ":".join(f"{b:02x}" for b in value)


def _mac(value: Value | None) -> str | None:
    """A MAC from 6 raw bytes, or from text an agent printed it as."""
    if isinstance(value, bytes) and len(value) == 6:
        return normalize_mac(_hex(value))
    text = _text(value)
    if text and _MAC_TEXT.match(text):
        return normalize_mac(text)
    return None


def _int(value: Value | None) -> int | None:
    return value if isinstance(value, int) else None


def _network_address(value: Value | None) -> str | None:
    """An LLDP network address: one IANA family octet, then the address."""
    if not isinstance(value, bytes) or len(value) < 5:
        return None
    if value[0] == 1 and len(value) == 5:
        return str(ipaddress.IPv4Address(value[1:]))
    if value[0] == 2 and len(value) == 17:
        return str(ipaddress.IPv6Address(value[1:]))
    return None


def _caps(value: Value | None) -> int:
    """LldpSystemCapabilitiesMap as a set of bit numbers, packed into an int."""
    if not isinstance(value, bytes):
        return 0
    bits = 0
    for octet_index, octet in enumerate(value[:2]):
        for bit in range(8):
            if octet & (0x80 >> bit):
                bits |= 1 << (octet_index * 8 + bit)
    return bits


def has_cap(caps: int, bit: int) -> bool:
    return bool(caps & (1 << bit))


def format_speed(mbps: int | None) -> str | None:
    """ifHighSpeed (Mb/s) as UniFi labels speeds: 1000 → 1 Gbps, 2500 → 2.5 Gbps, 100 → 100 Mbps."""
    if not mbps or mbps <= 0:
        return None
    return f"{mbps} Mbps" if mbps < 1000 else f"{mbps / 1000:g} Gbps"


@dataclass
class Neighbour:
    local_port: str
    speed: str | None
    mac: str | None
    chassis: str | None  # the chassis id as shown when it is not a MAC
    port: str | None
    sys_name: str | None
    sys_desc: str | None
    caps: int
    mgmt_ip: str | None


@dataclass
class TargetView:
    host: str
    sys_name: str | None
    sys_desc: str | None
    mac: str | None
    caps: int
    neighbours: list[Neighbour]


def _port_text(subtype: int | None, value: Value | None) -> str | None:
    if subtype == _PORT_MAC:
        return _mac(value)
    text = _text(value)
    if text:
        return text
    return _hex(value) if isinstance(value, bytes) and value else None


def port_label(name: str | None) -> str | None:
    """A port name as shown on an edge: a bare number (HP, Netgear) reads ``port 3``."""
    if name is None:
        return None
    return f"port {name}" if name.isdigit() else name


def _local_port(
    port_num: int,
    loc_ports: Mapping[tuple[int, ...], Mapping[int, Value]],
    if_names: Mapping[int, Value],
    if_descrs: Mapping[int, Value],
) -> tuple[str, int | None]:
    """The name of ``lldpRemLocalPortNum`` and its ifIndex, when known.

    The port number is matched to an interface by name first (``lldpLocPortId``
    or ``lldpLocPortDesc`` equal to an ``ifName`` or ``ifDescr``). Only an agent
    with no usable local port table, or one whose port id is the number itself,
    is taken at its word that the port number is the ifIndex.
    """
    names: dict[int, set[str]] = {}
    for table in (if_names, if_descrs):
        for if_index, value in table.items():
            if text := _text(value):
                names.setdefault(if_index, set()).add(text)

    def own_name(if_index: int) -> str:
        return _text(if_names.get(if_index)) or _text(if_descrs.get(if_index)) or str(if_index)

    loc = loc_ports.get((port_num,))
    if loc:
        port_id = _port_text(_int(loc.get(_LOC_PORT_ID_SUBTYPE)), loc.get(_LOC_PORT_ID))
        port_desc = _text(loc.get(_LOC_PORT_DESC))
        for candidate in (port_id, port_desc):
            if not candidate:
                continue
            for if_index in (port_num, *sorted(names)):
                if candidate in names.get(if_index, ()):
                    return own_name(if_index), if_index
        if port_id == str(port_num) and port_num in names:
            return own_name(port_num), port_num
        return port_desc or port_id or f"port {port_num}", None
    if port_num in names:
        return own_name(port_num), port_num
    return f"port {port_num}", None


def _mgmt_addresses(walk: Walk) -> dict[tuple[int, int, int], str]:
    """The first IPv4 management address per remote, keyed like lldpRemTable."""
    prefix = f"{REM_MAN_ADDR_ENTRY}."
    found: dict[tuple[int, int, int], str] = {}
    for oid in walk:
        if not oid.startswith(prefix):
            continue
        try:
            parts = [int(p) for p in oid[len(prefix):].split(".")]
        except ValueError:
            continue
        # column, timeMark, localPortNum, remIndex, subtype, then the address
        if len(parts) < 6 or parts[4] != 1:
            continue
        key = (parts[1], parts[2], parts[3])
        rest = parts[5:]
        # OCTET STRING index: length-prefixed. Some agents omit the length.
        octets = rest[1:] if len(rest) == rest[0] + 1 else rest
        if len(octets) == 4 and key not in found:
            found[key] = ".".join(str(o) for o in octets)
    return found


def parse_target(host: str, walk: Walk) -> TargetView:
    """One agent's identity and LLDP neighbours."""
    if_names, if_descrs = _column(walk, IF_NAME), _column(walk, IF_DESCR)
    speeds = _column(walk, IF_HIGH_SPEED)
    loc_ports = _rows(walk, LOC_PORT_ENTRY)
    mgmt = _mgmt_addresses(walk)

    neighbours: list[Neighbour] = []
    for index, row in sorted(_rows(walk, REM_ENTRY).items()):
        if len(index) != 3:
            continue
        _time_mark, port_num, _rem_index = index
        chassis_subtype = _int(row.get(_REM_CHASSIS_SUBTYPE))
        chassis_raw = row.get(_REM_CHASSIS_ID)
        mac = _mac(chassis_raw) if chassis_subtype in (_CHASSIS_MAC, None) else None
        mgmt_ip = mgmt.get(index)
        chassis: str | None = None
        if mac is None:
            if chassis_subtype == _CHASSIS_NETWORK_ADDRESS:
                mgmt_ip = mgmt_ip or _network_address(chassis_raw)
            chassis = _text(chassis_raw) or (
                _hex(chassis_raw) if isinstance(chassis_raw, bytes) and chassis_raw else None
            )
        local_port, if_index = _local_port(port_num, loc_ports, if_names, if_descrs)
        port_subtype = _int(row.get(_REM_PORT_ID_SUBTYPE))
        port_id = _port_text(port_subtype, row.get(_REM_PORT_ID))
        port_desc = _text(row.get(_REM_PORT_DESC))
        # A name (or alias, or local value) in the port id is the port's own
        # name; else the description beats a MAC or a hex blob.
        port = port_id if port_subtype in (_PORT_NAME, _PORT_ALIAS, _PORT_LOCAL) else (port_desc or port_id)
        neighbours.append(
            Neighbour(
                local_port=port_label(local_port) or local_port,
                speed=format_speed(_int(speeds.get(if_index))) if if_index is not None else None,
                mac=mac,
                chassis=chassis,
                port=port_label(port),
                sys_name=_text(row.get(_REM_SYS_NAME)),
                sys_desc=_text(row.get(_REM_SYS_DESC)),
                caps=_caps(row.get(_REM_SYS_CAP_ENABLED)),
                mgmt_ip=mgmt_ip,
            )
        )

    local_subtype = _int(walk.get(LOC_CHASSIS_SUBTYPE))
    return TargetView(
        host=host,
        sys_name=_text(walk.get(SYS_NAME)) or _text(walk.get(LOC_SYS_NAME)),
        sys_desc=_text(walk.get(SYS_DESCR)),
        mac=_mac(walk.get(LOC_CHASSIS_ID)) if local_subtype in (_CHASSIS_MAC, None) else None,
        caps=_caps(walk.get(LOC_SYS_CAP_ENABLED)),
        neighbours=neighbours,
    )


# --- Inventory --------------------------------------------------------------------

def node_type(caps: int, sys_desc: str | None, *, target: bool) -> str:
    """The suggested node type, from the advertised capabilities.

    A target was listed as a switch to walk, so bridging wins over routing
    there (a MikroTik CRS sets both). A neighbour setting both is more often the
    home router. A Linux host running lldpd advertises "bridge" for its vmbr0 and
    "router" when it forwards: a server, unless its description names a network OS.
    """
    if has_cap(caps, CAP_WLAN_AP):
        return "ap"
    if sys_desc and _LINUX.search(sys_desc) and not _NETWORK_OS.search(sys_desc):
        return "switch" if target else "server"
    if target and has_cap(caps, CAP_BRIDGE):
        return "switch"
    if has_cap(caps, CAP_ROUTER):
        return "router"
    if has_cap(caps, CAP_BRIDGE):
        return "switch"
    return "switch" if target else "server"


def _ip_or_none(host: str) -> str | None:
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        return None


def _prop(key: str, value: str, icon: str | None = None) -> dict[str, Any]:
    """One NodeProperty row, hidden until the user opts in."""
    return {"key": key, "value": value, "icon": icon, "visible": False}


@dataclass
class _Observation:
    reporter: str
    reporter_port: str
    other_port: str | None
    speed: str | None


@dataclass
class SnmpInventory:
    devices: list[dict[str, Any]]
    links: list[dict[str, Any]]
    # The ieee of each target that answered, in the order given.
    target_ieees: list[str]


def build_inventory(views: list[TargetView], known_router_macs: Iterable[str] = ()) -> SnmpInventory:
    """Devices and oriented links from the targets that answered.

    A neighbour that is itself a target resolves to the target (by MAC, then by
    management address), so a switch↔switch cable is one link, seen from both
    sides. Its direction comes from :func:`orient`.
    """
    routers = {m for m in (normalize_mac(r) for r in known_router_macs) if m}
    by_mac: dict[str, str] = {}
    by_ip: dict[str, str] = {}
    target_keys: list[str] = []
    devices: dict[str, dict[str, Any]] = {}
    router_keys: set[str] = set()
    target_caps: dict[str, int] = {}

    for view in views:
        ip = _ip_or_none(view.host)
        key = f"snmp-{view.mac}" if view.mac else f"snmp-ip-{ip or view.host}"
        target_keys.append(key)
        target_caps[key] = view.caps
        if view.mac:
            by_mac[view.mac] = key
        if ip:
            by_ip[ip] = key
        props = [_prop("System", view.sys_desc, "Info")] if view.sys_desc else []
        devices[key] = {
            "ieee_address": key,
            "mac": view.mac,
            "ip": ip,
            "hostname": view.sys_name or (None if ip else view.host),
            "label": view.sys_name or view.host,
            "type": node_type(view.caps, view.sys_desc, target=True),
            "properties": props,
        }
        if view.mac in routers:
            router_keys.add(key)

    observations: dict[tuple[str, str], list[_Observation]] = {}
    seen_on: dict[str, list[str]] = {}
    for view, reporter in zip(views, target_keys, strict=True):
        reporter_label = devices[reporter]["label"]
        for n in view.neighbours:
            known = (by_mac.get(n.mac) if n.mac else None) or (by_ip.get(n.mgmt_ip) if n.mgmt_ip else None)
            if known:
                key = known
            elif n.mac:
                key = f"snmp-{n.mac}"
            elif n.mgmt_ip:
                key = f"snmp-ip-{n.mgmt_ip}"
            elif n.chassis:
                key = f"snmp-id-{n.chassis}"
            else:
                continue
            if key == reporter:
                continue
            if key not in devices:
                props = [_prop("System", n.sys_desc, "Info")] if n.sys_desc else []
                devices[key] = {
                    "ieee_address": key,
                    "mac": n.mac,
                    "ip": n.mgmt_ip,
                    "hostname": n.sys_name,
                    "label": n.sys_name or n.mgmt_ip or n.mac or n.chassis,
                    "type": node_type(n.caps, n.sys_desc, target=False),
                    "properties": props,
                }
            if key not in target_keys:
                seen_on.setdefault(key, []).append(f"{reporter_label} {n.local_port}")
            if n.mac in routers:
                router_keys.add(key)
            pair = (reporter, key) if reporter < key else (key, reporter)
            observations.setdefault(pair, []).append(
                _Observation(reporter=reporter, reporter_port=n.local_port, other_port=n.port, speed=n.speed)
            )

    for key, places in seen_on.items():
        devices[key]["properties"].append(_prop("Switch port", ", ".join(dict.fromkeys(places)), "Cable"))

    parents = orient(target_keys, list(observations), router_keys=router_keys, target_caps=target_caps)
    links: list[dict[str, Any]] = []
    for pair, obs in observations.items():
        parent = parents.get(pair, pair[0])
        child = pair[1] if parent == pair[0] else pair[0]
        # The parent's own view names its port from its ifName: prefer it.
        mine = [o for o in obs if o.reporter == parent] or obs
        labels: list[str] = []
        for o in mine:
            parent_port, child_port = (
                (o.reporter_port, o.other_port) if o.reporter == parent else (o.other_port, o.reporter_port)
            )
            labels.append(f"{parent_port or '?'} → {child_port or '?'}")
        links.append({
            "source": parent,
            "target": child,
            "edge_type": "ethernet",
            "label": ", ".join(dict.fromkeys(labels)),
            "speed": next((o.speed for o in mine if o.speed), None),
        })

    return SnmpInventory(devices=list(devices.values()), links=links, target_ieees=target_keys)


def orient(
    targets: list[str],
    pairs: list[tuple[str, str]],
    *,
    router_keys: set[str],
    target_caps: Mapping[str, int],
) -> dict[tuple[str, str], str]:
    """The parent end of each pair: a breadth-first walk from a root per component.

    Root, first that applies: a device another source already knows as a router
    or firewall (``router_keys``); the target with the most links; among equals,
    one advertising the router capability, then the first listed. The router
    capability alone is too weak to lead: MikroTik and many L3 switches set it.
    Each pair then points from the end the walk reached first. Deterministic for
    the same input.
    """
    adjacency: dict[str, set[str]] = {}
    for a, b in pairs:
        adjacency.setdefault(a, set()).add(b)
        adjacency.setdefault(b, set()).add(a)

    order = {key: i for i, key in enumerate(targets)}

    def rank(key: str) -> tuple[int, str]:
        return (order.get(key, len(order)), key)

    depth: dict[str, int] = {}
    for start in [*targets, *sorted(adjacency)]:
        if start in depth or start not in adjacency:
            continue
        component: list[str] = []
        stack, seen = [start], {start}
        while stack:
            node = stack.pop()
            component.append(node)
            for nxt in adjacency[node]:
                if nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        root = _root(component, adjacency, order, router_keys, target_caps)
        depth[root] = 0
        queue = deque([root])
        while queue:
            node = queue.popleft()
            for nxt in sorted(adjacency[node], key=rank):
                if nxt not in depth:
                    depth[nxt] = depth[node] + 1
                    queue.append(nxt)

    return {
        (a, b): a if (depth.get(a, 0), rank(a)) <= (depth.get(b, 0), rank(b)) else b
        for a, b in pairs
    }


def _root(
    component: list[str],
    adjacency: Mapping[str, set[str]],
    order: Mapping[str, int],
    router_keys: set[str],
    target_caps: Mapping[str, int],
) -> str:
    def rank(key: str) -> tuple[int, str]:
        return (order.get(key, len(order)), key)

    known = sorted((k for k in component if k in router_keys), key=rank)
    if known:
        return known[0]
    targets = [k for k in component if k in order]
    if targets:
        return max(
            targets,
            key=lambda k: (len(adjacency[k]), has_cap(target_caps.get(k, 0), CAP_ROUTER), -order[k]),
        )
    return sorted(component)[0]


# --- Fetch ----------------------------------------------------------------------------

@dataclass
class TargetStatus:
    host: str
    ok: bool
    error: str | None = None
    name: str | None = None
    neighbours: int = 0


@dataclass
class SnmpFetch:
    inventory: SnmpInventory
    targets: list[TargetStatus]


async def fetch_snmp_inventory(
    hosts: list[str],
    port: int,
    auth: SnmpAuth,
    *,
    timeout: float,
    retries: int,
    known_router_macs: Iterable[str] = (),
    concurrency: int = 4,
) -> SnmpFetch:
    """Walk every host and build the inventory from those that answered.

    Raises :class:`SnmpError` when none did, with each host's reason.
    """
    semaphore = asyncio.Semaphore(concurrency)

    async def one(host: str) -> TargetView | TargetStatus:
        async with semaphore:
            try:
                walk = await walk_target(host, port, auth, timeout=timeout, retries=retries)
            except SnmpError as exc:
                return TargetStatus(host=host, ok=False, error=str(exc))
            except Exception:
                logger.exception("Unexpected SNMP error walking %s", host)
                return TargetStatus(host=host, ok=False, error="Unexpected SNMP error")
        return parse_target(host, walk)

    results = await asyncio.gather(*(one(h) for h in hosts))
    views = [r for r in results if isinstance(r, TargetView)]
    statuses = [
        r
        if isinstance(r, TargetStatus)
        else TargetStatus(host=r.host, ok=True, name=r.sys_name, neighbours=len(r.neighbours))
        for r in results
    ]
    if not views:
        raise SnmpError("No SNMP target answered: " + "; ".join(f"{s.host}: {s.error}" for s in statuses))
    return SnmpFetch(inventory=build_inventory(views, known_router_macs), targets=statuses)
