"""Upsert of an importer's devices into the Device Inventory.

Shared by the record-based importers (UniFi, Omada, Tailscale): each service
returns normalized device dicts, and this writes them the same way for all.

A device dict carries ``ieee_address`` (the importer's stable platform id, e.g.
``unifi-{mac}``), ``ip``, ``mac``, ``hostname``, ``label``, ``type``, ``os``,
``vendor``, ``model``, ``properties`` and, for an importer with several kinds of
record, ``source``. Missing keys are fine.

Policy on re-import:

- The row is found by its platform id, then by the importer's second key (MAC,
  or address for an importer that reports no MAC). Never by hostname.
- A row only this importer has seen is refreshed; a row another source knows
  keeps its own description and only gains what it lacks.
- Properties are refreshed, keeping the visibility the user chose.
- Status: an approved row stays approved; a hidden one comes back as pending,
  since the platform still reports it.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, NamedTuple

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import InventoryDevice
from app.services.discovery_sources import add_source
from app.services.inventory_sync import find_device_for
from app.services.zigbee_service import merge_zigbee_properties


def replace_ip(row: InventoryDevice, ip: str | None) -> str | None:
    """The platform's address wins; the row's stays when it reports none."""
    return ip or row.ip


@dataclass(frozen=True)
class UpsertSpec:
    # The source a device without its own ``source`` is filed under.
    source: str
    # Every source this importer writes. A row seen by these only is "owned".
    sources: frozenset[str]
    # The key tried after the platform id.
    match: Literal["mac", "ip"] = "mac"
    # See ``find_device_for``: rows of another device of the same platform.
    skip_ieee_prefix: str | None = None
    # The row's new address list. Called before the properties are refreshed,
    # so it can read the previous values.
    merge_ip: Callable[[InventoryDevice, str | None], str | None] = replace_ip


class UpsertCounts(NamedTuple):
    created: int
    updated: int


# Row column ← device key, for the description an owner refreshes.
_DESCRIPTION = (
    ("hostname", "hostname"),
    ("friendly_name", "label"),
    ("suggested_type", "type"),
    ("os", "os"),
    ("vendor", "vendor"),
    ("model", "model"),
)


def owned_by(row: InventoryDevice, sources: frozenset[str]) -> bool:
    """True when every source that has seen ``row`` is one of ``sources``."""
    seen = {s for s in (row.discovery_sources or []) if s}
    return bool(seen) and seen <= sources


def _new_row(dev: dict[str, Any], source: str) -> InventoryDevice:
    return InventoryDevice(
        ieee_address=dev["ieee_address"],
        ip=dev.get("ip"),
        mac=dev.get("mac"),
        **{column: dev.get(key) for column, key in _DESCRIPTION},
        properties=list(dev.get("properties") or []),
        status="pending",
        discovery_source=source,
        discovery_sources=[source],
    )


def _refresh(row: InventoryDevice, dev: dict[str, Any], source: str, spec: UpsertSpec) -> None:
    row.discovery_sources = add_source(add_source(row.discovery_sources, row.discovery_source), source)
    owned = owned_by(row, spec.sources)
    row.ieee_address = row.ieee_address or dev["ieee_address"]
    row.ip = spec.merge_ip(row, dev.get("ip"))
    row.mac = row.mac or dev.get("mac")
    row.properties = merge_zigbee_properties(list(row.properties or []), list(dev.get("properties") or []))
    for column, key in _DESCRIPTION:
        current, incoming = getattr(row, column), dev.get(key)
        setattr(row, column, (incoming or current) if owned else (current or incoming))
    if row.status == "hidden":
        row.status = "pending"


async def upsert_inventory(db: AsyncSession, spec: UpsertSpec, devices: list[dict[str, Any]]) -> UpsertCounts:
    """Create or refresh one inventory row per device, then commit."""
    created = updated = 0
    for dev in devices:
        ieee = dev.get("ieee_address")
        if not ieee:
            continue
        source = dev.get("source") or spec.source
        row = await find_device_for(
            db,
            ip=dev.get("ip") if spec.match == "ip" else None,
            mac=dev.get("mac") if spec.match == "mac" else None,
            ieee=ieee,
            skip_ieee_prefix=spec.skip_ieee_prefix,
        )
        if row is None:
            db.add(_new_row(dev, source))
            # Flushed so a later device of the same batch finds this row.
            await db.flush()
            created += 1
        else:
            _refresh(row, dev, source, spec)
            updated += 1
    await db.commit()
    return UpsertCounts(created, updated)
