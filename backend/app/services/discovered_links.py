"""Discovered links seen from one canvas: which SNMP links join two nodes drawn on it.

Approve turns a link into an edge once, when the second end lands. A cable moved
or a link found later never reaches a canvas that way. This gives the canvas
what the inventory knows now, as node pairs; the frontend compares it with the
edges it holds (unsaved ones too) and lets the user apply the difference.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import InventoryDevice, InventoryDeviceLink, Node
from app.services.device_approval import _edge_shape
from app.services.snmp_service import SOURCE_FDB_LINK, SOURCE_LINK

# LLDP first: when both report one pair, the neighbour protocol names both ports.
REVIEWED_SOURCES: tuple[str, ...] = (SOURCE_LINK, SOURCE_FDB_LINK)


@dataclass(frozen=True)
class CanvasLink:
    source: str
    target: str
    discovery_source: str
    type: str
    source_handle: str
    target_handle: str
    label: str | None
    speed: str | None


@dataclass(frozen=True)
class CanvasLinks:
    links: list[CanvasLink]
    # Nodes whose device an import can name (it has an IEEE id). An edge is only
    # stale when both its ends are such nodes: a node unlinked from the inventory
    # has simply lost the means to be matched.
    tracked_nodes: list[str]


async def links_for_design(db: AsyncSession, design_id: str) -> CanvasLinks:
    rows = await db.execute(
        select(InventoryDevice.ieee_address, Node.id)
        .join(Node, Node.device_id == InventoryDevice.id)
        .where(Node.design_id == design_id, InventoryDevice.ieee_address.is_not(None))
        .order_by(Node.created_at, Node.id)
    )
    nodes_by_ieee: dict[str, list[str]] = {}
    for ieee, node_id in rows.all():
        nodes_by_ieee.setdefault(ieee, []).append(node_id)
    tracked = [node_id for ids in nodes_by_ieee.values() for node_id in ids]
    if not nodes_by_ieee:
        return CanvasLinks([], [])

    found = (
        await db.execute(
            select(InventoryDeviceLink).where(
                InventoryDeviceLink.discovery_source.in_(REVIEWED_SOURCES),
                InventoryDeviceLink.source_ieee.in_(nodes_by_ieee),
                InventoryDeviceLink.target_ieee.in_(nodes_by_ieee),
            )
        )
    ).scalars().all()
    ordered = sorted(found, key=lambda link: REVIEWED_SOURCES.index(link.discovery_source))

    links: list[CanvasLink] = []
    seen: set[frozenset[str]] = set()
    for link in ordered:
        edge_type, src_handle, tgt_handle = _edge_shape(link.discovery_source)
        for src in nodes_by_ieee[link.source_ieee]:
            for tgt in nodes_by_ieee[link.target_ieee]:
                pair = frozenset((src, tgt))
                if src == tgt or pair in seen:
                    continue
                seen.add(pair)
                links.append(CanvasLink(
                    source=src,
                    target=tgt,
                    discovery_source=link.discovery_source,
                    type=link.edge_type or edge_type,
                    source_handle=src_handle,
                    target_handle=tgt_handle,
                    label=link.label,
                    speed=link.speed,
                ))
    return CanvasLinks(links, tracked)
