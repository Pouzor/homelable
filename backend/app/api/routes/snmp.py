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
    SnmpImportModes,
    SnmpImportResponse,
    SnmpSharedPort,
    SnmpSyncConfig,
    SnmpTargetResult,
    SnmpTestConnectionResponse,
)
from app.services.credentials import CredentialErrors, resolve_credential
from app.services.discovery_sources import add_source
from app.services.import_runs import Devices, Importer, JobOutcome
from app.services.inventory_sync import find_device_for
from app.services.inventory_upsert import UpsertSpec, upsert_inventory
from app.services.snmp_service import (
    SOURCE,
    SOURCE_ENDPOINT,
    SOURCE_FDB_LINK,
    SOURCE_LINK,
    SnmpAuth,
    SnmpError,
    SnmpFetch,
    TargetStatus,
    fetch_snmp_inventory,
)
from app.services.zigbee_service import merge_zigbee_properties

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
_SOURCES = frozenset({SOURCE, SOURCE_ENDPOINT})
_UPSERT_MAC = UpsertSpec(source=SOURCE, sources=_SOURCES)
_UPSERT_IP = UpsertSpec(source=SOURCE, sources=_SOURCES, match="ip")
_UPSERT_ENDPOINT = UpsertSpec(source=SOURCE_ENDPOINT, sources=_SOURCES)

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


_CANVAS = "canvas"
# Sources that do not confirm a row's type: SNMP itself, and the ``canvas`` a
# canvas save appends (a hand-drawn row, born ``canvas``, is let back in below).
_NOT_VOUCHING = frozenset({None, SOURCE, SOURCE_ENDPOINT, _CANVAS})


async def _known_router_macs(db: AsyncSession) -> set[str]:
    """MACs of routers and firewalls something other than SNMP vouches for.

    They root the link tree. A row only SNMP has seen is left out: its type is
    our own guess from LLDP capabilities, which a MikroTik switch shares with a
    router, and trusting it would let one import's guess steer the next.

    Saving a canvas that holds the row adds ``canvas`` to its sources, but that
    vouches for nothing: the node took the guessed type as it was. Only a node
    drawn by hand (a row born ``canvas``) or another importer counts.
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
        sources = {*(device.discovery_sources or []), device.discovery_source} - _NOT_VOUCHING
        if device.discovery_source == _CANVAS:
            sources.add(_CANVAS)
        if sources and device.mac:
            macs.add(device.mac)
    return macs


async def _fetch(
    db: AsyncSession, targets: list[str], port: int, auth: SnmpAuth, modes: SnmpImportModes
) -> SnmpFetch:
    return await fetch_snmp_inventory(
        targets,
        port,
        auth,
        timeout=settings.snmp_timeout,
        retries=settings.snmp_retries,
        known_router_macs=await _known_router_macs(db),
        endpoint_links=modes.endpoint_links,
        max_macs=modes.edge_port_max_macs,
    )


def _target_results(statuses: list[TargetStatus]) -> list[SnmpTargetResult]:
    return [SnmpTargetResult(**vars(s)) for s in statuses]


def _shared_ports(fetched: SnmpFetch) -> list[SnmpSharedPort]:
    return [SnmpSharedPort(**p) for p in fetched.inventory.shared_ports]


async def _attach_endpoints(
    db: AsyncSession, fetched: SnmpFetch, *, create_unknown: bool
) -> tuple[dict[str, str], int]:
    """Tie each MAC-table host to its inventory row; return key → the row's ieee, and rows created.

    A host is matched by MAC, then by the address the ARP table gives it — only
    when that row holds no other MAC, as a DHCP lease moves. A matched row keeps
    its own description: it gains the SNMP id (so a link can name it), the
    address or MAC it lacked, and a **Switch port** property. A host nothing
    knows is skipped unless ``create_unknown``: a full MAC table is mostly
    phones and guests.
    """
    real: dict[str, str] = {}
    created = 0
    for dev in fetched.inventory.endpoints:
        key, mac, address = dev["ieee_address"], dev["mac"], dev.get("ip")
        row = await find_device_for(db, ip=None, mac=mac, ieee=key)
        if row is None and address:
            by_ip = await find_device_for(db, ip=address, mac=None, ieee=None)
            if by_ip is not None and by_ip.mac in (None, mac):
                row = by_ip
        if row is None:
            if not create_unknown:
                continue
            created += (await upsert_inventory(db, _UPSERT_ENDPOINT, [dev])).created
            row = await find_device_for(db, ip=None, mac=mac, ieee=key)
        else:
            row.ieee_address = row.ieee_address or key
            row.mac = row.mac or mac
            row.ip = row.ip or address
            row.discovery_sources = add_source(
                add_source(row.discovery_sources, row.discovery_source), SOURCE_ENDPOINT
            )
            row.properties = merge_zigbee_properties(list(row.properties or []), dev["properties"])
            await db.flush()
        if row is not None and row.ieee_address:
            real[key] = row.ieee_address
    await db.commit()
    return real, created


async def _replace_links(
    db: AsyncSession, fetched: SnmpFetch, endpoints: dict[str, str] | None
) -> tuple[int, int]:
    """Rewrite the links the answering targets report: (LLDP links, MAC-table links).

    Links are keyed by the IEEE each row actually holds (a switch an IP scan or
    UniFi found first keeps its own). Only links touching a target that answered
    are wiped, so a switch that was down keeps the links it reported last time.
    MAC-table links are only rewritten when this run read the MAC tables
    (``endpoints`` is not None).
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
        return 0, 0

    kinds = [SOURCE_LINK] if endpoints is None else [SOURCE_LINK, SOURCE_FDB_LINK]
    await db.execute(
        sa_delete(InventoryDeviceLink).where(
            InventoryDeviceLink.discovery_source.in_(kinds),
            or_(InventoryDeviceLink.source_ieee.in_(answered), InventoryDeviceLink.target_ieee.in_(answered)),
        )
    )
    batches = [(SOURCE_LINK, inventory.links, real)]
    if endpoints is not None:
        batches.append((SOURCE_FDB_LINK, inventory.endpoint_links, {**real, **endpoints}))
    recorded = [0, 0]
    for slot, (kind, links, ieees) in enumerate(batches):
        for link in links:
            parent, child = ieees.get(link["source"]), ieees.get(link["target"])
            if not (parent and child) or parent == child:
                continue
            db.add(
                InventoryDeviceLink(
                    source_ieee=parent,
                    target_ieee=child,
                    discovery_source=kind,
                    edge_type=link["edge_type"],
                    label=link["label"],
                    speed=link["speed"],
                )
            )
            recorded[slot] += 1
    await db.commit()
    return recorded[0], recorded[1]


async def _persist(db: AsyncSession, fetched: SnmpFetch, modes: SnmpImportModes) -> SnmpImportResponse:
    devices = fetched.inventory.devices
    by_mac = await upsert_inventory(db, _UPSERT_MAC, [d for d in devices if d.get("mac")])
    by_ip = await upsert_inventory(db, _UPSERT_IP, [d for d in devices if not d.get("mac")])
    endpoints: dict[str, str] | None = None
    created = 0
    if modes.endpoint_links:
        endpoints, created = await _attach_endpoints(db, fetched, create_unknown=modes.unknown_endpoints)
    lldp_links, fdb_links = await _replace_links(db, fetched, endpoints)
    return SnmpImportResponse(
        device_count=len(devices),
        pending_created=by_mac.created + by_ip.created,
        pending_updated=by_mac.updated + by_ip.updated,
        link_count=lldp_links + fdb_links,
        endpoint_count=fdb_links,
        endpoints_created=created,
        targets=_target_results(fetched.targets),
        shared_ports=_shared_ports(fetched),
    )


@router.post("/test-connection", response_model=SnmpTestConnectionResponse)
async def test_connection_endpoint(
    payload: SnmpConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> SnmpTestConnectionResponse:
    auth = _resolve_auth(payload)
    try:
        fetched = await _fetch(db, payload.targets, payload.port, auth, payload.modes)
    except SnmpError as exc:
        return SnmpTestConnectionResponse(connected=False, message=str(exc))
    ok = [t for t in fetched.targets if t.ok]
    neighbours = sum(t.neighbours for t in ok)
    message = f"Connected — {len(ok)}/{len(fetched.targets)} target(s) answered, {neighbours} LLDP neighbour(s)"
    if ok and neighbours == 0:
        message += " — is LLDP enabled on the switch?"
    return SnmpTestConnectionResponse(
        connected=True,
        message=message,
        targets=_target_results(fetched.targets),
        shared_ports=_shared_ports(fetched),
    )


@router.post("/import-pending", response_model=SnmpImportResponse)
async def import_snmp_pending(
    payload: SnmpConnectionRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> SnmpImportResponse:
    """Walk the targets and upsert what they report into the pending inventory."""
    auth = _resolve_auth(payload)
    return await _import_inline(db, payload.targets, payload.port, auth, payload.modes)


async def _import_inline(
    db: AsyncSession, targets: list[str], port: int, auth: SnmpAuth, modes: SnmpImportModes
) -> SnmpImportResponse:
    fetched: list[SnmpFetch] = []

    async def fetch() -> Devices:
        result = await _fetch(db, targets, port, auth, modes)
        fetched.append(result)
        return result.inventory.devices

    async def persist(session: AsyncSession, _devices: list[dict[str, Any]]) -> SnmpImportResponse:
        return await _persist(session, fetched[0], modes)

    return await IMPORTER.import_inline(db, target=", ".join(targets), fetch=fetch(), persist=persist)


def _env_hosts() -> list[str]:
    return list(dict.fromkeys(h.strip() for h in settings.snmp_hosts if h.strip()))


def _env_target() -> str:
    return ", ".join(_env_hosts())


def _configured_modes() -> SnmpImportModes:
    return SnmpImportModes(
        endpoint_links=settings.snmp_import_endpoint_links,
        unknown_endpoints=settings.snmp_import_unknown_endpoints,
        edge_port_max_macs=min(64, max(1, settings.snmp_import_edge_port_max_macs)),
    )


def _configured_auth() -> SnmpAuth:
    """The env credential, once ``IMPORTER`` found it ready (the same check)."""
    auth = _env_auth()
    assert auth is not None
    return auth


@router.post("/sync-now", response_model=SnmpImportResponse)
async def sync_snmp_now(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> SnmpImportResponse:
    """One import of SNMP_HOSTS with the env credential and the saved modes."""
    IMPORTER.require_env()
    return await _import_inline(db, _env_hosts(), settings.snmp_port, _configured_auth(), _configured_modes())


async def _sync_job(db: AsyncSession) -> JobOutcome:
    modes = _configured_modes()
    fetched = await _fetch(db, _env_hosts(), settings.snmp_port, _configured_auth(), modes)
    result = await _persist(db, fetched, modes)
    down = [t.host for t in fetched.targets if not t.ok]
    notice = f"No answer from {', '.join(down)}" if down else None
    return JobOutcome(result.device_count, notice)


async def auto_sync() -> None:
    """The scheduled sync, from the env config. It refreshes the inventory and
    its links; it never touches a canvas."""
    if IMPORTER.auto_sync_ready():
        await IMPORTER.sync_from_env(_env_target(), _sync_job)


@router.get("/config", response_model=SnmpConfig)
async def get_snmp_config(_: str = Depends(get_current_user)) -> SnmpConfig:
    return SnmpConfig(
        hosts=_env_hosts(),
        port=settings.snmp_port,
        version=settings.snmp_version,
        credentials_configured=settings.snmp_credentials_configured,
        sync_enabled=settings.snmp_sync_enabled,
        sync_interval=settings.snmp_sync_interval,
        modes=_configured_modes(),
    )


@router.post("/config", response_model=SnmpConfig)
async def save_snmp_config(
    payload: SnmpSyncConfig,
    _: str = Depends(get_current_user),
) -> SnmpConfig:
    IMPORTER.save_sync(
        enabled=payload.sync_enabled,
        interval=payload.sync_interval,
        snmp_import_endpoint_links=payload.modes.endpoint_links,
        snmp_import_unknown_endpoints=payload.modes.unknown_endpoints,
        snmp_import_edge_port_max_macs=payload.modes.edge_port_max_macs,
    )
    return await get_snmp_config()
