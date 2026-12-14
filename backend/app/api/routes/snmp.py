"""FastAPI router for the SNMP / LLDP import."""

import logging
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import delete as sa_delete
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.database import get_db
from app.db.models import InventoryDevice, InventoryDeviceLink, Node
from app.schemas.snmp import (
    SnmpConfig,
    SnmpConnectionRequest,
    SnmpCredentials,
    SnmpImportResponse,
    SnmpTargetResult,
    SnmpTestConnectionResponse,
)
from app.services.credentials import CredentialErrors, resolve_credential
from app.services.import_runs import Devices, Importer
from app.services.inventory_sync import find_device_for
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.snmp_service import (
    SOURCE,
    SOURCE_LINK,
    SnmpAuth,
    SnmpError,
    SnmpFetch,
    TargetStatus,
    fetch_snmp_inventory,
)

logger = logging.getLogger(__name__)
router = APIRouter()

IMPORTER = Importer(
    kind="snmp",
    label="SNMP",
    ready=lambda: bool(settings.snmp_hosts and settings.snmp_credentials_configured),
    missing="no SNMP_HOSTS/credential configured",
)

# A device with a MAC is matched on it; one an agent only knows by address
# (no MAC chassis id) on the address, so an IP-scanned row is not doubled.
_UPSERT_MAC = UpsertSpec(source=SOURCE, sources=frozenset({SOURCE}))
_UPSERT_IP = UpsertSpec(source=SOURCE, sources=frozenset({SOURCE}), match="ip")

_CREDENTIAL_ERRORS = CredentialErrors(
    other_target=(
        "The server's SNMP credential is only sent to the hosts in SNMP_HOSTS (on SNMP_PORT) — "
        "enter a community or v3 user for these targets."
    ),
    missing="No SNMP credential provided and none configured on the server.",
)


def _request_auth(creds: SnmpCredentials | None) -> SnmpAuth | None:
    """The credential typed in the request, when it is complete."""
    if creds is None:
        return None
    auth = SnmpAuth(
        version=creds.version,
        community=creds.community or "",
        user=creds.v3_user or "",
        auth_proto=creds.v3_auth_protocol,
        auth_key=creds.v3_auth_key or "",
        priv_proto=creds.v3_priv_protocol,
        priv_key=creds.v3_priv_key or "",
    )
    return auth if auth.complete else None


def _env_auth() -> SnmpAuth | None:
    auth = SnmpAuth(
        version=settings.snmp_version,
        community=settings.snmp_community,
        user=settings.snmp_v3_user,
        auth_proto=settings.snmp_v3_auth_proto,
        auth_key=settings.snmp_v3_auth_key,
        priv_proto=settings.snmp_v3_priv_proto,
        priv_key=settings.snmp_v3_priv_key,
    )
    return auth if auth.complete else None


def _norm(host: str) -> str:
    return host.strip().lower().rstrip(".")


def _targets_env_hosts(payload: SnmpConnectionRequest) -> bool:
    """Every target is one of SNMP_HOSTS, on SNMP_PORT."""
    env_hosts = {_norm(h) for h in settings.snmp_hosts if h.strip()}
    return (
        bool(env_hosts)
        and payload.port == settings.snmp_port
        and all(_norm(t) in env_hosts for t in payload.targets)
    )


def _resolve_auth(payload: SnmpConnectionRequest) -> SnmpAuth:
    """The request's credential, else the env's — and the env's only for its own hosts."""
    credential = resolve_credential(
        _request_auth(payload.credentials),
        env_secret=_env_auth(),
        env_configured=IMPORTER.ready(),
        for_env_target=_targets_env_hosts(payload),
        # No TLS in SNMP: neither side ever weakens anything.
        verify_tls=True,
        env_verify_tls=True,
        weaker_tls="raise",
        errors=_CREDENTIAL_ERRORS,
    )
    return credential.secret


async def _known_router_macs(db: AsyncSession) -> set[str]:
    """MACs of routers and firewalls something other than SNMP vouches for.

    They root the link tree. A row only SNMP has seen is left out: its type is
    our own guess from LLDP capabilities, which a MikroTik switch shares with a
    router, and trusting it would let one import's guess steer the next.
    """
    types = ("router", "firewall")
    rows = await db.execute(
        select(InventoryDevice, Node.type)
        .outerjoin(Node, Node.device_id == InventoryDevice.id)
        .where(InventoryDevice.mac.is_not(None))
    )
    macs: set[str] = set()
    for device, placed_type in rows.all():
        if device.suggested_type not in types and placed_type not in types:
            continue
        sources = {*(device.discovery_sources or []), device.discovery_source} - {None, SOURCE}
        if sources and device.mac:
            macs.add(device.mac)
    return macs


async def _fetch(db: AsyncSession, payload: SnmpConnectionRequest, auth: SnmpAuth) -> SnmpFetch:
    return await fetch_snmp_inventory(
        payload.targets,
        payload.port,
        auth,
        timeout=settings.snmp_timeout,
        retries=settings.snmp_retries,
        known_router_macs=await _known_router_macs(db),
    )


def _target_results(statuses: list[TargetStatus]) -> list[SnmpTargetResult]:
    return [SnmpTargetResult(**vars(s)) for s in statuses]


async def _replace_links(db: AsyncSession, fetched: SnmpFetch) -> int:
    """Rewrite the links the answering targets report.

    Links are keyed by the IEEE each row actually holds (a switch an IP scan or
    UniFi found first keeps its own). Only links touching a target that answered
    are wiped, so a switch that was down keeps the links it reported last time.
    """
    inventory = fetched.inventory
    real: dict[str, str] = {}
    for dev in inventory.devices:
        row = await find_device_for(
            db, ip=None if dev.get("mac") else dev.get("ip"), mac=dev.get("mac"), ieee=dev["ieee_address"]
        )
        if row is not None and row.ieee_address:
            real[dev["ieee_address"]] = row.ieee_address
    answered = [real[k] for k in inventory.target_ieees if k in real]
    if not answered:
        return 0

    await db.execute(
        sa_delete(InventoryDeviceLink).where(
            InventoryDeviceLink.discovery_source == SOURCE_LINK,
            or_(InventoryDeviceLink.source_ieee.in_(answered), InventoryDeviceLink.target_ieee.in_(answered)),
        )
    )
    recorded = 0
    for link in inventory.links:
        parent, child = real.get(link["source"]), real.get(link["target"])
        if not (parent and child) or parent == child:
            continue
        db.add(
            InventoryDeviceLink(
                source_ieee=parent,
                target_ieee=child,
                discovery_source=SOURCE_LINK,
                edge_type=link["edge_type"],
                label=link["label"],
                speed=link["speed"],
            )
        )
        recorded += 1
    await db.commit()
    return recorded


async def _persist(db: AsyncSession, fetched: SnmpFetch) -> SnmpImportResponse:
    devices = fetched.inventory.devices
    by_mac = await upsert_inventory(db, _UPSERT_MAC, [d for d in devices if d.get("mac")])
    by_ip = await upsert_inventory(db, _UPSERT_IP, [d for d in devices if not d.get("mac")])
    links = await _replace_links(db, fetched)
    return SnmpImportResponse(
        device_count=len(devices),
        pending_created=by_mac.created + by_ip.created,
        pending_updated=by_mac.updated + by_ip.updated,
        link_count=links,
        targets=_target_results(fetched.targets),
    )


@router.post("/test-connection", response_model=SnmpTestConnectionResponse)
async def test_connection_endpoint(
    payload: SnmpConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> SnmpTestConnectionResponse:
    auth = _resolve_auth(payload)
    try:
        fetched = await _fetch(db, payload, auth)
    except SnmpError as exc:
        return SnmpTestConnectionResponse(connected=False, message=str(exc))
    ok = [t for t in fetched.targets if t.ok]
    neighbours = sum(t.neighbours for t in ok)
    message = f"Connected — {len(ok)}/{len(fetched.targets)} target(s) answered, {neighbours} LLDP neighbour(s)"
    if ok and neighbours == 0:
        message += " — is LLDP enabled on the switch?"
    return SnmpTestConnectionResponse(connected=True, message=message, targets=_target_results(fetched.targets))


@router.post("/import-pending", response_model=SnmpImportResponse)
async def import_snmp_pending(
    payload: SnmpConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> SnmpImportResponse:
    """Walk the targets and upsert what they report into the pending inventory."""
    auth = _resolve_auth(payload)
    fetched: list[SnmpFetch] = []

    async def fetch() -> Devices:
        result = await _fetch(db, payload, auth)
        fetched.append(result)
        return result.inventory.devices

    async def persist(session: AsyncSession, _devices: list[dict[str, Any]]) -> SnmpImportResponse:
        return await _persist(session, fetched[0])

    return await IMPORTER.import_inline(db, target=", ".join(payload.targets), fetch=fetch(), persist=persist)


@router.get("/config", response_model=SnmpConfig)
async def get_snmp_config(_: str = Depends(get_current_user)) -> SnmpConfig:
    return SnmpConfig(
        hosts=list(settings.snmp_hosts),
        port=settings.snmp_port,
        version=settings.snmp_version,
        credentials_configured=settings.snmp_credentials_configured,
    )
