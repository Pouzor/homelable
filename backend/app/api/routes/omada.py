"""FastAPI router for TP-Link Omada SDN Controller import + auto-sync config."""

import logging
from typing import Any, NamedTuple

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.schemas.omada import (
    OmadaConfig,
    OmadaConnectionRequest,
    OmadaImportModes,
    OmadaImportResponse,
    OmadaSyncConfig,
    OmadaTestConnectionResponse,
)
from app.services.credentials import CredentialErrors, resolve_credential
from app.services.import_runs import Importer, fetch_then_persist
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.omada_service import (
    SOURCE_CLIENT,
    SOURCE_INFRA,
    fetch_omada_inventory,
    omada_target,
    test_omada_connection,
)

logger = logging.getLogger(__name__)
router = APIRouter()


class _Credentials(NamedTuple):
    omada_id: str
    client_id: str
    client_secret: str
    verify_tls: bool


def _configured_modes() -> OmadaImportModes:
    """The import modes persisted in scan_config.json, used by the sync paths."""
    return OmadaImportModes(
        infrastructure=settings.omada_import_infrastructure,
        clients=settings.omada_import_clients,
    )


IMPORTER = Importer(
    kind="omada",
    label="Omada",
    ready=lambda: bool(
        settings.omada_effective_url and settings.omada_client_id and settings.omada_client_secret
    ),
    missing="no Omada URL/credentials configured",
)

# Matched on the synthetic ``omada-{mac}`` ieee, then on the MAC, as for UniFi.
_UPSERT = UpsertSpec(source=SOURCE_INFRA, sources=frozenset({SOURCE_INFRA, SOURCE_CLIENT}))


_CREDENTIAL_ERRORS = CredentialErrors(
    other_target="No Omada client secret provided, and the server's is only used for OMADA_URL.",
    missing="No Omada client ID/secret provided and none configured on the server.",
)


def _resolve_credentials(payload: OmadaConnectionRequest) -> _Credentials:
    """The request's credentials, else the env ones for the configured controller.

    The env secret is only ever sent to OMADA_URL: a request naming any other
    address must bring its own, or the secret could be posted to a host of the
    caller's choosing. For the same reason a request using the env secret can
    turn TLS verification on, never off when OMADA_VERIFY_TLS asks for it.
    """
    for_env_controller = bool(settings.omada_effective_url) and payload.url == settings.omada_effective_url
    omada_id = payload.omada_id or (settings.omada_id if for_env_controller else "")
    # The client id is not a secret: one typed with the env secret, or the
    # env's with a typed secret, still only pairs up for OMADA_URL.
    client_id = payload.client_id or (settings.omada_client_id if for_env_controller else "")
    credential = resolve_credential(
        payload.client_secret,
        env_secret=settings.omada_client_secret,
        env_configured=bool(settings.omada_effective_url and settings.omada_client_secret),
        for_env_target=for_env_controller,
        verify_tls=payload.verify_tls,
        env_verify_tls=settings.omada_verify_tls,
        weaker_tls="raise",
        errors=_CREDENTIAL_ERRORS,
    )
    if not client_id:
        raise HTTPException(status_code=400, detail=_CREDENTIAL_ERRORS.missing)
    return _Credentials(omada_id or "", client_id, credential.secret, credential.verify_tls)


@router.post("/test-connection", response_model=OmadaTestConnectionResponse)
async def test_connection_endpoint(
    payload: OmadaConnectionRequest,
    _: str = Depends(get_current_user),
) -> OmadaTestConnectionResponse:
    creds = _resolve_credentials(payload)
    connected, message, counts = await test_omada_connection(
        url=payload.url,
        omada_id=creds.omada_id,
        client_id=creds.client_id,
        client_secret=creds.client_secret,
        site=payload.site,
        verify_tls=creds.verify_tls,
        clients=payload.modes.clients,
    )
    return OmadaTestConnectionResponse(connected=connected, message=message, counts=counts)


async def _persist_devices(db: AsyncSession, devices: list[dict[str, Any]]) -> OmadaImportResponse:
    counts = await upsert_inventory(db, _UPSERT, devices)
    kept = [d for d in devices if d.get("ieee_address")]
    clients = sum(1 for d in kept if d.get("source") == SOURCE_CLIENT)
    return OmadaImportResponse(
        device_count=len(devices),
        pending_created=counts.created,
        pending_updated=counts.updated,
        infra_count=len(kept) - clients,
        client_count=clients,
    )


@router.post("/import-pending", response_model=OmadaImportResponse)
async def import_omada_pending(
    payload: OmadaConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> OmadaImportResponse:
    """Fetch the Omada inventory and upsert it into the pending device inventory."""
    creds = _resolve_credentials(payload)
    return await IMPORTER.import_inline(
        db,
        target=omada_target(payload.url),
        fetch=fetch_omada_inventory(
            url=payload.url,
            omada_id=creds.omada_id,
            client_id=creds.client_id,
            client_secret=creds.client_secret,
            site=payload.site,
            verify_tls=creds.verify_tls,
            infrastructure=payload.modes.infrastructure,
            clients=payload.modes.clients,
        ),
        persist=_persist_devices,
    )


async def _fetch_configured() -> list[dict[str, Any]]:
    """The inventory of the env-configured controller, with the persisted modes."""
    return await fetch_omada_inventory(
        url=settings.omada_effective_url,
        omada_id=settings.omada_id,
        client_id=settings.omada_client_id,
        client_secret=settings.omada_client_secret,
        site=settings.omada_site,
        verify_tls=settings.omada_verify_tls,
        infrastructure=settings.omada_import_infrastructure,
        clients=settings.omada_import_clients,
    )


@router.post("/sync-now", response_model=OmadaImportResponse)
async def sync_omada_now(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> OmadaImportResponse:
    IMPORTER.require_env()
    return await IMPORTER.import_inline(
        db,
        target=omada_target(settings.omada_effective_url),
        fetch=_fetch_configured(),
        persist=_persist_devices,
    )


async def auto_sync() -> None:
    """The scheduled sync, from the env config."""
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(
            omada_target(settings.omada_effective_url),
            fetch_then_persist(_fetch_configured, _persist_devices),
        )


@router.get("/config", response_model=OmadaConfig)
async def get_omada_config(_: str = Depends(get_current_user)) -> OmadaConfig:
    return OmadaConfig(
        url=settings.omada_effective_url,
        omada_id=settings.omada_id,
        site=settings.omada_site,
        verify_tls=settings.omada_verify_tls,
        sync_enabled=settings.omada_sync_enabled,
        sync_interval=settings.omada_sync_interval,
        credentials_configured=bool(settings.omada_client_id and settings.omada_client_secret),
        modes=_configured_modes(),
    )


@router.post("/config", response_model=OmadaConfig)
async def save_omada_config(
    payload: OmadaSyncConfig,
    _: str = Depends(get_current_user),
) -> OmadaConfig:
    IMPORTER.save_sync(
        enabled=payload.sync_enabled,
        interval=payload.sync_interval,
        omada_import_infrastructure=payload.modes.infrastructure,
        omada_import_clients=payload.modes.clients,
    )
    return await get_omada_config()
