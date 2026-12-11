"""FastAPI router for UniFi Network Controller import + auto-sync config."""

import logging
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import delete as sa_delete
from sqlalchemy import or_
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.db.models import InventoryDeviceLink
from app.schemas.unifi import (
    UnifiConfig,
    UnifiConnectionRequest,
    UnifiImportModes,
    UnifiImportResponse,
    UnifiSyncConfig,
    UnifiTestConnectionResponse,
)
from app.services.credentials import CredentialErrors, resolve_credential
from app.services.import_runs import Importer, fetch_then_persist
from app.services.inventory_sync import find_device_for
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.unifi_service import (
    SOURCE_CLIENT,
    SOURCE_INFRA,
    SOURCE_UPLINK,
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


_CREDENTIAL_ERRORS = CredentialErrors(
    other_target=(
        "The server's UniFi credentials (UNIFI_API_KEY, UNIFI_USERNAME/UNIFI_PASSWORD) are only "
        "sent to the controller in UNIFI_HOST/UNIFI_PORT — enter credentials for another controller."
    ),
    missing="No UniFi credentials provided and none configured on the server.",
)


def _login(username: str | None, password: str | None) -> dict[str, str] | None:
    """Service kwargs for a full login, or None when half of it is missing."""
    if not (username and password):
        return None
    return {"username": username, "password": password, "api_key": ""}


def _key(api_key: str | None) -> dict[str, str] | None:
    """Service kwargs for an API key, or None without one."""
    return {"username": "", "password": "", "api_key": api_key} if api_key else None


def _env_credentials() -> dict[str, str]:
    """The server env's credentials, as service kwargs. The API key wins."""
    return _key(settings.unifi_api_key) or {
        "username": settings.unifi_username,
        "password": settings.unifi_password,
        "api_key": "",
    }


def _env_credentials_for(payload: UnifiConnectionRequest) -> dict[str, str] | None:
    """The env's credentials for a request leaning on them: the API key, else
    the env login, which a username or password typed alone completes."""
    return _key(settings.unifi_api_key) or _login(
        payload.username or settings.unifi_username, payload.password or settings.unifi_password
    )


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

    The env's key or login is only ever sent to the env's own controller, never
    with TLS verification below the env's: otherwise any host typed in the form
    would receive it.
    """
    credential = resolve_credential(
        _key(payload.api_key) or _login(payload.username, payload.password),
        env_secret=_env_credentials_for(payload),
        env_configured=bool(settings.unifi_effective_host and settings.unifi_credentials_configured),
        for_env_target=_targets_env_controller(payload),
        verify_tls=payload.verify_tls,
        env_verify_tls=settings.unifi_verify_tls,
        weaker_tls="raise",
        errors=_CREDENTIAL_ERRORS,
    )
    return credential.secret, credential.verify_tls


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


async def _replace_uplinks(db: AsyncSession, devices: list[dict[str, Any]]) -> int:
    """Rewrite the upstream→device links of this import's infrastructure.

    Links are keyed by the IEEE each row actually holds: a switch an IP scan or
    Proxmox found first keeps its own, not ``unifi-{mac}``. Only links touching
    a device of this import are wiped, so another controller's stay.
    """
    infra = [d for d in devices if d.get("source", SOURCE_INFRA) == SOURCE_INFRA and d.get("mac")]
    ieee_by_mac: dict[str, str] = {}
    for dev in infra:
        row = await find_device_for(db, ip=None, mac=dev["mac"], ieee=dev.get("ieee_address"))
        if row is not None and row.ieee_address:
            ieee_by_mac[dev["mac"]] = row.ieee_address
    if not ieee_by_mac:
        return 0

    imported = list(ieee_by_mac.values())
    await db.execute(
        sa_delete(InventoryDeviceLink).where(
            InventoryDeviceLink.discovery_source == SOURCE_UPLINK,
            or_(InventoryDeviceLink.source_ieee.in_(imported), InventoryDeviceLink.target_ieee.in_(imported)),
        )
    )
    recorded = 0
    for dev in infra:
        uplink = dev.get("uplink")
        child = ieee_by_mac.get(dev["mac"])
        parent = ieee_by_mac.get(uplink["mac"]) if uplink else None
        # An upstream outside the import (the gateway's WAN modem) draws nothing.
        if not (uplink and child and parent) or parent == child:
            continue
        db.add(
            InventoryDeviceLink(
                source_ieee=parent,
                target_ieee=child,
                discovery_source=SOURCE_UPLINK,
                edge_type=uplink["edge_type"],
                label=uplink["label"],
                speed=uplink["speed"],
            )
        )
        recorded += 1
    await db.commit()
    return recorded


async def _persist_devices(db: AsyncSession, devices: list[dict[str, Any]]) -> UnifiImportResponse:
    counts = await upsert_inventory(db, _UPSERT, devices)
    await _replace_uplinks(db, devices)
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
