"""Where each Device Inventory row is drawn: canvas count and node timestamps."""

from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import InventoryDevice, Node


def _newest(values: list[datetime]) -> datetime | None:
    present = [v for v in values if v is not None]
    return max(present) if present else None


def _oldest(values: list[datetime]) -> datetime | None:
    present = [v for v in values if v is not None]
    return min(present) if present else None


async def with_canvas_counts(db: AsyncSession, devices: list[InventoryDevice]) -> list[InventoryDevice]:
    """Attach the transient canvas count and linked-node timestamps the response carries."""
    if not devices:
        return devices
    rows = (
        await db.execute(
            select(Node.device_id, Node.design_id, Node.created_at, Node.updated_at)
            .where(Node.design_id.isnot(None), Node.device_id.isnot(None))
        )
    ).all()
    by_device: dict[str, list[Any]] = {}
    for row in rows:
        by_device.setdefault(row.device_id, []).append(row)

    for d in devices:
        matched = by_device.get(d.id, [])
        d.canvas_count = len({m.design_id for m in matched})
        d.node_created_at = _oldest([m.created_at for m in matched])
        d.node_last_modified = _newest([m.updated_at for m in matched])
        # Observations of the device, not of any one drawing of it.
        d.node_last_scan = d.last_scan
        d.node_last_seen = d.last_seen
    return devices
