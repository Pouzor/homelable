"""FastAPI routes for the read-only Portainer importer and auto-sync."""

from __future__ import annotations

import logging

from fastapi import APIRouter, BackgroundTasks, Depends
from sqlalchemy import delete as sa_delete
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.db.models import InventoryDeviceLink
from app.schemas.portainer import (
    PortainerConfig,
    PortainerCountsOut,
    PortainerImportResponse,
    PortainerInstanceInfo,
    PortainerSyncConfig,
    PortainerTestConnectionResponse,
)
from app.schemas.scan import ScanRunResponse
from app.services.import_runs import Importer, Job, JobOutcome
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.portainer_service import (
    PortainerApiError,
    PortainerInventory,
    fetch_portainer_inventory,
)

logger = logging.getLogger(__name__)
router = APIRouter()

IMPORTER = Importer(
    kind="portainer",
    label="Portainer",
    ready=lambda: bool(settings.portainer_instances),
    missing="no Portainer instances configured",
)

_UPSERT = UpsertSpec(source="portainer", sources=frozenset({"portainer"}))


def _target() -> str:
    return ", ".join(f"{instance.name}@{instance.url}" for instance in settings.portainer_instances)


async def _persist_inventory(db: AsyncSession, snapshot: PortainerInventory) -> PortainerImportResponse:
    counts = await upsert_inventory(db, _UPSERT, snapshot.devices)

    host_ieees = [
        device["ieee_address"] for device in snapshot.devices if device.get("type") == "docker_host"
    ]
    if host_ieees:
        # Match prefixes in Python: instance names may contain SQL LIKE wildcard
        # characters (for example "_" or "%"), so a SQL LIKE prefix could delete
        # another environment's links.
        existing_links = (
            await db.execute(
                select(InventoryDeviceLink).where(InventoryDeviceLink.discovery_source == "portainer")
            )
        ).scalars().all()
        stack_prefixes = tuple(f"{host}-stack-" for host in host_ieees)
        stale_ids = [
            link.id for link in existing_links
            if link.source_ieee in host_ieees
            or link.source_ieee.startswith(stack_prefixes)
        ]
        if stale_ids:
            await db.execute(
                sa_delete(InventoryDeviceLink).where(InventoryDeviceLink.id.in_(stale_ids))
            )

    recorded = 0
    seen: set[tuple[str, str]] = set()
    for source_ieee, target_ieee in snapshot.links:
        if not source_ieee or not target_ieee or (source_ieee, target_ieee) in seen:
            continue
        seen.add((source_ieee, target_ieee))
        db.add(InventoryDeviceLink(
            source_ieee=source_ieee,
            target_ieee=target_ieee,
            discovery_source="portainer",
        ))
        recorded += 1
    await db.commit()
    return PortainerImportResponse(
        device_count=len(snapshot.devices),
        pending_created=counts.created,
        pending_updated=counts.updated,
        links_recorded=recorded,
        environments=snapshot.environment_count,
        stacks=snapshot.stack_count,
        containers=snapshot.container_count,
        notice=snapshot.notice,
    )


def _import_job() -> Job:
    async def job(db: AsyncSession) -> JobOutcome:
        snapshot = await fetch_portainer_inventory(list(settings.portainer_instances))
        result = await _persist_inventory(db, snapshot)
        return JobOutcome(result.device_count, snapshot.notice)
    return job


@router.post("/test-connection", response_model=PortainerTestConnectionResponse)
async def test_connection_endpoint(_: str = Depends(get_current_user)) -> PortainerTestConnectionResponse:
    """Read-only check of every configured controller and its Docker environments."""
    if not settings.portainer_instances:
        return PortainerTestConnectionResponse(
            connected=False,
            message="No Portainer instances configured in the server .env",
        )
    try:
        snapshot = await fetch_portainer_inventory(list(settings.portainer_instances))
    except PortainerApiError as exc:
        return PortainerTestConnectionResponse(connected=False, message=str(exc))
    counts = PortainerCountsOut(
        instances=snapshot.instance_count,
        environments=snapshot.environment_count,
        stacks=snapshot.stack_count,
        containers=snapshot.container_count,
    )
    message = (
        f"Connected to {counts.instances} Portainer instance(s): "
        f"{counts.environments} Docker environment(s), {counts.stacks} stack(s), "
        f"{counts.containers} container(s)"
    )
    if snapshot.notice:
        message += f" — warning: {snapshot.notice}"
    return PortainerTestConnectionResponse(connected=True, message=message, counts=counts)


@router.post("/import-pending", response_model=ScanRunResponse)
async def import_portainer_to_pending(
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> ScanRunResponse:
    """Queue an inventory refresh in Scan History; it never changes Portainer."""
    IMPORTER.require_env()
    return await IMPORTER.queue(db, background_tasks, _target(), _import_job())


@router.post("/sync-now", response_model=ScanRunResponse)
async def sync_portainer_now(
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> ScanRunResponse:
    IMPORTER.require_env()
    return await IMPORTER.queue(db, background_tasks, _target(), _import_job())


async def auto_sync() -> None:
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(_target(), _import_job())


@router.get("/config", response_model=PortainerConfig)
async def get_portainer_config(_: str = Depends(get_current_user)) -> PortainerConfig:
    return PortainerConfig(
        configured=bool(settings.portainer_instances),
        instances=[
            PortainerInstanceInfo(name=item.name, url=item.url, verify_tls=item.verify_tls)
            for item in settings.portainer_instances
        ],
        api_keys_configured=bool(settings.portainer_instances) and all(
            bool(item.api_key) for item in settings.portainer_instances
        ),
        sync_enabled=settings.portainer_sync_enabled,
        sync_interval=settings.portainer_sync_interval,
    )


@router.post("/config", response_model=PortainerConfig)
async def save_portainer_config(
    payload: PortainerSyncConfig,
    _: str = Depends(get_current_user),
) -> PortainerConfig:
    IMPORTER.save_sync(enabled=payload.sync_enabled, interval=payload.sync_interval)
    return await get_portainer_config()
