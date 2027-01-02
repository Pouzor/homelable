"""FastAPI router for the pfSense import + auto-sync config."""

import logging
from typing import Any, NamedTuple

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.schemas.pfsense import (
    PfsenseConfig,
    PfsenseConnectionRequest,
    PfsenseCountsOut,
    PfsenseImportModes,
    PfsenseImportResponse,
    PfsenseSyncConfig,
    PfsenseTestConnectionResponse,
)
from app.services.credentials import CredentialErrors, resolve_credential
from app.services.import_runs import Importer, fetch_then_persist
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.pfsense_service import (
    SOURCE_CLIENT,
    SOURCE_INFRA,
    fetch_pfsense_inventory,
    pfsense_target,
    test_pfsense_connection,
)

logger = logging.getLogger(__name__)
router = APIRouter()


class _Credentials(NamedTuple):
    api_key: str
    verify_tls: bool


def _configured_modes() -> PfsenseImportModes:
    """The import modes persisted in scan_config.json, used by the sync paths."""
    return PfsenseImportModes(
        infrastructure=settings.pfsense_import_infrastructure,
        dhcp_clients=settings.pfsense_import_dhcp_clients,
        arp_clients=settings.pfsense_import_arp_clients,
    )


IMPORTER = Importer(
    kind="pfsense",
    label="pfSense",
    ready=lambda: bool(settings.pfsense_effective_url and settings.pfsense_api_key),
    missing="no pfSense URL/API key configured",
)

# Matched on the synthetic ``pfsense-{mac}`` ieee, then on the MAC, as for OPNsense.
_UPSERT = UpsertSpec(source=SOURCE_INFRA, sources=frozenset({SOURCE_INFRA, SOURCE_CLIENT}))

_CREDENTIAL_ERRORS = CredentialErrors(
    other_target="No pfSense API key provided, and the server's is only used for PFSENSE_URL.",
    missing="No pfSense API key provided and none configured on the server.",
)


def _resolve_credentials(payload: PfsenseConnectionRequest) -> _Credentials:
    """The request's key, else the env one for the configured firewall.

    The env key is only ever sent to PFSENSE_URL: a request naming any other
    address must bring its own. A request about PFSENSE_URL, with the env key or
    its own, can turn TLS verification on, never off when PFSENSE_VERIFY_TLS asks
    for it.
    """
    for_env_firewall = bool(settings.pfsense_effective_url) and payload.url == settings.pfsense_effective_url
    credential = resolve_credential(
        payload.api_key,
        env_secret=settings.pfsense_api_key,
        env_configured=bool(settings.pfsense_effective_url and settings.pfsense_api_key),
        for_env_target=for_env_firewall,
        verify_tls=payload.verify_tls,
        env_verify_tls=settings.pfsense_verify_tls,
        weaker_tls="raise",
        errors=_CREDENTIAL_ERRORS,
    )
    # The floor holds for a typed key too: a request about the configured firewall
    # cannot weaken the TLS check the server's env asks for.
    verify_tls = credential.verify_tls or (for_env_firewall and settings.pfsense_verify_tls)
    return _Credentials(credential.secret, verify_tls)


@router.post("/test-connection", response_model=PfsenseTestConnectionResponse)
async def test_connection_endpoint(
    payload: PfsenseConnectionRequest,
    _: str = Depends(get_current_user),
) -> PfsenseTestConnectionResponse:
    creds = _resolve_credentials(payload)
    connected, message, counts = await test_pfsense_connection(
        url=payload.url,
        api_key=creds.api_key,
        verify_tls=creds.verify_tls,
        infrastructure=payload.modes.infrastructure,
        dhcp_clients=payload.modes.dhcp_clients,
        arp_clients=payload.modes.arp_clients,
    )
    return PfsenseTestConnectionResponse(
        connected=connected,
        message=message,
        counts=None if counts is None else PfsenseCountsOut(
            infrastructure=counts.infrastructure,
            clients=counts.clients,
        ),
    )


async def _persist_devices(db: AsyncSession, devices: list[dict[str, Any]]) -> PfsenseImportResponse:
    counts = await upsert_inventory(db, _UPSERT, devices)
    kept = [d for d in devices if d.get("ieee_address")]
    clients = sum(1 for d in kept if d.get("source") == SOURCE_CLIENT)
    return PfsenseImportResponse(
        device_count=len(devices),
        pending_created=counts.created,
        pending_updated=counts.updated,
        infra_count=len(kept) - clients,
        client_count=clients,
    )


@router.post("/import-pending", response_model=PfsenseImportResponse)
async def import_pfsense_pending(
    payload: PfsenseConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> PfsenseImportResponse:
    """Read the firewall and upsert what it knows into the pending device inventory."""
    creds = _resolve_credentials(payload)
    return await IMPORTER.import_inline(
        db,
        target=pfsense_target(payload.url),
        fetch=fetch_pfsense_inventory(
            url=payload.url,
            api_key=creds.api_key,
            verify_tls=creds.verify_tls,
            infrastructure=payload.modes.infrastructure,
            dhcp_clients=payload.modes.dhcp_clients,
            arp_clients=payload.modes.arp_clients,
        ),
        persist=_persist_devices,
    )


async def _fetch_configured() -> list[dict[str, Any]]:
    """The inventory of the env-configured firewall, with the persisted modes."""
    return await fetch_pfsense_inventory(
        url=settings.pfsense_effective_url,
        api_key=settings.pfsense_api_key,
        verify_tls=settings.pfsense_verify_tls,
        infrastructure=settings.pfsense_import_infrastructure,
        dhcp_clients=settings.pfsense_import_dhcp_clients,
        arp_clients=settings.pfsense_import_arp_clients,
    )


@router.post("/sync-now", response_model=PfsenseImportResponse)
async def sync_pfsense_now(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> PfsenseImportResponse:
    IMPORTER.require_env()
    return await IMPORTER.import_inline(
        db,
        target=pfsense_target(settings.pfsense_effective_url),
        fetch=_fetch_configured(),
        persist=_persist_devices,
    )


async def auto_sync() -> None:
    """The scheduled sync, from the env config."""
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(
            pfsense_target(settings.pfsense_effective_url),
            fetch_then_persist(_fetch_configured, _persist_devices),
        )


@router.get("/config", response_model=PfsenseConfig)
async def get_pfsense_config(_: str = Depends(get_current_user)) -> PfsenseConfig:
    return PfsenseConfig(
        url=settings.pfsense_effective_url,
        verify_tls=settings.pfsense_verify_tls,
        sync_enabled=settings.pfsense_sync_enabled,
        sync_interval=settings.pfsense_sync_interval,
        credentials_configured=bool(settings.pfsense_api_key),
        modes=_configured_modes(),
    )


@router.post("/config", response_model=PfsenseConfig)
async def save_pfsense_config(
    payload: PfsenseSyncConfig,
    _: str = Depends(get_current_user),
) -> PfsenseConfig:
    IMPORTER.save_sync(
        enabled=payload.sync_enabled,
        interval=payload.sync_interval,
        pfsense_import_infrastructure=payload.modes.infrastructure,
        pfsense_import_dhcp_clients=payload.modes.dhcp_clients,
        pfsense_import_arp_clients=payload.modes.arp_clients,
    )
    return await get_pfsense_config()
