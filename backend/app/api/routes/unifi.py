"""FastAPI router for UniFi Network Controller import + auto-sync config."""

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.schemas.unifi import (
    UnifiConfig,
    UnifiConnectionRequest,
    UnifiImportModes,
    UnifiImportResponse,
    UnifiSyncConfig,
    UnifiTestConnectionResponse,
)
from app.services.import_runs import Importer, fetch_then_persist
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.unifi_service import (
    SOURCE_CLIENT,
    SOURCE_INFRA,
    fetch_unifi_inventory,
    test_unifi_connection,
)

logger = logging.getLogger(__name__)
router = APIRouter()

IMPORTER = Importer(
    kind="unifi",
    label="UniFi",
    ready=lambda: bool(settings.unifi_effective_host and settings.unifi_credentials_configured),
    missing="no UniFi host/credentials configured",
)

# Matched on the synthetic ``unifi-{mac}`` ieee, then on the MAC: a MAC is an
# identity, so a machine an IP scan or Proxmox found first stays one row.
_UPSERT = UpsertSpec(source=SOURCE_INFRA, sources=frozenset({SOURCE_INFRA, SOURCE_CLIENT}))


def _configured_modes() -> UnifiImportModes:
    """The import modes persisted in scan_config.json, used by the sync paths."""
    return UnifiImportModes(
        infrastructure=settings.unifi_import_infrastructure,
        known_clients=settings.unifi_import_known_clients,
        active_clients=settings.unifi_import_active_clients,
    )


def _env_credentials() -> dict[str, str]:
    """The server env's credentials, as service kwargs. The API key wins."""
    if settings.unifi_api_key:
        return {"username": "", "password": "", "api_key": settings.unifi_api_key}
    return {
        "username": settings.unifi_username,
        "password": settings.unifi_password,
        "api_key": "",
    }


def _targets_env_controller(payload: UnifiConnectionRequest) -> bool:
    """The request names the controller configured in the env (UNIFI_HOST/PORT)."""
    env_host = settings.unifi_effective_host.strip().lower().rstrip(".")
    host = payload.host.strip().lower().rstrip(".")
    return bool(env_host) and host == env_host and payload.port == settings.unifi_effective_port


def _resolve_credentials(payload: UnifiConnectionRequest) -> tuple[dict[str, str], bool]:
    """Credentials typed in the request first, then the server env's.

    Returns the service credential kwargs and the ``verify_tls`` to use with
    them. An API key wins over a username/password at each level, so a key in
    the env still yields to a full login typed in the form.

    The env API key is only ever sent to the env's own controller, with the
    env's TLS setting: otherwise any host typed in the form would receive it.
    """
    if payload.api_key:
        return {"username": "", "password": "", "api_key": payload.api_key}, payload.verify_tls
    if not (payload.username and payload.password) and settings.unifi_api_key:
        if _targets_env_controller(payload):
            return _env_credentials(), settings.unifi_verify_tls
        if not (settings.unifi_username and settings.unifi_password):
            raise HTTPException(
                status_code=400,
                detail=(
                    "The server's UNIFI_API_KEY is only sent to the controller in "
                    "UNIFI_HOST/UNIFI_PORT — enter credentials for another controller."
                ),
            )
    username = payload.username or settings.unifi_username
    password = payload.password or settings.unifi_password
    if not username or not password:
        raise HTTPException(
            status_code=400,
            detail="No UniFi credentials provided and none configured on the server.",
        )
    return {"username": username, "password": password, "api_key": ""}, payload.verify_tls


@router.post("/test-connection", response_model=UnifiTestConnectionResponse)
async def test_connection_endpoint(
    payload: UnifiConnectionRequest,
    _: str = Depends(get_current_user),
) -> UnifiTestConnectionResponse:
    credentials, verify_tls = _resolve_credentials(payload)
    connected, message, counts = await test_unifi_connection(
        host=payload.host,
        port=payload.port,
        site=payload.site,
        **credentials,
        verify_tls=verify_tls,
        known_clients=payload.modes.known_clients,
        active_clients=payload.modes.active_clients,
    )
    return UnifiTestConnectionResponse(connected=connected, message=message, counts=counts)


async def _persist_devices(db: AsyncSession, devices: list[dict[str, Any]]) -> UnifiImportResponse:
    counts = await upsert_inventory(db, _UPSERT, devices)
    kept = [d for d in devices if d.get("ieee_address")]
    clients = sum(1 for d in kept if d.get("source") == SOURCE_CLIENT)
    return UnifiImportResponse(
        device_count=len(devices),
        pending_created=counts.created,
        pending_updated=counts.updated,
        infra_count=len(kept) - clients,
        client_count=clients,
    )


@router.post("/import-pending", response_model=UnifiImportResponse)
async def import_unifi_pending(
    payload: UnifiConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> UnifiImportResponse:
    """Fetch UniFi inventory and upsert into pending device inventory."""
    credentials, verify_tls = _resolve_credentials(payload)
    return await IMPORTER.import_inline(
        db,
        target=f"{payload.host}:{payload.port}",
        fetch=fetch_unifi_inventory(
            host=payload.host,
            port=payload.port,
            site=payload.site,
            **credentials,
            verify_tls=verify_tls,
            infrastructure=payload.modes.infrastructure,
            known_clients=payload.modes.known_clients,
            active_clients=payload.modes.active_clients,
        ),
        persist=_persist_devices,
    )


def _env_target() -> str:
    return f"{settings.unifi_effective_host}:{settings.unifi_effective_port}"


async def _fetch_configured() -> list[dict[str, Any]]:
    """The env controller's inventory, with the persisted modes."""
    return await fetch_unifi_inventory(
        host=settings.unifi_effective_host,
        port=settings.unifi_effective_port,
        site=settings.unifi_site,
        **_env_credentials(),
        verify_tls=settings.unifi_verify_tls,
        infrastructure=settings.unifi_import_infrastructure,
        known_clients=settings.unifi_import_known_clients,
        active_clients=settings.unifi_import_active_clients,
    )


@router.post("/sync-now", response_model=UnifiImportResponse)
async def sync_unifi_now(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> UnifiImportResponse:
    IMPORTER.require_env()
    return await IMPORTER.import_inline(
        db, target=_env_target(), fetch=_fetch_configured(), persist=_persist_devices
    )


async def auto_sync() -> None:
    """The scheduled sync, from the env config."""
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(_env_target(), fetch_then_persist(_fetch_configured, _persist_devices))


@router.get("/config", response_model=UnifiConfig)
async def get_unifi_config(_: str = Depends(get_current_user)) -> UnifiConfig:
    return UnifiConfig(
        host=settings.unifi_effective_host,
        port=settings.unifi_effective_port,
        site=settings.unifi_site,
        verify_tls=settings.unifi_verify_tls,
        sync_enabled=settings.unifi_sync_enabled,
        sync_interval=settings.unifi_sync_interval,
        credentials_configured=settings.unifi_credentials_configured,
        modes=_configured_modes(),
    )


@router.post("/config", response_model=UnifiConfig)
async def save_unifi_config(
    payload: UnifiSyncConfig,
    _: str = Depends(get_current_user),
) -> UnifiConfig:
    IMPORTER.save_sync(
        enabled=payload.sync_enabled,
        interval=payload.sync_interval,
        unifi_import_infrastructure=payload.modes.infrastructure,
        unifi_import_known_clients=payload.modes.known_clients,
        unifi_import_active_clients=payload.modes.active_clients,
    )
    return await get_unifi_config()
