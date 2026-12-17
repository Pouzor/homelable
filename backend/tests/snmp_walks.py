"""Load ``snmpwalk -On`` output into the ``{oid: value}`` map ``walk_target`` returns.

Values come out as the live walker converts them: OCTET STRING / Hex-STRING /
BITS / IpAddress as ``bytes``, every integer type as ``int``, OID as ``str``.
A contributed walk (``snmpwalk -On -v2c -c <community> <host> <subtree>``) can be
dropped in ``fixtures/snmp/`` as is; ``#`` lines are comments.
"""

from __future__ import annotations

import ipaddress
import re
from pathlib import Path

from app.services.snmp_service import Value

FIXTURES = Path(__file__).parent / "fixtures" / "snmp"

_LINE = re.compile(r"^\.?(?P<oid>\d+(?:\.\d+)+) = (?:(?P<type>[A-Za-z][\w-]*): ?)?(?P<value>.*)$")
_HEX = re.compile(r"^[0-9A-Fa-f]{2}$")
_ENUM = re.compile(r"\((-?\d+)\)\s*$")


def _hex_bytes(text: str) -> bytes:
    octets = []
    for token in text.split():
        if not _HEX.match(token):
            break  # BITS: the hex is followed by the named bits
        octets.append(int(token, 16))
    return bytes(octets)


def _convert(kind: str | None, raw: str) -> Value | None:
    raw = raw.strip()
    if kind in (None, "STRING"):
        if raw.startswith('"') and raw.endswith('"') and len(raw) >= 2:
            raw = raw[1:-1].replace('\\"', '"')
        return raw.encode()
    if kind in ("Hex-STRING", "BITS"):
        return _hex_bytes(raw)
    if kind == "INTEGER":
        enum = _ENUM.search(raw)
        return int(enum.group(1)) if enum else int(raw.split()[0])
    if kind in ("Gauge32", "Counter32", "Counter64", "Unsigned32"):
        return int(raw.split()[0])
    if kind == "Timeticks":
        return int(raw[raw.index("(") + 1 : raw.index(")")])
    if kind == "OID":
        return raw.lstrip(".")
    if kind == "IpAddress":
        return ipaddress.IPv4Address(raw).packed
    return None


def parse_walk(text: str) -> dict[str, Value]:
    """Parse ``snmpwalk -On`` text. A line that is not ``.oid = …`` continues the previous value."""
    entries: list[list[str | None]] = []
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = _LINE.match(line)
        if match:
            entries.append([match["oid"], match["type"], match["value"]])
        elif entries:
            entries[-1][2] = f"{entries[-1][2]} {line.strip()}"
    walk: dict[str, Value] = {}
    for oid, kind, raw in entries:
        assert oid is not None and raw is not None
        value = _convert(kind, raw)
        if value is not None:
            walk[oid] = value
    return walk


def load_walk(name: str) -> dict[str, Value]:
    return parse_walk((FIXTURES / f"{name}.walk").read_text())
