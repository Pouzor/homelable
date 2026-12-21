"""FastAPI router for the XCP-ng import (through Xen Orchestra) + auto-sync config.

Fetches the hosts and VMs from Xen Orchestra's JSON-RPC API and upserts them
into the Device Inventory (same review->approve flow as the Proxmox and Unraid
imports).

Credentials: the username and password come from the request body when
provided, else fall back to the server-configured env pair - only for the
configured host, and never with TLS verification off when the server keeps it
on. They are never persisted by the app and never returned by any endpoint.
"""

import logging
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from sqlalchemy import delete as sa_delete
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import normalize_host, settings
from app.db.database import get_db
from app.db.models import InventoryDevice, InventoryDeviceLink, Node, ScanRun
from app.schemas.scan import ScanRunResponse
from app.schemas.xcpng import (
    XcpngConfig,
    XcpngConnectionRequest,
    XcpngEdgeOut,
    XcpngImportPendingResponse,
    XcpngImportResponse,
    XcpngNodeOut,
    XcpngSyncConfig,
    XcpngTestConnectionResponse,
)
from app.services.credentials import CredentialErrors, resolve_credential
from app.services.discovery_sources import add_source
from app.services.import_runs import Importer, Job, JobOutcome
from app.services.inventory_sync import attach_device_ids
from app.services.mac_utils import normalize_mac
from app.services.node_dedupe import dedupe_nodes_by_device
from app.services.xcpng_service import (
    build_xcpng_properties,
    fetch_xcpng_inventory,
    merge_xcpng_properties,
    split_xo_host,
    test_xcpng_connection,
)

logger = logging.getLogger(__name__)
router = APIRouter()

IMPORTER = Importer(
    kind="xcpng",
    label="XCP-ng",
    ready=lambda: bool(settings.xcpng_host and settings.xcpng_username and settings.xcpng_password),
    missing="no XCP-ng host/credentials configured",
)

_XCPNG_SOURCE = "xcpng"
# Host -> VM links keep this source: the auto-placer draws them as virtual links.
_XCPNG_LINK_SOURCE = "xcpng_virtual"
_XCPNG_IEEE_PREFIX = "xcpng-"
# Synthetic ieee prefixes an XCP-ng import may take over on a row it matched by
# MAC: its own (a renamed VM) and the controller imports', which re-find rows by MAC.
_ADOPTABLE_PREFIXES = (_XCPNG_IEEE_PREFIX, "unifi-", "omada-")

_CREDENTIAL_ERRORS = CredentialErrors(
    other_target="No XCP-ng credentials provided, and the server's are only used for XCPNG_HOST.",
    missing="No XCP-ng credentials provided and none configured on the server.",
)


def _resolve_credentials(payload: XcpngConnectionRequest) -> tuple[str, str, bool]:
    """(username, password, verify_tls): the request's pair, else the env one for XCPNG_HOST only.

    A request using the env pair can turn TLS verification on, never off when
    XCPNG_VERIFY_TLS asks for it.
    """
    configured = normalize_host(split_xo_host(settings.xcpng_host)[1]) if settings.xcpng_host else ""
    typed = (payload.username, payload.password) if payload.username and payload.password else None
    env = (settings.xcpng_username, settings.xcpng_password)
    credential = resolve_credential(
        typed,
        env_secret=env if all(env) else None,
        env_configured=bool(configured and all(env)),
        for_env_target=bool(configured) and normalize_host(split_xo_host(payload.host)[1]) == configured,
        verify_tls=payload.verify_tls,
        env_verify_tls=settings.xcpng_verify_tls,
        weaker_tls="raise",
        errors=_CREDENTIAL_ERRORS,
    )
    username, password = credential.secret
    return username, password, credential.verify_tls


@router.post("/test-connection", response_model=XcpngTestConnectionResponse)
async def test_connection_endpoint(
    payload: XcpngConnectionRequest,
    _: str = Depends(get_current_user),
) -> XcpngTestConnectionResponse:
    """Validate host reachability + credentials before importing."""
    username, password, verify_tls = _resolve_credentials(payload)
    connected, message = await test_xcpng_connection(
        host=payload.host, username=username, password=password, verify_tls=verify_tls,
    )
    return XcpngTestConnectionResponse(connected=connected, message=message)


@router.post("/import", response_model=XcpngImportResponse)
async def import_xcpng(
    payload: XcpngConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> XcpngImportResponse:
    """Fetch the hosts and VMs and return nodes + edges ready for canvas drop.

    Like the Proxmox import, everything returned also lands in the Device Inventory.
    """
    username, password, verify_tls = _resolve_credentials(payload)
    try:
        nodes_raw, edges_raw = await fetch_xcpng_inventory(
            host=payload.host, username=username, password=password, verify_tls=verify_tls,
        )
    except ConnectionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Unexpected error during XCP-ng import")
        raise HTTPException(status_code=500, detail="Unexpected error during XCP-ng import") from exc

    await _persist_pending_import(db, nodes_raw, edges_raw)
    drawn = await attach_device_ids(db, nodes_raw)
    return XcpngImportResponse(
        nodes=[XcpngNodeOut(**n) for n in drawn],
        edges=[XcpngEdgeOut(**e) for e in edges_raw],
        device_count=len(drawn),
    )


@router.post("/import-pending", response_model=ScanRunResponse)
async def import_xcpng_to_pending(
    payload: XcpngConnectionRequest,
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> ScanRun:
    """Queue an XCP-ng inventory import as a background scan run (kind=xcpng)."""
    username, password, verify_tls = _resolve_credentials(payload)
    return await IMPORTER.queue(
        db, background_tasks, payload.host, _import_job(payload.host, username, password, verify_tls),
    )


@router.post("/sync-now", response_model=ScanRunResponse)
async def sync_xcpng_now(
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> ScanRun:
    """Trigger an immediate XCP-ng sync using the server env config."""
    IMPORTER.require_env()
    return await IMPORTER.queue(db, background_tasks, settings.xcpng_host, _import_job(*_env_args()))


def _env_args() -> tuple[str, str, str, bool]:
    return settings.xcpng_host, settings.xcpng_username, settings.xcpng_password, settings.xcpng_verify_tls


async def auto_sync() -> None:
    """The scheduled sync, from the env config."""
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(settings.xcpng_host, _import_job(*_env_args()))


def _import_job(host: str, username: str, password: str, verify_tls: bool) -> Job:
    async def job(db: AsyncSession) -> JobOutcome:
        nodes_raw, edges_raw = await fetch_xcpng_inventory(
            host=host, username=username, password=password, verify_tls=verify_tls,
        )
        result = await _persist_pending_import(db, nodes_raw, edges_raw)
        return JobOutcome(result.device_count, None)
    return job


async def _persist_pending_import(
    db: AsyncSession,
    nodes_raw: list[dict[str, Any]],
    edges_raw: list[dict[str, Any]],
) -> XcpngImportPendingResponse:
    """Upsert the hosts and VMs into device_inventory, replace their host->VM links.

    Update-in-place only: nothing is deleted, hidden rows stay hidden, and a row
    approved earlier but drawn on no canvas any more is revived to pending. A row
    still drawn keeps its status.
    """
    await dedupe_nodes_by_device(db)

    pending_created = 0
    pending_updated = 0
    for n in nodes_raw:
        ieee = n.get("ieee_address")
        if not ieee:
            continue
        mac = normalize_mac(n.get("mac"))
        props = build_xcpng_properties(n)
        row = await _find_existing(db, ieee, n.get("ip"), mac)
        if row is None:
            db.add(_new_row(ieee, mac, n, props))
            pending_created += 1
            continue
        drawn = (
            await db.execute(select(Node.id).where(Node.device_id == row.id).limit(1))
        ).scalar_one_or_none() is not None
        _refresh_row(row, ieee, mac, n, props)
        if row.status == "approved" and not drawn:
            row.status = "pending"
        pending_updated += 1

    links_recorded = await _replace_links(db, nodes_raw, edges_raw)
    await db.commit()
    return XcpngImportPendingResponse(
        pending_created=pending_created,
        pending_updated=pending_updated,
        links_recorded=links_recorded,
        device_count=len(nodes_raw),
    )


async def _find_existing(
    db: AsyncSession, ieee: str, ip: str | None, mac: str | None
) -> InventoryDevice | None:
    """The inventory row this host/VM *is*, in precedence order.

    1. The synthetic ``ieee_address``.
    2. A row holding both the IP and the MAC.
    3. An unclaimed row (no ieee) holding the IP - a device an IP scan found.
    4. A row holding the MAC.

    Oldest row wins at each step, so a re-import is stable.
    """
    exact = (
        await db.execute(select(InventoryDevice).where(InventoryDevice.ieee_address == ieee))
    ).scalars().first()
    if exact is not None:
        return exact

    candidates: list[list[Any]] = []
    if ip and mac:
        candidates.append([InventoryDevice.ip == ip, InventoryDevice.mac == mac])
    if ip:
        candidates.append([InventoryDevice.ip == ip, InventoryDevice.ieee_address.is_(None)])
    if mac:
        candidates.append([InventoryDevice.mac == mac])
    for where in candidates:
        row = (
            await db.execute(
                select(InventoryDevice)
                .where(*where)
                .order_by(InventoryDevice.discovered_at, InventoryDevice.id)
            )
        ).scalars().first()
        if row is not None:
            return row
    return None


def _new_row(ieee: str, mac: str | None, n: dict[str, Any], props: list[dict[str, Any]]) -> InventoryDevice:
    return InventoryDevice(
        ieee_address=ieee,
        ip=n.get("ip"),
        mac=mac,
        hostname=n.get("hostname"),
        friendly_name=n.get("label"),
        suggested_type=n.get("type"),
        vendor=n.get("vendor"),
        model=n.get("model"),
        cpu_count=n.get("cpu_count"),
        ram_gb=n.get("ram_gb"),
        properties=props,
        status="pending",
        discovery_source=_XCPNG_SOURCE,
        discovery_sources=[_XCPNG_SOURCE],
    )


def _refresh_row(
    row: InventoryDevice, ieee: str, mac: str | None, n: dict[str, Any], props: list[dict[str, Any]]
) -> None:
    row.discovery_sources = add_source(
        add_source(row.discovery_sources, row.discovery_source), _XCPNG_SOURCE
    )
    if not row.ieee_address or row.ieee_address.startswith(_ADOPTABLE_PREFIXES):
        row.ieee_address = ieee
    row.ip = n.get("ip") or row.ip
    row.mac = row.mac or mac
    row.hostname = n.get("hostname") or row.hostname
    row.friendly_name = n.get("label") or row.friendly_name
    row.suggested_type = n.get("type") or row.suggested_type
    row.vendor = n.get("vendor") or row.vendor
    row.model = n.get("model") or row.model
    row.cpu_count = row.cpu_count or n.get("cpu_count")
    row.ram_gb = row.ram_gb or n.get("ram_gb")
    row.properties = merge_xcpng_properties(list(row.properties or []), props)


async def _replace_links(
    db: AsyncSession,
    nodes_raw: list[dict[str, Any]],
    edges_raw: list[dict[str, Any]],
) -> int:
    """Replace the imported hosts' links with the fresh set.

    Scoped to the imported hosts so a second XO server keeps its own links.
    """
    hosts = [n["ieee_address"] for n in nodes_raw if n.get("type") == "xcpng" and n.get("ieee_address")]
    if hosts:
        await db.execute(
            sa_delete(InventoryDeviceLink).where(
                InventoryDeviceLink.discovery_source == _XCPNG_LINK_SOURCE,
                InventoryDeviceLink.source_ieee.in_(hosts),
            )
        )
    recorded = 0
    seen: set[tuple[str, str]] = set()
    for e in edges_raw:
        src, tgt = e.get("source"), e.get("target")
        if not src or not tgt or (src, tgt) in seen:
            continue
        seen.add((src, tgt))
        db.add(InventoryDeviceLink(source_ieee=src, target_ieee=tgt, discovery_source=_XCPNG_LINK_SOURCE))
        recorded += 1
    return recorded


@router.get("/config", response_model=XcpngConfig)
async def get_xcpng_config(_: str = Depends(get_current_user)) -> XcpngConfig:
    """Return non-secret XCP-ng config. Never includes the credentials."""
    return XcpngConfig(
        host=settings.xcpng_host,
        verify_tls=settings.xcpng_verify_tls,
        sync_enabled=settings.xcpng_sync_enabled,
        sync_interval=settings.xcpng_sync_interval,
        credentials_configured=bool(settings.xcpng_username and settings.xcpng_password),
    )


@router.post("/config", response_model=XcpngConfig)
async def save_xcpng_config(
    payload: XcpngSyncConfig,
    _: str = Depends(get_current_user),
) -> XcpngConfig:
    """Persist the auto-sync activation and apply it live.

    Connection settings (host, credentials, verify_tls) are env-only and are
    never accepted or persisted here.
    """
    IMPORTER.save_sync(enabled=payload.sync_enabled, interval=payload.sync_interval)
    return await get_xcpng_config()
