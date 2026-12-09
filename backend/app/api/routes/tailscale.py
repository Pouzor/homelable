"""FastAPI router for the Tailscale import + auto-sync config.

Reads the tailnet's devices from the Tailscale API and upserts them into the
Device Inventory as pending, to approve onto a canvas like any other discovery.

Credentials: taken from the request when provided, else from the server env.
They are never persisted by the app and never returned by any endpoint.
"""

from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.db.models import InventoryDevice
from app.schemas.tailscale import (
    TailscaleConfig,
    TailscaleConnectionRequest,
    TailscaleImportResponse,
    TailscaleSyncConfig,
    TailscaleTestConnectionResponse,
)
from app.services.import_runs import Importer, fetch_then_persist
from app.services.inventory_sync import ip_tokens
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.tailscale_service import (
    IEEE_PREFIX,
    SOURCE,
    TAILNET_IP_KEY,
    fetch_tailscale_inventory,
    test_tailscale_connection,
)

router = APIRouter()

IMPORTER = Importer(
    kind="tailscale",
    label="Tailscale",
    ready=lambda: settings.tailscale_credentials_configured,
    missing="no Tailscale credential configured",
)


@dataclass(frozen=True)
class _Credentials:
    api_key: str | None
    client_id: str | None
    client_secret: str | None


def _resolve_credentials(payload: TailscaleConnectionRequest) -> _Credentials:
    """The credential from the request, else the one configured in the server env."""
    if payload.api_key:
        return _Credentials(payload.api_key, None, None)
    if payload.oauth_client_id or payload.oauth_client_secret:
        if not (payload.oauth_client_id and payload.oauth_client_secret):
            raise HTTPException(
                status_code=400,
                detail="An OAuth client needs both the client id and the client secret.",
            )
        return _Credentials(None, payload.oauth_client_id, payload.oauth_client_secret)
    if not settings.tailscale_credentials_configured:
        raise HTTPException(
            status_code=400,
            detail="No Tailscale credential provided and none configured on the server.",
        )
    return _env_credentials()


def _env_credentials() -> _Credentials:
    if settings.tailscale_api_key:
        return _Credentials(settings.tailscale_api_key, None, None)
    return _Credentials(None, settings.tailscale_oauth_client_id, settings.tailscale_oauth_client_secret)


def _tailnet(payload: TailscaleConnectionRequest | None = None) -> str:
    requested = (payload.tailnet or "").strip() if payload else ""
    return requested or settings.tailscale_tailnet.strip() or "-"


@router.post("/test-connection", response_model=TailscaleTestConnectionResponse)
async def test_connection_endpoint(
    payload: TailscaleConnectionRequest,
    _: str = Depends(get_current_user),
) -> TailscaleTestConnectionResponse:
    creds = _resolve_credentials(payload)
    connected, message, count = await test_tailscale_connection(
        api_key=creds.api_key,
        client_id=creds.client_id,
        client_secret=creds.client_secret,
        tailnet=_tailnet(payload),
        include_shared=payload.include_shared,
        tags=payload.tags,
    )
    return TailscaleTestConnectionResponse(connected=connected, message=message, device_count=count)


def _previous_tailnet_ip(row: InventoryDevice) -> str | None:
    for prop in row.properties or []:
        if isinstance(prop, dict) and prop.get("key") == TAILNET_IP_KEY:
            value = prop.get("value")
            return str(value) if value else None
    return None


def _with_tailnet_ip(row: InventoryDevice, ip: str | None) -> str | None:
    """The row's address list with the tailnet IPv4 in it, the old one dropped.

    Added, never substituted: a row merged with a LAN-scanned machine keeps its
    LAN address first, so the status checker (which probes the first address)
    keeps probing the LAN. When Tailscale renumbers the device, the address it
    held before (read from the not yet refreshed properties) leaves the list.
    """
    if not ip:
        return row.ip
    previous = _previous_tailnet_ip(row)
    tokens = [t for t in ip_tokens(row.ip) if t != previous or t == ip]
    if ip not in tokens:
        tokens.append(ip)
    return ", ".join(tokens) or None


# Matched on the synthetic ``tailscale-{nodeId}`` ieee, then on the tailnet
# address: Tailscale reports no MAC, and a 100.x address is unique within a
# tailnet, so it finds a row the user merged by hand whose kept ieee is another
# platform's (``pve-…``) instead of minting the duplicate again. A row keyed to
# another Tailscale node is skipped: Tailscale hands a deleted node's address
# to a new one. Never the hostname: same-name hosts would merge.
_UPSERT = UpsertSpec(
    source=SOURCE,
    sources=frozenset({SOURCE}),
    match="ip",
    skip_ieee_prefix=IEEE_PREFIX,
    merge_ip=_with_tailnet_ip,
)


async def _persist_devices(db: AsyncSession, devices: list[dict[str, Any]]) -> TailscaleImportResponse:
    counts = await upsert_inventory(db, _UPSERT, devices)
    return TailscaleImportResponse(
        device_count=len(devices),
        pending_created=counts.created,
        pending_updated=counts.updated,
        online_count=sum(1 for d in devices if d.get("online")),
    )


@router.post("/import-pending", response_model=TailscaleImportResponse)
async def import_tailscale_pending(
    payload: TailscaleConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> TailscaleImportResponse:
    """Fetch the tailnet's devices and upsert them into the pending inventory."""
    creds = _resolve_credentials(payload)
    tailnet = _tailnet(payload)
    return await IMPORTER.import_inline(
        db,
        target=f"tailnet:{tailnet}",
        fetch=fetch_tailscale_inventory(
            api_key=creds.api_key,
            client_id=creds.client_id,
            client_secret=creds.client_secret,
            tailnet=tailnet,
            include_shared=payload.include_shared,
            tags=payload.tags,
        ),
        persist=_persist_devices,
    )


async def _fetch_configured() -> list[dict[str, Any]]:
    """The env tailnet's devices, with the saved filters."""
    creds = _env_credentials()
    return await fetch_tailscale_inventory(
        api_key=creds.api_key,
        client_id=creds.client_id,
        client_secret=creds.client_secret,
        tailnet=_tailnet(),
        include_shared=settings.tailscale_include_shared,
        tags=settings.tailscale_tag_filter,
    )


@router.post("/sync-now", response_model=TailscaleImportResponse)
async def sync_tailscale_now(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> TailscaleImportResponse:
    """Run the import now with the server env credential and the saved filters."""
    IMPORTER.require_env()
    return await IMPORTER.import_inline(
        db, target=f"tailnet:{_tailnet()}", fetch=_fetch_configured(), persist=_persist_devices
    )


async def auto_sync() -> None:
    """The scheduled sync, from the env config."""
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(
            f"tailnet:{_tailnet()}", fetch_then_persist(_fetch_configured, _persist_devices)
        )


@router.get("/config", response_model=TailscaleConfig)
async def get_tailscale_config(_: str = Depends(get_current_user)) -> TailscaleConfig:
    """Return the non-secret config. Never includes a credential."""
    return TailscaleConfig(
        tailnet=_tailnet(),
        sync_enabled=settings.tailscale_sync_enabled,
        sync_interval=settings.tailscale_sync_interval,
        include_shared=settings.tailscale_include_shared,
        tags=list(settings.tailscale_tag_filter),
        credentials_configured=settings.tailscale_credentials_configured,
    )


@router.post("/config", response_model=TailscaleConfig)
async def save_tailscale_config(
    payload: TailscaleSyncConfig,
    _: str = Depends(get_current_user),
) -> TailscaleConfig:
    """Persist the auto-sync activation and filters, and apply them live.

    Credentials and the tailnet are env-only and never accepted here.
    """
    IMPORTER.save_sync(
        enabled=payload.sync_enabled,
        interval=payload.sync_interval,
        tailscale_include_shared=payload.include_shared,
        tailscale_tag_filter=list(payload.tags),
    )
    return await get_tailscale_config()
