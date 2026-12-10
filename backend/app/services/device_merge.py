"""Fold several `device_inventory` rows describing one host into a single row.

Identity is only matched when a row is created, so a row minted with
incomplete facts stays a duplicate once the missing address arrives.

* :func:`merge_devices` — the user picks the survivor.
* :func:`reconcile_duplicates` — after an import, only what a shared MAC proves.

Non-destructive: facts are unioned and every reference is re-pointed before the
extras are deleted (foreign keys are off, so ``ON DELETE`` never fires).
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Document, InventoryDevice, InventoryDeviceLink, Node, RackDevice
from app.services.discovery_sources import add_source
from app.services.inventory_sync import (
    VIEW_LISTS,
    ip_tokens,
    merge_properties,
    merge_services,
    normalize_view_key,
    view_key_port,
    view_of_device,
)
from app.services.node_dedupe import dedupe_nodes_by_device

logger = logging.getLogger(__name__)

# Scalars the survivor only fills when it has none of its own.
_FILL_SCALARS = (
    "hostname",
    "os",
    "suggested_type",
    "discovery_source",
    "friendly_name",
    "device_subtype",
    "model",
    "vendor",
    "lqi",
    "label",
    "type",
    "notes",
    "cpu_count",
    "cpu_model",
    "ram_gb",
    "disk_gb",
    "check_method",
    "check_target",
    "response_time_ms",
    "rack_faceplate_id",
    "rack_u_height",
    "rack_col_span",
    "rack_color",
    "rack_text_color",
    "rack_bay_color",
    "rack_ports",
)


def _blank(value: Any) -> bool:
    return value is None or value == ""


def _naive(value: datetime | None) -> datetime:
    """Naive UTC, so a row read from SQLite compares with one created this session; ``min`` when absent."""
    if value is None:
        return datetime.min
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _newest(left: datetime | None, right: datetime | None) -> datetime | None:
    if left is None or right is None:
        return left or right
    return max(left, right, key=_naive)


def _merged_ip(winner: str | None, loser: str | None) -> str | None:
    """Union of both address lists, survivor first; dropping one would recreate the duplicate."""
    tokens = ip_tokens(winner)
    for token in ip_tokens(loser):
        if token not in tokens:
            tokens.append(token)
    return ", ".join(tokens) or None


def _merged_status(winner: str, losers: list[InventoryDevice]) -> str:
    """The survivor's lifecycle state; ``approved`` wins, since drawn rows point at it."""
    if winner == "approved" or any(loser.status == "approved" for loser in losers):
        return "approved"
    return winner


async def _merge_documents(db: AsyncSession, winner: InventoryDevice, loser_ids: list[str]) -> int:
    """Re-point the losers' documents, or orphan them (one document per device). Returns how many orphaned.

    The oldest is adopted when the survivor has none; the rest are unlinked, never deleted.
    """
    docs = (
        await db.execute(
            select(Document)
            .where(Document.device_id.in_(loser_ids))
            .order_by(Document.created_at, Document.id)
        )
    ).scalars().all()
    if not docs:
        return 0

    has_own = (
        await db.execute(select(Document.id).where(Document.device_id == winner.id).limit(1))
    ).scalar_one_or_none()
    orphaned = 0
    for i, doc in enumerate(docs):
        if i == 0 and has_own is None:
            doc.device_id = winner.id
            continue
        doc.device_id = None
        orphaned += 1
    return orphaned


def _seeds_no_entry_speaks_for(
    listed: list[str], seeds: list[dict[str, Any]], kind: str
) -> list[dict[str, Any]]:
    """The seeded keys no entry in ``listed`` speaks for, matched one-for-one.

    Exact keys claim first, then a port-only key claims one service on its port.
    """
    remaining = list(seeds)
    leftover: list[str] = []
    for key in listed:
        seed = next((s for s in remaining if s["key"] == key), None)
        if seed is None:
            leftover.append(key)
        else:
            remaining.remove(seed)
    if kind != "services":
        return remaining
    for key in leftover:
        port = view_key_port(key)
        seed = next((s for s in remaining if view_key_port(s["key"]) == port), None)
        if seed is not None:
            remaining.remove(seed)
    return remaining


async def _show_merged_facts(db: AsyncSession, winner: InventoryDevice) -> int:
    """Append the keys missing from each drawing node's view as shown. Returns the nodes touched.

    Otherwise ``apply_view`` would draw every merged-in fact hidden. Keys a view
    already lists as hidden stay hidden.
    """
    nodes = (
        await db.execute(select(Node).where(Node.device_id == winner.id))
    ).scalars().all()
    seeds = view_of_device(winner)
    touched = 0
    for node in nodes:
        view = dict(node.display_view or {})
        changed = False
        for kind in VIEW_LISTS:
            entries = view.get(kind)
            if not isinstance(entries, list):
                # No view: everything already shows.
                continue
            listed = [
                normalize_view_key(str(e.get("key")), kind)
                for e in entries
                if isinstance(e, dict)
            ]
            missing = _seeds_no_entry_speaks_for(listed, seeds[kind], kind)
            if missing:
                view[kind] = [*entries, *missing]
                changed = True
        if changed:
            # Reassign: a JSON column does not track in-place edits.
            node.display_view = view
            touched += 1
    return touched


async def _refresh_rack_mounts(db: AsyncSession, winner: InventoryDevice, losers: list[InventoryDevice]) -> None:
    """Point the losers' rack mounts at the survivor, refreshing a denormalized label still equal to the loser's."""
    loser_ids = [row.id for row in losers]
    mounts = (
        await db.execute(select(RackDevice).where(RackDevice.device_id.in_(loser_ids)))
    ).scalars().all()
    stale = {
        name
        for row in losers
        for name in (row.label, row.friendly_name, row.hostname)
        if name
    }
    winner_name = winner.label or winner.friendly_name or winner.hostname
    for mount in mounts:
        mount.device_id = winner.id
        if winner_name and mount.label in stale:
            mount.label = winner_name


async def _rewrite_links(db: AsyncSession, winner_ieee: str, loser_ieees: list[str]) -> None:
    """Move links (keyed by IEEE) off the losers onto the survivor, dropping self-links and duplicates."""
    if not loser_ieees:
        return
    links = (
        await db.execute(
            select(InventoryDeviceLink).where(
                or_(
                    InventoryDeviceLink.source_ieee.in_(loser_ieees),
                    InventoryDeviceLink.target_ieee.in_(loser_ieees),
                )
            )
        )
    ).scalars().all()
    for link in links:
        if link.source_ieee in loser_ieees:
            link.source_ieee = winner_ieee
        if link.target_ieee in loser_ieees:
            link.target_ieee = winner_ieee
    await db.flush()

    seen: set[tuple[str, str, str]] = set()
    all_links = (
        await db.execute(
            select(InventoryDeviceLink)
            .where(
                or_(
                    InventoryDeviceLink.source_ieee == winner_ieee,
                    InventoryDeviceLink.target_ieee == winner_ieee,
                )
            )
            .order_by(InventoryDeviceLink.discovered_at, InventoryDeviceLink.id)
        )
    ).scalars().all()
    for link in all_links:
        key = (link.source_ieee, link.target_ieee, link.discovery_source)
        if link.source_ieee == link.target_ieee or key in seen:
            await db.delete(link)
            continue
        seen.add(key)


def distinct_ieees(rows: list[InventoryDevice]) -> list[str]:
    """Every distinct non-blank IEEE in ``rows``. A merge keeps only one, so two mean two devices."""
    out: dict[str, str] = {}
    for row in rows:
        ieee = row.ieee_address
        if ieee and not _blank(ieee):
            out.setdefault(ieee.lower(), ieee)
    return list(out.values())


async def merge_devices(
    db: AsyncSession,
    winner: InventoryDevice,
    losers: list[InventoryDevice],
    *,
    dedupe_nodes: bool = True,
) -> dict[str, Any]:
    """Fold ``losers`` into ``winner``; a loser only fills gaps, lists are unioned. Does not commit.

    Returns counts for the caller to report.
    """
    losers = [row for row in losers if row.id != winner.id]
    if not losers:
        return {
            "merged": 0,
            "device_id": winner.id,
            "nodes_repointed": 0,
            "documents_orphaned": 0,
            "views_extended": 0,
            "ieee_dropped": [],
        }

    loser_ids = [row.id for row in losers]
    # Oldest first: the oldest sighting fills a gap.
    for loser in sorted(losers, key=lambda d: (_naive(d.discovered_at), d.id)):
        for field in _FILL_SCALARS:
            if _blank(getattr(winner, field, None)):
                value = getattr(loser, field, None)
                if not _blank(value):
                    setattr(winner, field, value)
        winner.ip = _merged_ip(winner.ip, loser.ip)
        winner.mac = winner.mac or loser.mac
        # discovered=: a loser's fingerprint guess never repaints the winner's curated fields.
        winner.services = merge_services(winner.services, loser.services, discovered=True)
        winner.properties = merge_properties(winner.properties, loser.properties)
        winner.show_hardware = winner.show_hardware or loser.show_hardware
        for source in add_source(loser.discovery_sources, loser.discovery_source):
            winner.discovery_sources = add_source(winner.discovery_sources, source)
        if winner.status_live in (None, "", "unknown"):
            winner.status_live = loser.status_live
        winner.last_seen = _newest(winner.last_seen, loser.last_seen)
        winner.last_scan = _newest(winner.last_scan, loser.last_scan)
        # The device has been known since the earliest of the rows saw it.
        if loser.discovered_at and winner.discovered_at:
            winner.discovered_at = min(winner.discovered_at, loser.discovered_at, key=_naive)

    winner.status = _merged_status(winner.status, losers)

    nodes = await db.execute(
        update(Node).where(Node.device_id.in_(loser_ids)).values(device_id=winner.id)
    )
    await _refresh_rack_mounts(db, winner, losers)
    orphaned = await _merge_documents(db, winner, loser_ids)
    await db.flush()
    shown = await _show_merged_facts(db, winner)

    loser_ieees = [row.ieee_address for row in losers if row.ieee_address]
    adopted: str | None = None
    if _blank(winner.ieee_address) and loser_ieees:
        # UNIQUE: assigned after the loser is deleted.
        adopted = loser_ieees[0]

    # Only a manual merge gets here with several IEEEs: keep one, record the rest.
    kept_ieee = adopted or winner.ieee_address
    kept_key = kept_ieee.lower() if kept_ieee else None
    ieee_dropped = [
        ieee for ieee in distinct_ieees([winner, *losers]) if ieee.lower() != kept_key
    ]
    if ieee_dropped:
        logger.warning(
            "Inventory merge: %s keeps %s and drops %d other IEEE address(es) — "
            "anything keying on %s will no longer find this device (%s)",
            winner.id, kept_ieee or "no IEEE", len(ieee_dropped),
            ", ".join(ieee_dropped), winner.label or winner.friendly_name or winner.ip,
        )

    for loser in losers:
        await db.delete(loser)
    await db.flush()

    if adopted is not None:
        winner.ieee_address = adopted
        await db.flush()
    if winner.ieee_address:
        await _rewrite_links(db, winner.ieee_address, loser_ieees)

    # Two nodes on one canvas may now draw the survivor. Batch callers dedupe once at the end.
    if dedupe_nodes:
        await dedupe_nodes_by_device(db)
        await db.flush()

    logger.info(
        "Inventory merge: %d row(s) folded into %s (%s)",
        len(losers), winner.id, winner.label or winner.friendly_name or winner.ip,
    )
    return {
        "merged": len(losers),
        "device_id": winner.id,
        "nodes_repointed": nodes.rowcount or 0,
        "documents_orphaned": orphaned,
        "views_extended": shown,
        "ieee_dropped": ieee_dropped,
    }


def _conflicting(left: InventoryDevice, right: InventoryDevice) -> bool:
    """True when distinct IEEEs or distinct MACs say the rows are different machines."""
    if left.ieee_address and right.ieee_address and left.ieee_address.lower() != right.ieee_address.lower():
        return True
    return bool(left.mac and right.mac and left.mac != right.mac)


def _pick_winner(group: list[InventoryDevice]) -> InventoryDevice:
    """The row the others fold into: one with an IEEE, then an approved one, then the oldest."""
    return sorted(
        group,
        key=lambda d: (
            0 if d.ieee_address else 1,
            0 if d.status == "approved" else 1,
            _naive(d.discovered_at),
            d.id,
        ),
    )[0]


def _auto_groups(rows: list[InventoryDevice]) -> list[list[InventoryDevice]]:
    """Group rows a shared MAC proves to be one device — never a shared IP or name.

    A group with any contradicting pair (see :func:`_conflicting`) is dropped whole.
    """
    by_mac: dict[str, list[InventoryDevice]] = {}
    for row in rows:
        if row.mac:
            by_mac.setdefault(row.mac.lower(), []).append(row)

    out = []
    for group in by_mac.values():
        if len(group) < 2:
            continue
        pairs = [(a, b) for i, a in enumerate(group) for b in group[i + 1:]]
        if any(_conflicting(a, b) for a, b in pairs):
            logger.info(
                "Inventory reconcile: leaving %d row(s) sharing a MAC alone — "
                "their IEEE says they are different devices (%s)",
                len(group), ", ".join(row.id for row in group),
            )
            continue
        out.append(group)
    return out


async def reconcile_duplicates(db: AsyncSession) -> int:
    """Merge rows a shared MAC proves to be one device, hidden rows excluded. Returns rows merged away.

    Run after an import. Does not commit.
    """
    rows = (
        await db.execute(
            select(InventoryDevice)
            .where(InventoryDevice.status != "hidden")
            .order_by(InventoryDevice.discovered_at, InventoryDevice.id)
        )
    ).scalars().all()

    merged = 0
    for group in _auto_groups(list(rows)):
        winner = _pick_winner(group)
        result = await merge_devices(
            db, winner, [row for row in group if row is not winner], dedupe_nodes=False
        )
        merged += int(result["merged"])
    if merged:
        await dedupe_nodes_by_device(db)
        await db.flush()
    return merged
