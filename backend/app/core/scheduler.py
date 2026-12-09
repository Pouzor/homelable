"""APScheduler setup for background scan and status check jobs."""
import asyncio
import importlib
import logging
from datetime import datetime, timezone
from typing import NamedTuple

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.database import AsyncSessionLocal
from app.db.models import InventoryDevice, Node
from app.services.status_checker import check_node, check_services

logger = logging.getLogger(__name__)

scheduler: AsyncIOScheduler = AsyncIOScheduler()


async def _nodes_by_device(db: AsyncSession) -> dict[str, list[str]]:
    """Map each device id to the nodes drawing it, across every canvas."""
    rows = (await db.execute(select(Node.id, Node.device_id).where(Node.device_id.is_not(None)))).all()
    out: dict[str, list[str]] = {}
    for node_id, device_id in rows:
        out.setdefault(device_id, []).append(node_id)
    return out


class _CheckOutcome(NamedTuple):
    device_id: str
    status: str
    response_time_ms: int | None
    checked_at: datetime


async def _check_single_device(
    device_id: str,
    node_ids: list[str],
    check_method: str,
    check_target: str | None,
    ip: str | None,
) -> _CheckOutcome | None:
    """Probe one device and broadcast the result; returns None if the probe failed.

    Accepts plain scalars — not an ORM object — so there is no risk of
    DetachedInstanceError when the originating session has already closed.

    It does not write: `_save_check_outcomes` persists the whole cycle at once.
    The broadcast goes out here, as soon as the probe answers, so a canvas is
    not kept waiting on the slowest device or on the database.
    """
    from app.api.routes.status import broadcast_status  # avoid circular import

    try:
        check_result = await check_node(check_method, check_target, ip)
    except Exception as exc:
        logger.error("Status check failed for device %s: %s", device_id, exc)
        return None
    raw_ms = check_result["response_time_ms"]
    outcome = _CheckOutcome(
        device_id=device_id,
        status=str(check_result["status"]),
        response_time_ms=raw_ms if isinstance(raw_ms, int) else None,
        checked_at=datetime.now(timezone.utc),
    )
    try:
        await broadcast_status(
            device_id=device_id,
            node_ids=node_ids,
            status=outcome.status,
            checked_at=outcome.checked_at.isoformat(),
            response_time_ms=outcome.response_time_ms,
        )
    except Exception as exc:
        logger.error("Status broadcast failed for device %s: %s", device_id, exc)
    return outcome


async def _save_check_outcomes(outcomes: list[_CheckOutcome]) -> None:
    """Persist a whole status cycle in one write transaction.

    One commit per device meant as many writers queueing on SQLite's single
    write lock as there are devices, and the ones at the back of the queue gave
    up with "database is locked" (#539). A failure here costs the stored state
    of one cycle, never the live one: the broadcasts have already gone out.
    """
    by_id = {o.device_id: o for o in outcomes}
    try:
        async with AsyncSessionLocal() as db:
            devices = (
                await db.execute(select(InventoryDevice).where(InventoryDevice.id.in_(by_id)))
            ).scalars().all()
            for device in devices:
                outcome = by_id[device.id]
                device.status_live = outcome.status
                device.response_time_ms = outcome.response_time_ms
                if outcome.status == "online":
                    device.last_seen = outcome.checked_at
            await db.commit()
    except Exception as exc:
        logger.error("Could not save the status of %d device(s): %s", len(outcomes), exc)


async def _run_status_checks() -> None:
    """Check every device once and broadcast the result to every canvas.

    Device-scoped, not node-scoped: a host drawn on three canvases used to be
    pinged three times and could report three different states. Hidden devices
    are skipped — hiding one is how a user says "stop showing me this".

    A device with no node at all is still checked, deliberately. The inventory
    row owns the device and shows its live status in the list and the detail
    modal, so a rack mount or an inventory-only entry reports state without
    being drawn anywhere — and deleting a node no longer silently stops
    monitoring the host. `hide` (or clearing the check method) is what ends the
    checks; the broadcast simply carries an empty `node_ids`.
    """
    if not settings.status_checker_enabled:
        return
    async with AsyncSessionLocal() as db:
        devices = (
            await db.execute(
                select(InventoryDevice).where(
                    InventoryDevice.check_method.is_not(None),
                    InventoryDevice.check_method != "",
                    InventoryDevice.status != "hidden",
                )
            )
        ).scalars().all()
        node_map = await _nodes_by_device(db)
        # Extract scalars while the session is open to avoid DetachedInstanceError
        checkable = [
            (d.id, node_map.get(d.id, []), d.check_method or "ping", d.check_target, d.ip)
            for d in devices
        ]

    if not checkable:
        return

    results = await asyncio.gather(*[
        _check_single_device(device_id, node_ids, method, target, ip)
        for device_id, node_ids, method, target, ip in checkable
    ])
    outcomes = [r for r in results if r is not None]
    if outcomes:
        await _save_check_outcomes(outcomes)


def _node_host(ip: str | None, hostname: str | None) -> str | None:
    """Pick the address to probe services on: first IP, else hostname."""
    if ip:
        first = ip.split(",")[0].strip()
        if first:
            return first
    return hostname or None


async def _run_service_checks() -> None:
    """Check every service of every device and broadcast per-service results.

    Device-scoped for the same reason as the status check: the services belong
    to the device, so one pass serves every canvas showing it.
    """
    if not (settings.status_checker_enabled and settings.service_check_enabled):
        return
    from app.api.routes.status import broadcast_service_status  # avoid circular import

    async with AsyncSessionLocal() as db:
        devices = (
            await db.execute(select(InventoryDevice).where(InventoryDevice.status != "hidden"))
        ).scalars().all()
        node_map = await _nodes_by_device(db)
        checkable = [
            (d.id, node_map.get(d.id, []), _node_host(d.ip, d.hostname), list(d.services or []))
            for d in devices
            if d.services
        ]

    now = datetime.now(timezone.utc).isoformat()
    for device_id, node_ids, host, services in checkable:
        try:
            statuses = await check_services(host, services)
            await broadcast_service_status(
                device_id=device_id, node_ids=node_ids, services=statuses, checked_at=now
            )
        except Exception as exc:
            logger.error("Service checks failed for device %s: %s", device_id, exc)


def _add_service_check_job() -> None:
    scheduler.add_job(
        _run_service_checks,
        "interval",
        seconds=settings.service_check_interval,
        id="service_checks",
        max_instances=1,
        coalesce=True,
    )


# --- Importer auto-sync --------------------------------------------------------
#
# Each importer's auto-sync is one interval job, ``{kind}_sync``, driven by the
# ``{kind}_sync_enabled`` / ``{kind}_sync_interval`` settings. The job calls the
# ``auto_sync()`` of the importer's route module (``app.api.routes.{kind}``),
# which reads its env config and records the run. Imported lazily: those
# modules import this one.

SYNC_IMPORTERS: dict[str, str] = {
    "proxmox": "Proxmox",
    "unraid": "Unraid",
    "zigbee": "Zigbee",
    "zwave": "Z-Wave",
    "unifi": "UniFi",
    "omada": "Omada",
    "tailscale": "Tailscale",
}
MIN_SYNC_INTERVAL = 300


def sync_interval(kind: str) -> int:
    """The configured interval, floored: .env and the settings file bypass the
    check the API makes on write."""
    configured: int = getattr(settings, f"{kind}_sync_interval")
    return max(MIN_SYNC_INTERVAL, configured)


async def _run_sync(kind: str) -> None:
    if not getattr(settings, f"{kind}_sync_enabled"):
        return
    await importlib.import_module(f"app.api.routes.{kind}").auto_sync()


def _add_sync_job(kind: str) -> None:
    scheduler.add_job(
        _run_sync,
        "interval",
        args=[kind],
        seconds=sync_interval(kind),
        id=f"{kind}_sync",
        max_instances=1,
        coalesce=True,
    )


def start_scheduler() -> None:
    global scheduler
    if scheduler.running:
        try:
            scheduler.shutdown(wait=False)
        except Exception as exc:
            logger.warning("Failed to shut down previous scheduler instance: %s", exc)
    scheduler = AsyncIOScheduler()
    if settings.status_checker_enabled:
        scheduler.add_job(
            _run_status_checks,
            "interval",
            seconds=settings.status_checker_interval,
            id="status_checks",
            max_instances=1,
            coalesce=True,
        )
        if settings.service_check_enabled:
            _add_service_check_job()
    for kind in SYNC_IMPORTERS:
        if getattr(settings, f"{kind}_sync_enabled"):
            _add_sync_job(kind)
    scheduler.start()
    if settings.status_checker_enabled:
        logger.info("Scheduler started — status checks every %ds", settings.status_checker_interval)
    else:
        logger.info("Scheduler started — status checks disabled (STATUS_CHECKER_ENABLED=false)")


def reschedule_status_checks(interval_seconds: int) -> None:
    """Update the status check interval on the running scheduler."""
    if interval_seconds < 10:
        raise ValueError(f"interval_seconds must be >= 10, got {interval_seconds}")
    if not scheduler.running:
        logger.warning("Scheduler not running, skipping reschedule")
        return
    if not scheduler.get_job("status_checks"):
        logger.info("Status checks disabled — nothing to reschedule")
        return
    scheduler.reschedule_job("status_checks", trigger="interval", seconds=interval_seconds)
    logger.info("Status checks rescheduled to every %ds", interval_seconds)


def reschedule_service_checks(interval_seconds: int) -> None:
    """Update the service-check interval on the running scheduler (if enabled)."""
    if interval_seconds < 30:
        raise ValueError(f"interval_seconds must be >= 30, got {interval_seconds}")
    if not scheduler.running:
        logger.warning("Scheduler not running, skipping reschedule")
        return
    if scheduler.get_job("service_checks"):
        scheduler.reschedule_job("service_checks", trigger="interval", seconds=interval_seconds)
        logger.info("Service checks rescheduled to every %ds", interval_seconds)


def set_service_checks_enabled(enabled: bool) -> None:
    """Add or remove the service-check job on the running scheduler."""
    if not scheduler.running:
        return
    if enabled and not settings.status_checker_enabled:
        logger.info("Service checks stay off: STATUS_CHECKER_ENABLED=false")
        return
    job = scheduler.get_job("service_checks")
    if enabled and not job:
        _add_service_check_job()
        logger.info("Service checks enabled — every %ds", settings.service_check_interval)
    elif not enabled and job:
        scheduler.remove_job("service_checks")
        logger.info("Service checks disabled")


def reschedule_sync(kind: str, interval_seconds: int) -> None:
    """Update an importer's auto-sync interval on the running scheduler (if enabled)."""
    if interval_seconds < MIN_SYNC_INTERVAL:
        raise ValueError(f"interval_seconds must be >= {MIN_SYNC_INTERVAL}, got {interval_seconds}")
    if not scheduler.running:
        logger.warning("Scheduler not running, skipping reschedule")
        return
    if scheduler.get_job(f"{kind}_sync"):
        scheduler.reschedule_job(f"{kind}_sync", trigger="interval", seconds=interval_seconds)
        logger.info("%s auto-sync rescheduled to every %ds", SYNC_IMPORTERS[kind], interval_seconds)


def set_sync_enabled(kind: str, enabled: bool) -> None:
    """Add or remove an importer's auto-sync job on the running scheduler."""
    if not scheduler.running:
        return
    job = scheduler.get_job(f"{kind}_sync")
    if enabled and not job:
        _add_sync_job(kind)
        logger.info("%s auto-sync enabled — every %ds", SYNC_IMPORTERS[kind], sync_interval(kind))
    elif not enabled and job:
        scheduler.remove_job(f"{kind}_sync")
        logger.info("%s auto-sync disabled", SYNC_IMPORTERS[kind])


def stop_scheduler() -> None:
    if scheduler.running:
        scheduler.shutdown(wait=False)
