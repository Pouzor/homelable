import ipaddress
import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import AsyncSessionLocal, get_db
from app.db.models import (
    Document,
    InventoryDevice,
    InventoryDeviceLink,
    RackDevice,
    ScanRun,
)
from app.schemas.nodes import NodeCreate
from app.schemas.scan import (
    InventoryDeviceCreate,
    InventoryDeviceResponse,
    InventoryDeviceUpdate,
    ScanRunResponse,
)
from app.services import device_approval
from app.services.canvas_presence import with_canvas_counts
from app.services.device_merge import merge_devices
from app.services.discovery_sources import add_source
from app.services.doc_links import unlink_documents
from app.services.inventory_sync import find_device_for, ip_tokens, merge_properties, merge_services
from app.services.mac_utils import normalize_mac
from app.services.node_dedupe import find_duplicate_node
from app.services.scanner import (
    MAX_RANGE_ADDRESSES,
    DeepScanOptions,
    _valid_port_range,
    _valid_port_spec,
    request_cancel,
    run_device_scan,
    run_scan,
)


class MergeDevicesRequest(BaseModel):
    """Which inventory rows fold into which. ``winner_id`` is the survivor."""

    winner_id: str
    loser_ids: list[str]


class BulkActionRequest(BaseModel):
    device_ids: list[str]
    # The canvas the user is on; the oldest design when omitted.
    design_id: str | None = None


def _check_port_ranges(v: list[str]) -> list[str]:
    for r in v:
        if not _valid_port_range(r.strip()):
            raise ValueError(f"Invalid port range: {r!r}")
    return v


class ScanConfig(BaseModel):
    """Persisted scan defaults (Options page). Deep-scan fields are optional."""

    ranges: list[str]
    http_ranges: list[str] = []
    http_probe_enabled: bool = False
    verify_tls: bool = False

    @field_validator("ranges")
    @classmethod
    def validate_cidr(cls, v: list[str]) -> list[str]:
        for r in v:
            try:
                ipaddress.ip_network(r, strict=False)
            except ValueError as exc:
                raise ValueError(f"Invalid CIDR range: {r!r}") from exc
        return v

    @field_validator("http_ranges")
    @classmethod
    def validate_http_ranges(cls, v: list[str]) -> list[str]:
        return _check_port_ranges(v)


class TriggerScanRequest(BaseModel):
    """Per-scan deep-scan overrides (scan dialog). None → use persisted default."""

    http_ranges: list[str] | None = None
    http_probe_enabled: bool | None = None
    verify_tls: bool | None = None

    @field_validator("http_ranges")
    @classmethod
    def validate_http_ranges(cls, v: list[str] | None) -> list[str] | None:
        return None if v is None else _check_port_ranges(v)


logger = logging.getLogger(__name__)
router = APIRouter()


async def _background_scan(
    run_id: str, ranges: list[str], deep_scan: DeepScanOptions | None = None
) -> None:
    async with AsyncSessionLocal() as db:
        try:
            await run_scan(ranges, db, run_id, deep_scan=deep_scan or DeepScanOptions())
        except Exception:
            logger.exception("Scan run %s failed unexpectedly", run_id)
            await db.rollback()
            run = await db.get(ScanRun, run_id)
            if run and run.status == "running":
                # "error": the word Scan History filters on.
                run.status = "error"
                await db.commit()


async def _background_device_scan(
    run_id: str,
    device_id: str,
    deep_scan: DeepScanOptions | None = None,
    full_ports: bool = True,
    ports: str | None = None,
) -> None:
    async with AsyncSessionLocal() as db:
        try:
            await run_device_scan(
                device_id,
                db,
                run_id,
                deep_scan=deep_scan or DeepScanOptions(),
                full_ports=full_ports,
                ports=ports,
            )
        except Exception:
            logger.exception("Device scan run %s failed unexpectedly", run_id)
            await db.rollback()
            run = await db.get(ScanRun, run_id)
            if run and run.status == "running":
                run.status = "error"
                await db.commit()


def _resolve_deep_scan(payload: TriggerScanRequest | None) -> DeepScanOptions:
    """Merge per-scan overrides over persisted settings defaults."""
    p = payload or TriggerScanRequest()
    return DeepScanOptions(
        http_ranges=(
            p.http_ranges if p.http_ranges is not None else settings.scanner_http_ranges
        ),
        http_probe_enabled=(
            p.http_probe_enabled
            if p.http_probe_enabled is not None
            else settings.scanner_http_probe_enabled
        ),
        verify_tls=(
            p.verify_tls if p.verify_tls is not None else settings.scanner_http_verify_tls
        ),
    )


@router.post("/trigger", response_model=ScanRunResponse)
async def trigger_scan(
    background_tasks: BackgroundTasks,
    payload: TriggerScanRequest | None = None,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> ScanRun:
    ranges = settings.scanner_ranges
    deep_scan = _resolve_deep_scan(payload)
    run = ScanRun(status="running", ranges=ranges)
    db.add(run)
    await db.commit()
    await db.refresh(run)
    background_tasks.add_task(_background_scan, run.id, ranges, deep_scan)
    return run


class RescanDeviceRequest(BaseModel):
    """Per-device deep rescan: every TCP port by default; ``ports`` wins over ``full_ports``."""

    full_ports: bool = True
    ports: str | None = None
    http_probe_enabled: bool | None = None
    verify_tls: bool | None = None

    @field_validator("ports")
    @classmethod
    def _check_ports(cls, v: str | None) -> str | None:
        if v is None or not v.strip():
            return None
        spec = v.strip()
        if not _valid_port_spec(spec):
            raise ValueError("Invalid port range")
        return spec


@router.post("/pending/{device_id}/rescan", response_model=ScanRunResponse)
async def rescan_device(
    device_id: str,
    background_tasks: BackgroundTasks,
    payload: RescanDeviceRequest | None = None,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> ScanRun:
    """Deep-rescan one known device, as a ScanRun; 409 while one is already running for it."""
    device = await db.get(InventoryDevice, device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")
    if not device.ip:
        raise HTTPException(
            status_code=409, detail="Device has no IP address to scan"
        )
    if device.status == "hidden":
        raise HTTPException(status_code=409, detail="Device is hidden")

    device_ips = []
    for candidate in ip_tokens(device.ip):
        try:
            device_ips.append(str(ipaddress.ip_address(candidate)))
        except ValueError:
            continue
    if not device_ips:
        raise HTTPException(status_code=409, detail="Device has no valid IP address to scan")
    # The first valid address: the scanner takes one host.
    target = f"{device_ips[0]}/32"
    running = (await db.execute(
        select(ScanRun).where(ScanRun.status == "running", ScanRun.kind == "device")
    )).scalars().all()
    if any(target in (r.ranges or []) for r in running):
        raise HTTPException(
            status_code=409, detail="A scan is already running for this device"
        )

    p = payload or RescanDeviceRequest()
    deep_scan = _resolve_deep_scan(
        TriggerScanRequest(
            http_probe_enabled=p.http_probe_enabled, verify_tls=p.verify_tls
        )
    )
    run = ScanRun(status="running", kind="device", ranges=[target])
    db.add(run)
    await db.commit()
    await db.refresh(run)
    background_tasks.add_task(
        _background_device_scan, run.id, device_id, deep_scan, p.full_ports, p.ports
    )
    return run


@router.post("/{run_id}/stop", response_model=dict)
async def stop_scan(
    run_id: str,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, bool]:
    try:
        uuid.UUID(run_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid run_id format") from None
    run = await db.get(ScanRun, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Scan run not found")
    if run.status != "running":
        raise HTTPException(status_code=409, detail="Scan is not running")
    request_cancel(run_id)
    # Flipped now: the scan may sit inside a long nmap call before it notices.
    run.status = "cancelled"
    run.finished_at = datetime.now(timezone.utc)
    await db.commit()
    return {"stopping": True}


@router.get("/pending", response_model=list[InventoryDeviceResponse])
async def list_pending(db: AsyncSession = Depends(get_db), _: str = Depends(get_current_user)) -> list[InventoryDevice]:
    result = await db.execute(select(InventoryDevice).where(InventoryDevice.status != "hidden"))
    return await with_canvas_counts(db, list(result.scalars().all()))


@router.post("/pending", response_model=InventoryDeviceResponse, status_code=201)
async def create_pending(
    body: InventoryDeviceCreate,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> InventoryDevice:
    """Add an inventory entry by hand, as ``pending``; a known host (ieee/ip/mac) is filled in instead."""
    mac = normalize_mac(body.mac)
    existing = await find_device_for(db, ip=body.ip, mac=mac, ieee=None)
    if existing is not None:
        for field in (
            "hostname", "ip", "os", "suggested_type", "model", "vendor", "label", "type",
            "notes", "cpu_count", "cpu_model", "ram_gb", "disk_gb", "check_method",
            "check_target", "friendly_name", "device_subtype",
        ):
            value = getattr(body, field, None)
            if value not in (None, "") and getattr(existing, field, None) in (None, ""):
                setattr(existing, field, value)
        existing.mac = existing.mac or mac
        existing.properties = merge_properties(existing.properties, body.properties)
        existing.services = merge_services(existing.services, body.services)
        existing.discovery_sources = add_source(existing.discovery_sources, body.discovery_source)
        # An explicit add outranks an earlier hide, like restore.
        if existing.status == "hidden":
            existing.status = "pending"
        await db.commit()
        await db.refresh(existing)
        return (await with_canvas_counts(db, [existing]))[0]

    device = InventoryDevice(
        hostname=body.hostname,
        ip=body.ip,
        # Canonical form: dedup compares MACs by equality.
        mac=mac,
        suggested_type=body.suggested_type,
        model=body.model,
        vendor=body.vendor,
        properties=body.properties,
        status="pending",
        discovery_source=body.discovery_source,
        discovery_sources=[body.discovery_source],
        os=body.os,
        services=body.services,
        friendly_name=body.friendly_name,
        device_subtype=body.device_subtype,
        label=body.label,
        type=body.type,
        notes=body.notes,
        cpu_count=body.cpu_count,
        cpu_model=body.cpu_model,
        ram_gb=body.ram_gb,
        disk_gb=body.disk_gb,
        show_hardware=body.show_hardware,
        check_method=body.check_method,
        check_target=body.check_target,
    )
    db.add(device)
    await db.commit()
    await db.refresh(device)
    return (await with_canvas_counts(db, [device]))[0]


@router.patch("/pending/{device_id}", response_model=InventoryDeviceResponse)
async def update_pending(
    device_id: str,
    body: InventoryDeviceUpdate,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> InventoryDevice:
    """Edit an inventory row's facts (not its lifecycle); only the fields sent apply."""
    device = (
        await db.execute(select(InventoryDevice).where(InventoryDevice.id == device_id))
    ).scalar_one_or_none()
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")

    data = body.model_dump(exclude_unset=True)
    if "mac" in data:
        data["mac"] = normalize_mac(data["mac"])
    for field, value in data.items():
        setattr(device, field, value)

    await db.commit()
    await db.refresh(device)
    return (await with_canvas_counts(db, [device]))[0]


# What a copy inherits. Never addresses or hostname: dedup would treat the twin as the original.
_DUPLICATED_FIELDS = (
    "os", "suggested_type", "type", "model", "vendor", "friendly_name",
    "device_subtype", "notes", "cpu_count", "cpu_model", "ram_gb", "disk_gb",
    "show_hardware", "check_method", "rack_faceplate_id", "rack_u_height",
    "rack_col_span", "rack_color", "rack_text_color", "rack_bay_color",
)


@router.post("/pending/{device_id}/duplicate", response_model=InventoryDeviceResponse, status_code=201)
async def duplicate_pending(
    device_id: str,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> InventoryDevice:
    """Copy an inventory row's specs and front panel into a new row with no identity yet."""
    source = (
        await db.execute(select(InventoryDevice).where(InventoryDevice.id == device_id))
    ).scalar_one_or_none()
    if not source:
        raise HTTPException(status_code=404, detail="Device not found")

    name = source.label or source.friendly_name or source.hostname or source.ip or source.ieee_address
    discovery_source = "rack" if device_approval.is_rack_only(source) else "manual"
    copy = InventoryDevice(
        **{field: getattr(source, field) for field in _DUPLICATED_FIELDS},
        label=f"{name} (copy)" if name else "Device (copy)",
        properties=[dict(p) for p in source.properties or []],
        services=[],
        status="pending",
        discovery_source=discovery_source,
        discovery_sources=[discovery_source],
        # Fresh port ids: cables name ports by id.
        rack_ports=(
            [{**p, "id": str(uuid.uuid4())} for p in source.rack_ports]
            if source.rack_ports is not None
            else None
        ),
    )
    db.add(copy)
    await db.commit()
    await db.refresh(copy)
    return (await with_canvas_counts(db, [copy]))[0]


@router.delete("/pending", response_model=dict)
async def clear_pending(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, int]:
    from sqlalchemy import delete as sa_delete
    from sqlalchemy import update as sa_update

    # A device a rack mounts stays, as `delete_pending` refuses it: foreign keys are
    # off, so deleting it would leave the mount pointing at a row that is gone.
    mounted = select(RackDevice.device_id).where(RackDevice.device_id.is_not(None))
    clearable = (InventoryDevice.status == "pending") & InventoryDevice.id.not_in(mounted)
    # By subquery: the UPDATE takes the write lock, so it unlinks exactly what the DELETE removes.
    pending = select(InventoryDevice.id).where(clearable)
    await db.execute(
        sa_update(Document).where(Document.device_id.in_(pending)).values(device_id=None)
    )
    result = await db.execute(sa_delete(InventoryDevice).where(clearable))
    await db.commit()
    return {"deleted": result.rowcount}


@router.delete("/pending/{device_id}", response_model=dict)
async def delete_pending(
    device_id: str,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, bool]:
    """Remove one inventory entry; refused while a rack mounts it (foreign keys are off)."""
    device = (
        await db.execute(select(InventoryDevice).where(InventoryDevice.id == device_id))
    ).scalar_one_or_none()
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")

    mounted = (
        await db.execute(select(RackDevice.id).where(RackDevice.device_id == device_id).limit(1))
    ).scalar_one_or_none()
    if mounted:
        raise HTTPException(status_code=409, detail="Device is mounted in a rack")

    await unlink_documents(db, device_ids=[device.id])
    await db.delete(device)
    await db.commit()
    return {"deleted": True}


@router.get("/hidden", response_model=list[InventoryDeviceResponse])
async def list_hidden(db: AsyncSession = Depends(get_db), _: str = Depends(get_current_user)) -> list[InventoryDevice]:
    result = await db.execute(select(InventoryDevice).where(InventoryDevice.status == "hidden"))
    return await with_canvas_counts(db, list(result.scalars().all()))


@router.get("/pending/{device_id}/proxmox-children", response_model=list[InventoryDeviceResponse])
async def list_proxmox_children(
    device_id: str,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> list[InventoryDevice]:
    """Inventory rows for the guests a Proxmox host or Unraid server runs (from its links).

    With the Proxmox network option a guest hangs off a bridge, not the host:
    the host's bridges come back too, with the guests behind them.
    """
    device = await db.get(InventoryDevice, device_id)
    if device is None:
        raise HTTPException(status_code=404, detail="Device not found")
    if not device.ieee_address:
        return []

    async def _targets(sources: list[str], kinds: tuple[str, ...]) -> list[str]:
        return list(
            (
                await db.execute(
                    select(InventoryDeviceLink.target_ieee).where(
                        InventoryDeviceLink.source_ieee.in_(sources),
                        InventoryDeviceLink.discovery_source.in_(kinds),
                    )
                )
            )
            .scalars()
            .all()
        )

    bridges = await _targets([device.ieee_address], ("proxmox_bridge",))
    ieees = await _targets([device.ieee_address], ("proxmox", "unraid")) + bridges
    if bridges:
        ieees += await _targets(bridges, ("proxmox_bridge",))
    if not ieees:
        return []
    result = await db.execute(
        select(InventoryDevice).where(
            InventoryDevice.ieee_address.in_(ieees),
            InventoryDevice.status != "hidden",
        )
    )
    return await with_canvas_counts(db, list(result.scalars().all()))


@router.post("/pending/merge", response_model=InventoryDeviceResponse)
async def merge_inventory_devices(
    payload: MergeDevicesRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> InventoryDevice:
    """Fold several inventory rows into ``winner_id`` (see ``device_merge.merge_devices``)."""
    winner = await db.get(InventoryDevice, payload.winner_id)
    if winner is None:
        raise HTTPException(status_code=404, detail="Device not found")

    loser_ids = [i for i in dict.fromkeys(payload.loser_ids) if i != winner.id]
    if not loser_ids:
        raise HTTPException(status_code=400, detail="Select at least two devices to merge")

    losers = (
        await db.execute(select(InventoryDevice).where(InventoryDevice.id.in_(loser_ids)))
    ).scalars().all()
    missing = set(loser_ids) - {row.id for row in losers}
    if missing:
        raise HTTPException(status_code=404, detail="Device not found")

    await merge_devices(db, winner, list(losers))
    await db.commit()
    await db.refresh(winner)
    return (await with_canvas_counts(db, [winner]))[0]


@router.post("/pending/bulk-approve", response_model=dict)
async def bulk_approve_devices(
    payload: BulkActionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, Any]:
    return await device_approval.bulk_approve(db, payload.device_ids, payload.design_id)



@router.post("/pending/bulk-hide", response_model=dict)
async def bulk_hide_devices(
    payload: BulkActionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, Any]:
    result = await db.execute(
        select(InventoryDevice).where(
            InventoryDevice.id.in_(payload.device_ids),
            InventoryDevice.status == "pending",
        )
    )
    devices = result.scalars().all()
    for device in devices:
        device.status = "hidden"
    await db.commit()
    return {"hidden": len(devices), "skipped": len(payload.device_ids) - len(devices)}


@router.post("/pending/{device_id}/restore", response_model=dict)
async def restore_device(
    device_id: str,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, Any]:
    device = await db.get(InventoryDevice, device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")
    if device.status != "hidden":
        raise HTTPException(status_code=409, detail="Device is not hidden")
    device.status = "pending"
    await db.commit()
    return {"restored": True, "device_id": device_id}


@router.post("/pending/bulk-restore", response_model=dict)
async def bulk_restore_devices(
    payload: BulkActionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, Any]:
    result = await db.execute(
        select(InventoryDevice).where(
            InventoryDevice.id.in_(payload.device_ids),
            InventoryDevice.status == "hidden",
        )
    )
    devices = result.scalars().all()
    for device in devices:
        device.status = "pending"
    await db.commit()
    return {"restored": len(devices), "skipped": len(payload.device_ids) - len(devices)}


@router.post("/pending/{device_id}/approve", response_model=dict)
async def approve_device(
    device_id: str,
    node_data: NodeCreate,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> dict[str, Any]:
    design_id = await device_approval.default_design_id(db, node_data.design_id)
    device = await db.get(InventoryDevice, device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")
    # Status is global, membership per design: an approved device may still be
    # placed on another canvas. Only a hidden one is off-limits.
    if device.status == "hidden":
        raise HTTPException(status_code=409, detail="Device is hidden")
    if device_approval.is_rack_only(device):
        raise HTTPException(status_code=409, detail="Rack devices cannot be placed on a logical canvas")
    # Already on this design: return the existing node so the UI can ask;
    # `force` (after the user confirms) places a second card anyway.
    if not node_data.force:
        conflict = await find_duplicate_node(
            db, design_id, node_data.ip or device.ip, node_data.mac or device.mac, ieee=device.ieee_address
        )
        if conflict is not None:
            raise HTTPException(status_code=409, detail=conflict)
    return await device_approval.approve_device(db, device, node_data, design_id)



@router.post("/pending/{device_id}/hide")
async def hide_device(
    device_id: str, db: AsyncSession = Depends(get_db), _: str = Depends(get_current_user)
) -> dict[str, bool]:
    device = await db.get(InventoryDevice, device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")
    device.status = "hidden"
    await db.commit()
    return {"hidden": True}


@router.post("/pending/{device_id}/ignore")
async def ignore_device(
    device_id: str, db: AsyncSession = Depends(get_db), _: str = Depends(get_current_user)
) -> dict[str, bool]:
    device = await db.get(InventoryDevice, device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")
    await unlink_documents(db, device_ids=[device.id])
    await db.delete(device)
    await db.commit()
    return {"ignored": True}


@router.get("/runs", response_model=list[ScanRunResponse])
async def list_runs(db: AsyncSession = Depends(get_db), _: str = Depends(get_current_user)) -> list[ScanRun]:
    result = await db.execute(select(ScanRun).order_by(ScanRun.started_at.desc()).limit(20))
    return list(result.scalars().all())


@router.get("/runs/{run_id}", response_model=ScanRunResponse)
async def get_run(
    run_id: str,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> ScanRun:
    """One run, for a caller waiting on a scan it started (the device rescan)."""
    run = await db.get(ScanRun, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Scan run not found")
    return run


@router.get("/config", response_model=ScanConfig)
async def get_scan_config(_: str = Depends(get_current_user)) -> ScanConfig:
    return ScanConfig(
        ranges=settings.scanner_ranges,
        http_ranges=settings.scanner_http_ranges,
        http_probe_enabled=settings.scanner_http_probe_enabled,
        verify_tls=settings.scanner_http_verify_tls,
    )


@router.post("/config", response_model=ScanConfig)
async def update_scan_config(payload: ScanConfig, _: str = Depends(get_current_user)) -> ScanConfig:
    # not in ScanConfig, a large range that is already saved would break GET /config
    for r in payload.ranges:
        if ipaddress.ip_network(r, strict=False).num_addresses > MAX_RANGE_ADDRESSES:
            raise HTTPException(
                status_code=422,
                detail=f"CIDR range too large (max {MAX_RANGE_ADDRESSES} addresses): {r!r}",
            )

    previous = (
        settings.scanner_ranges,
        settings.scanner_http_ranges,
        settings.scanner_http_probe_enabled,
        settings.scanner_http_verify_tls,
    )
    settings.scanner_ranges = payload.ranges
    settings.scanner_http_ranges = payload.http_ranges
    settings.scanner_http_probe_enabled = payload.http_probe_enabled
    settings.scanner_http_verify_tls = payload.verify_tls
    try:
        settings.save_overrides()
        return payload
    except Exception as exc:
        (
            settings.scanner_ranges,
            settings.scanner_http_ranges,
            settings.scanner_http_probe_enabled,
            settings.scanner_http_verify_tls,
        ) = previous
        logger.error("Failed to save scan config: %s", exc)
        raise HTTPException(status_code=500, detail="Failed to save scan config") from exc
