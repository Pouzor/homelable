"""FastAPI router for the OPNsense import + auto-sync config."""

import logging
from typing import Any, NamedTuple

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.schemas.opnsense import (
    OpnsenseConfig,
    OpnsenseConnectionRequest,
    OpnsenseCountsOut,
    OpnsenseImportModes,
    OpnsenseImportResponse,
    OpnsenseSyncConfig,
    OpnsenseTestConnectionResponse,
)
from app.services.credentials import CredentialErrors, resolve_credential
from app.services.import_runs import Importer, fetch_then_persist
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.opnsense_service import (
    SOURCE_CLIENT,
    SOURCE_INFRA,
    fetch_opnsense_inventory,
    opnsense_target,
    test_opnsense_connection,
)

logger = logging.getLogger(__name__)
router = APIRouter()


class _Credentials(NamedTuple):
    api_key: str
    api_secret: str
    verify_tls: bool


def _configured_modes() -> OpnsenseImportModes:
    """The import modes persisted in scan_config.json, used by the sync paths."""
    return OpnsenseImportModes(
        infrastructure=settings.opnsense_import_infrastructure,
        dhcp_clients=settings.opnsense_import_dhcp_clients,
        arp_clients=settings.opnsense_import_arp_clients,
    )


IMPORTER = Importer(
    kind="opnsense",
    label="OPNsense",
    ready=lambda: bool(
        settings.opnsense_effective_url and settings.opnsense_api_key and settings.opnsense_api_secret
    ),
    missing="no OPNsense URL/API key configured",
)

# Matched on the synthetic ``opnsense-{mac}`` ieee, then on the MAC, as for UniFi.
_UPSERT = UpsertSpec(source=SOURCE_INFRA, sources=frozenset({SOURCE_INFRA, SOURCE_CLIENT}))

_CREDENTIAL_ERRORS = CredentialErrors(
    other_target="No OPNsense API secret provided, and the server's is only used for OPNSENSE_URL.",
    missing="No OPNsense API key/secret provided and none configured on the server.",
)


def _resolve_credentials(payload: OpnsenseConnectionRequest) -> _Credentials:
    """The request's key pair, else the env one for the configured firewall.

    The env secret is only ever sent to OPNSENSE_URL: a request naming any
    other address must bring its own. A request using the env secret can turn
    TLS verification on, never off when OPNSENSE_VERIFY_TLS asks for it.
    """
    for_env_firewall = bool(settings.opnsense_effective_url) and payload.url == settings.opnsense_effective_url
    credential = resolve_credential(
        payload.api_secret,
        env_secret=settings.opnsense_api_secret,
        env_configured=bool(settings.opnsense_effective_url and settings.opnsense_api_secret),
        for_env_target=for_env_firewall,
        verify_tls=payload.verify_tls,
        env_verify_tls=settings.opnsense_verify_tls,
        weaker_tls="raise",
        errors=_CREDENTIAL_ERRORS,
    )
    # The key names the secret: a typed one pairs with a typed secret, the
    # env's only with the env's, for OPNSENSE_URL.
    api_key = payload.api_key or (settings.opnsense_api_key if credential.from_env else "")
    if not api_key:
        raise HTTPException(status_code=400, detail=_CREDENTIAL_ERRORS.missing)
    return _Credentials(api_key, credential.secret, credential.verify_tls)


@router.post("/test-connection", response_model=OpnsenseTestConnectionResponse)
async def test_connection_endpoint(
    payload: OpnsenseConnectionRequest,
    _: str = Depends(get_current_user),
) -> OpnsenseTestConnectionResponse:
    creds = _resolve_credentials(payload)
    connected, message, counts = await test_opnsense_connection(
        url=payload.url,
        api_key=creds.api_key,
        api_secret=creds.api_secret,
        verify_tls=creds.verify_tls,
        infrastructure=payload.modes.infrastructure,
        dhcp_clients=payload.modes.dhcp_clients,
        arp_clients=payload.modes.arp_clients,
    )
    return OpnsenseTestConnectionResponse(
        connected=connected,
        message=message,
        counts=None if counts is None else OpnsenseCountsOut(
            infrastructure=counts.infrastructure,
            clients=counts.clients,
            dhcp_servers=list(counts.dhcp_servers),
        ),
    )


async def _persist_devices(db: AsyncSession, devices: list[dict[str, Any]]) -> OpnsenseImportResponse:
    counts = await upsert_inventory(db, _UPSERT, devices)
    kept = [d for d in devices if d.get("ieee_address")]
    clients = sum(1 for d in kept if d.get("source") == SOURCE_CLIENT)
    return OpnsenseImportResponse(
        device_count=len(devices),
        pending_created=counts.created,
        pending_updated=counts.updated,
        infra_count=len(kept) - clients,
        client_count=clients,
    )


@router.post("/import-pending", response_model=OpnsenseImportResponse)
async def import_opnsense_pending(
    payload: OpnsenseConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> OpnsenseImportResponse:
    """Read the firewall and upsert what it knows into the pending device inventory."""
    creds = _resolve_credentials(payload)
    return await IMPORTER.import_inline(
        db,
        target=opnsense_target(payload.url),
        fetch=fetch_opnsense_inventory(
            url=payload.url,
            api_key=creds.api_key,
            api_secret=creds.api_secret,
            verify_tls=creds.verify_tls,
            infrastructure=payload.modes.infrastructure,
            dhcp_clients=payload.modes.dhcp_clients,
            arp_clients=payload.modes.arp_clients,
        ),
        persist=_persist_devices,
    )


async def _fetch_configured() -> list[dict[str, Any]]:
    """The inventory of the env-configured firewall, with the persisted modes."""
    return await fetch_opnsense_inventory(
        url=settings.opnsense_effective_url,
        api_key=settings.opnsense_api_key,
        api_secret=settings.opnsense_api_secret,
        verify_tls=settings.opnsense_verify_tls,
        infrastructure=settings.opnsense_import_infrastructure,
        dhcp_clients=settings.opnsense_import_dhcp_clients,
        arp_clients=settings.opnsense_import_arp_clients,
    )


@router.post("/sync-now", response_model=OpnsenseImportResponse)
async def sync_opnsense_now(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> OpnsenseImportResponse:
    IMPORTER.require_env()
    return await IMPORTER.import_inline(
        db,
        target=opnsense_target(settings.opnsense_effective_url),
        fetch=_fetch_configured(),
        persist=_persist_devices,
    )


async def auto_sync() -> None:
    """The scheduled sync, from the env config."""
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(
            opnsense_target(settings.opnsense_effective_url),
            fetch_then_persist(_fetch_configured, _persist_devices),
        )


@router.get("/config", response_model=OpnsenseConfig)
async def get_opnsense_config(_: str = Depends(get_current_user)) -> OpnsenseConfig:
    return OpnsenseConfig(
        url=settings.opnsense_effective_url,
        verify_tls=settings.opnsense_verify_tls,
        sync_enabled=settings.opnsense_sync_enabled,
        sync_interval=settings.opnsense_sync_interval,
        credentials_configured=bool(settings.opnsense_api_key and settings.opnsense_api_secret),
        modes=_configured_modes(),
    )


@router.post("/config", response_model=OpnsenseConfig)
async def save_opnsense_config(
    payload: OpnsenseSyncConfig,
    _: str = Depends(get_current_user),
) -> OpnsenseConfig:
    IMPORTER.save_sync(
        enabled=payload.sync_enabled,
        interval=payload.sync_interval,
        opnsense_import_infrastructure=payload.modes.infrastructure,
        opnsense_import_dhcp_clients=payload.modes.dhcp_clients,
        opnsense_import_arp_clients=payload.modes.arp_clients,
    )
    return await get_opnsense_config()
