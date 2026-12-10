"""Pushes live status and scan progress to every open `/ws/status` socket."""

import contextlib
import json

from fastapi import WebSocket

_connections: list[WebSocket] = []


def register(websocket: WebSocket) -> None:
    _connections.append(websocket)


def drop(websocket: WebSocket) -> None:
    """Remove a connection if still present — idempotent, never raises."""
    with contextlib.suppress(ValueError):
        _connections.remove(websocket)


async def _broadcast(payload: str) -> None:
    for conn in list(_connections):
        try:
            await conn.send_text(payload)
        except Exception:
            drop(conn)


async def broadcast_status(
    device_id: str,
    node_ids: list[str],
    status: str,
    checked_at: str,
    response_time_ms: int | None = None,
) -> None:
    """Report one device's reachability to every canvas drawing it.

    Addressed by device, carrying the nodes it lights up; ``node_ids`` is empty
    for a device on no canvas.
    """
    await _broadcast(json.dumps({
        "type": "status",
        "device_id": device_id,
        "node_ids": node_ids,
        "status": status,
        "checked_at": checked_at,
        "response_time_ms": response_time_ms,
    }))


async def broadcast_service_status(
    device_id: str, node_ids: list[str], services: list[dict[str, object]], checked_at: str
) -> None:
    await _broadcast(json.dumps({
        "type": "service_status",
        "device_id": device_id,
        "node_ids": node_ids,
        "services": services,
        "checked_at": checked_at,
    }))


async def broadcast_scan_update(run_id: str, devices_found: int) -> None:
    await _broadcast(json.dumps({
        "type": "scan_device_found",
        "run_id": run_id,
        "devices_found": devices_found,
    }))
