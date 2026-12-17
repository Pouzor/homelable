"""/api/v1/snmp: credentials, import into the inventory, links, and edges on approve.

The walks are the recorded fixtures (``fixtures/snmp``); only ``walk_target``
— the network — is replaced.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.models import Design, Edge, InventoryDevice, InventoryDeviceLink, ScanRun
from app.services import snmp_service
from app.services.snmp_service import SOURCE_LINK, SnmpAuth, SnmpError
from tests.snmp_walks import load_walk

CORE_IP, DESK_IP = "192.168.1.2", "192.168.1.3"
CORE = "02:00:00:00:0a:01"
DESK = "02:00:00:00:0b:01"
ROUTER = "02:00:00:00:01:01"
PVE = "02:00:00:00:0d:01"
WALKS = {CORE_IP: "core_switch", DESK_IP: "desk_switch", "192.168.1.10": "lldpd_host"}
CREDS = {"version": "2c", "community": "public"}


@pytest.fixture(autouse=True)
def _blank_snmp_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """No SNMP env, whatever the developer's .env says."""
    for name, value in {
        "snmp_hosts": [], "snmp_port": 161, "snmp_version": "2c", "snmp_community": "",
        "snmp_v3_user": "", "snmp_v3_auth_key": "", "snmp_v3_priv_key": "",
    }.items():
        monkeypatch.setattr(settings, name, value)


@pytest.fixture
def walks(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, SnmpAuth]]:
    """Serve the fixtures; record who was walked with which credential. A host
    listed in ``down`` times out."""
    calls: list[tuple[str, SnmpAuth]] = []

    async def fake(host: str, port: int, auth: SnmpAuth, *, timeout: float, retries: int) -> dict[str, Any]:
        calls.append((host, auth))
        if host not in WALKS:
            raise SnmpError("No SNMP response received before timeout")
        return load_walk(WALKS[host])

    monkeypatch.setattr(snmp_service, "walk_target", fake)
    return calls


async def _import(client: AsyncClient, headers: dict, targets: list[str], **extra: Any):
    body = {"targets": targets, "credentials": CREDS, **extra}
    return await client.post("/api/v1/snmp/import-pending", json=body, headers=headers)


async def _rows(db: AsyncSession) -> dict[str, InventoryDevice]:
    return {r.mac or r.ieee_address: r for r in (await db.execute(select(InventoryDevice))).scalars().all()}


async def _links(db: AsyncSession) -> dict[tuple[str, str], InventoryDeviceLink]:
    rows = (await db.execute(select(InventoryDeviceLink))).scalars().all()
    return {(r.source_ieee, r.target_ieee): r for r in rows}


# ── import ───────────────────────────────────────────────────────────────────


async def test_import_creates_devices_and_links(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    res = await _import(client, headers, [CORE_IP, DESK_IP])
    assert res.status_code == 200, res.text
    body = res.json()
    assert (body["device_count"], body["pending_created"], body["pending_updated"], body["link_count"]) == (5, 5, 0, 4)
    assert [(t["host"], t["ok"], t["name"], t["neighbours"]) for t in body["targets"]] == [
        (CORE_IP, True, "core-sw", 3), (DESK_IP, True, "desk-sw", 2),
    ]

    rows = await _rows(db_session)
    core = rows[CORE]
    assert (core.friendly_name, core.ip, core.suggested_type, core.status) == ("core-sw", CORE_IP, "switch", "pending")
    assert core.discovery_sources == ["snmp"]
    uplink = (await _links(db_session))[(f"snmp-{CORE}", f"snmp-{DESK}")]
    assert (uplink.discovery_source, uplink.edge_type, uplink.label, uplink.speed) == (
        SOURCE_LINK, "ethernet", "port 3 → sfp1", "10 Gbps"
    )

    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status, run.devices_found, run.ranges) == ("snmp", "done", 5, [f"{CORE_IP}, {DESK_IP}"])


async def test_reimport_updates_and_does_not_duplicate(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    await _import(client, headers, [CORE_IP, DESK_IP])
    res = await _import(client, headers, [CORE_IP, DESK_IP])
    assert (res.json()["pending_created"], res.json()["pending_updated"]) == (0, 5)
    assert len(await _rows(db_session)) == 5
    assert len(await _links(db_session)) == 4


async def test_a_device_an_ip_scan_found_is_matched_by_mac_and_keeps_its_name(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    db_session.add(InventoryDevice(
        id=str(uuid.uuid4()), ip="192.168.1.10", mac=PVE, friendly_name="Proxmox", suggested_type="proxmox",
        status="approved", discovery_source="arp", discovery_sources=["arp"],
    ))
    await db_session.commit()

    await _import(client, headers, [DESK_IP])
    rows = await _rows(db_session)
    pve = rows[PVE]
    assert (pve.friendly_name, pve.suggested_type, pve.status) == ("Proxmox", "proxmox", "approved")
    # It gains the SNMP id so a link can name it, and the port it hangs off.
    assert pve.ieee_address == f"snmp-{PVE}"
    assert set(pve.discovery_sources) == {"arp", "snmp"}
    assert {p["key"]: p["value"] for p in pve.properties}["Switch port"] == "desk-sw ether2"
    assert (f"snmp-{DESK}", f"snmp-{PVE}") in await _links(db_session)


async def test_links_use_the_ieee_a_row_already_holds(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    db_session.add(InventoryDevice(
        id=str(uuid.uuid4()), ieee_address=f"unifi-{DESK}", mac=DESK, friendly_name="USW",
        status="pending", discovery_source="unifi", discovery_sources=["unifi"],
    ))
    await db_session.commit()
    await _import(client, headers, [CORE_IP, DESK_IP])
    assert (f"snmp-{CORE}", f"unifi-{DESK}") in await _links(db_session)


async def test_a_target_that_is_down_keeps_its_links_and_is_reported(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    await _import(client, headers, [CORE_IP, DESK_IP])
    saved = WALKS.pop(DESK_IP)
    try:
        res = await _import(client, headers, [CORE_IP, DESK_IP])
    finally:
        WALKS[DESK_IP] = saved
    assert res.status_code == 200
    assert [(t["host"], t["ok"]) for t in res.json()["targets"]] == [(CORE_IP, True), (DESK_IP, False)]
    # desk-sw did not answer: what it reported last time (desk → pve) stays.
    assert (f"snmp-{DESK}", f"snmp-{PVE}") in await _links(db_session)
    assert len(await _links(db_session)) == 4


async def test_a_moved_cable_replaces_the_old_link(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    await _import(client, headers, [DESK_IP])
    db_session.add(InventoryDeviceLink(source_ieee=f"snmp-{DESK}", target_ieee="pve-guest",
                                       discovery_source="proxmox"))
    await db_session.commit()
    # pve moved off desk-sw: it no longer reports it.
    walk = load_walk("desk_switch")
    trimmed = {oid: v for oid, v in walk.items() if not oid.endswith(".12345.2.2") and ".12345.2.2." not in oid}

    async def moved(host: str, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return trimmed

    monkeypatch.setattr(snmp_service, "walk_target", moved)
    await _import(client, headers, [DESK_IP])
    links = await _links(db_session)
    assert (f"snmp-{DESK}", f"snmp-{PVE}") not in links
    # Another source's link on the same device is not ours to drop.
    assert (f"snmp-{DESK}", "pve-guest") in links


async def test_a_router_another_source_knows_roots_the_links(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    db_session.add(InventoryDevice(
        id=str(uuid.uuid4()), ip="192.168.1.1", mac=ROUTER, friendly_name="gw", suggested_type="router",
        status="pending", discovery_source="arp", discovery_sources=["arp"],
    ))
    await db_session.commit()
    await _import(client, headers, [CORE_IP, DESK_IP])
    links = await _links(db_session)
    assert (f"snmp-{ROUTER}", f"snmp-{CORE}") in links


async def test_our_own_router_guess_does_not_steer_the_next_import(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    await _import(client, headers, [CORE_IP, DESK_IP])
    rows = await _rows(db_session)
    assert rows[ROUTER].suggested_type == "router"  # SNMP's own guess
    await _import(client, headers, [CORE_IP, DESK_IP])
    assert (f"snmp-{CORE}", f"snmp-{ROUTER}") in await _links(db_session)


async def test_import_fails_with_502_when_nothing_answers(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    res = await _import(client, headers, ["10.9.9.9"])
    assert res.status_code == 502
    assert "10.9.9.9" in res.json()["detail"]
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status) == ("snmp", "error")


# ── approve → edges ────────────────────────────────────────────────────────


async def test_bulk_approve_draws_the_cables(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    design = Design(id=str(uuid.uuid4()), name="Net")
    db_session.add(design)
    await db_session.commit()
    await _import(client, headers, [CORE_IP, DESK_IP])

    rows = await _rows(db_session)
    res = await client.post(
        "/api/v1/scan/pending/bulk-approve",
        json={"device_ids": [r.id for r in rows.values()], "design_id": design.id},
        headers=headers,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["edges_created"] == 4
    node_of = dict(zip(body["device_ids"], body["node_ids"], strict=True))
    uplink = next(e for e in body["edges"] if e["target"] == node_of[rows[DESK].id])
    assert uplink["source"] == node_of[rows[CORE].id]
    assert (uplink["type"], uplink["label"], uplink["speed"]) == ("ethernet", "port 3 → sfp1", "10 Gbps")
    assert (uplink["source_handle"], uplink["target_handle"]) == ("bottom", "top")
    assert {e.type for e in (await db_session.execute(select(Edge))).scalars().all()} == {"ethernet"}


# ── credentials ──────────────────────────────────────────────────────────────


async def test_request_credential_is_used(client: AsyncClient, headers: dict, walks: list) -> None:
    res = await client.post("/api/v1/snmp/import-pending", headers=headers, json={
        "targets": [CORE_IP],
        "credentials": {"version": "3", "v3_user": "lab", "v3_auth_protocol": "SHA", "v3_auth_key": "authpass1",
                        "v3_priv_protocol": "AES", "v3_priv_key": "privpass1"},
    })
    assert res.status_code == 200, res.text
    (_, auth), = walks
    assert (auth.version, auth.user, auth.auth_proto, auth.auth_key, auth.priv_proto, auth.priv_key) == (
        "3", "lab", "SHA", "authpass1", "AES", "privpass1"
    )


async def test_no_credential_anywhere_is_a_400(client: AsyncClient, headers: dict, walks: list) -> None:
    res = await client.post("/api/v1/snmp/import-pending", json={"targets": [CORE_IP]}, headers=headers)
    assert res.status_code == 400
    assert res.json()["detail"] == "No SNMP credential provided and none configured on the server."
    assert walks == []


async def test_env_credential_goes_to_env_hosts_only(
    client: AsyncClient, headers: dict, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "snmp_hosts", [CORE_IP, DESK_IP])
    monkeypatch.setattr(settings, "snmp_community", "envsecret")

    ok = await client.post("/api/v1/snmp/import-pending", json={"targets": [DESK_IP]}, headers=headers)
    assert ok.status_code == 200, ok.text
    assert walks[-1][1].community == "envsecret"

    for body in ({"targets": [CORE_IP, "10.6.6.6"]}, {"targets": [CORE_IP], "port": 1161}):
        res = await client.post("/api/v1/snmp/import-pending", json=body, headers=headers)
        assert res.status_code == 400
        assert "only sent to the hosts in SNMP_HOSTS" in res.json()["detail"]
    assert len(walks) == 1


async def test_an_incomplete_request_credential_falls_back_to_the_env(
    client: AsyncClient, headers: dict, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "snmp_hosts", [CORE_IP])
    monkeypatch.setattr(settings, "snmp_community", "envsecret")
    res = await client.post("/api/v1/snmp/import-pending", headers=headers,
                            json={"targets": [CORE_IP], "credentials": {"version": "2c", "community": ""}})
    assert res.status_code == 200
    assert walks[-1][1].community == "envsecret"


@pytest.mark.parametrize(
    "targets",
    [[], ["   "], ["10.0.0.1; rm -rf /"], ["a b"], [f"10.0.0.{i}" for i in range(33)]],
)
async def test_bad_targets_are_rejected(client: AsyncClient, headers: dict, walks: list, targets: list[str]) -> None:
    res = await _import(client, headers, targets)
    assert res.status_code == 422
    assert walks == []


async def test_targets_are_trimmed_and_deduplicated(client: AsyncClient, headers: dict, walks: list) -> None:
    res = await _import(client, headers, [f" {CORE_IP} ", CORE_IP, "switch.lan", "fe80::1"])
    assert res.status_code == 200
    assert [host for host, _ in walks] == [CORE_IP, "switch.lan", "fe80::1"]


async def test_routes_need_auth(client: AsyncClient) -> None:
    for path in ("/api/v1/snmp/import-pending", "/api/v1/snmp/test-connection"):
        assert (await client.post(path, json={"targets": [CORE_IP]})).status_code == 401
    assert (await client.get("/api/v1/snmp/config")).status_code == 401


# ── test-connection / config ─────────────────────────────────────────────────


async def test_test_connection_reports_each_target(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    res = await client.post("/api/v1/snmp/test-connection", headers=headers,
                            json={"targets": [CORE_IP, "10.9.9.9"], "credentials": CREDS})
    body = res.json()
    assert body["connected"] is True
    assert body["message"] == "Connected — 1/2 target(s) answered, 3 LLDP neighbour(s)"
    assert [(t["host"], t["ok"], t["error"]) for t in body["targets"]] == [
        (CORE_IP, True, None), ("10.9.9.9", False, "No SNMP response received before timeout"),
    ]
    # A test writes nothing.
    assert (await db_session.execute(select(InventoryDevice))).scalars().all() == []


async def test_test_connection_hints_at_lldp_when_no_neighbour(
    client: AsyncClient, headers: dict, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def bare(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return {"1.3.6.1.2.1.1.5.0": b"printer"}

    monkeypatch.setattr(snmp_service, "walk_target", bare)
    res = await client.post("/api/v1/snmp/test-connection", headers=headers,
                            json={"targets": [CORE_IP], "credentials": CREDS})
    assert res.json()["message"].endswith("is LLDP enabled on the switch?")


async def test_test_connection_when_nothing_answers(client: AsyncClient, headers: dict, walks: list) -> None:
    res = await client.post("/api/v1/snmp/test-connection", headers=headers,
                            json={"targets": ["10.9.9.9"], "credentials": CREDS})
    body = res.json()
    assert (body["connected"], body["targets"]) == (False, [])
    assert "10.9.9.9" in body["message"]


async def test_config_shows_the_env_without_its_secret(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "snmp_hosts", [CORE_IP])
    monkeypatch.setattr(settings, "snmp_community", "envsecret")
    res = await client.get("/api/v1/snmp/config", headers=headers)
    assert res.json() == {
        "hosts": [CORE_IP], "port": 161, "version": "2c", "credentials_configured": True,
        "sync_enabled": settings.snmp_sync_enabled, "sync_interval": settings.snmp_sync_interval,
        "modes": {
            "endpoint_links": settings.snmp_import_endpoint_links,
            "unknown_endpoints": settings.snmp_import_unknown_endpoints,
            "edge_port_max_macs": settings.snmp_import_edge_port_max_macs,
        },
    }
    assert "envsecret" not in res.text


# ── Tier 2: hosts from the MAC tables ───────────────────────────────────────

PRINTER = "02:00:00:00:e0:01"
PI = "02:00:00:00:f0:01"
NAS = "02:00:00:00:f0:02"


def _known(db: AsyncSession, **cols: Any) -> InventoryDevice:
    row = InventoryDevice(id=str(uuid.uuid4()), status="pending", discovery_source="arp",
                          discovery_sources=["arp"], **cols)
    db.add(row)
    return row


async def test_known_hosts_are_tied_to_their_switch_port(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    _known(db_session, mac=PI, ip="192.168.1.60", friendly_name="pi-hole", suggested_type="server")
    # The NAS was found by address only: the ARP table gives it its MAC.
    _known(db_session, ip="192.168.1.40", friendly_name="truenas", suggested_type="nas")
    await db_session.commit()

    res = await _import(client, headers, [CORE_IP, DESK_IP])
    body = res.json()
    assert (body["endpoint_count"], body["endpoints_created"], body["link_count"]) == (2, 0, 6)
    assert body["shared_ports"] == [{"switch": "core-sw", "port": "port 5", "macs": 3}]
    assert [(t["host"], t["endpoints"]) for t in body["targets"]] == [(CORE_IP, 1), (DESK_IP, 2)]

    rows = await _rows(db_session)
    pi, nas = rows[PI], rows[NAS]
    # Their description is theirs; they gain the SNMP id, the source and the port.
    assert (pi.friendly_name, pi.suggested_type, pi.ieee_address) == ("pi-hole", "server", f"snmp-{PI}")
    assert set(pi.discovery_sources) == {"arp", "snmp-endpoint"}
    assert {p["key"]: p["value"] for p in pi.properties}["Switch port"] == "desk-sw ether3"
    assert (nas.friendly_name, nas.ip) == ("truenas", "192.168.1.40")

    links = await _links(db_session)
    pi_link = links[(f"snmp-{DESK}", f"snmp-{PI}")]
    assert (pi_link.discovery_source, pi_link.label, pi_link.speed) == ("snmp_fdb", "ether3", "1 Gbps")
    assert (f"snmp-{DESK}", f"snmp-{NAS}") in links
    # The printer is in nobody's inventory: skipped by default.
    assert PRINTER not in rows


async def test_an_address_now_held_by_another_mac_is_not_matched(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    _known(db_session, mac="02:00:00:00:77:77", ip="192.168.1.60", friendly_name="old lease")
    await db_session.commit()
    res = await _import(client, headers, [DESK_IP])
    # 192.168.1.60 is the Pi's address now, but that row holds another MAC.
    assert res.json()["endpoint_count"] == 0
    rows = await _rows(db_session)
    assert rows["02:00:00:00:77:77"].ieee_address is None
    assert PI not in rows


async def test_unknown_hosts_are_created_when_asked(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    res = await _import(client, headers, [CORE_IP, DESK_IP],
                        modes={"endpoint_links": True, "unknown_endpoints": True, "edge_port_max_macs": 1})
    body = res.json()
    assert (body["endpoint_count"], body["endpoints_created"]) == (3, 3)
    printer = (await _rows(db_session))[PRINTER]
    assert (printer.friendly_name, printer.ip, printer.status) == ("192.168.1.50", "192.168.1.50", "pending")
    assert printer.discovery_sources == ["snmp-endpoint"]

    again = (await _import(client, headers, [CORE_IP, DESK_IP],
                           modes={"unknown_endpoints": True})).json()
    assert (again["endpoint_count"], again["endpoints_created"]) == (3, 0)
    assert len([k for k in await _links(db_session) if k[1] == f"snmp-{PRINTER}"]) == 1


async def test_turning_endpoints_off_keeps_the_links_already_found(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    _known(db_session, mac=PI, friendly_name="pi")
    await db_session.commit()
    await _import(client, headers, [DESK_IP])
    res = await _import(client, headers, [DESK_IP], modes={"endpoint_links": False})
    assert (res.json()["endpoint_count"], res.json()["shared_ports"]) == (0, [])
    assert (f"snmp-{DESK}", f"snmp-{PI}") in await _links(db_session)


async def test_a_host_that_moved_port_is_relinked(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    _known(db_session, mac=PI, friendly_name="pi")
    await db_session.commit()
    await _import(client, headers, [DESK_IP])
    # The Pi moves from ether3 (bridge port 3) to ether4 (bridge port 4), beside nothing else.
    walk = load_walk("desk_switch")
    walk["1.3.6.1.2.1.17.7.1.2.2.1.2.1.2.0.0.0.240.1"] = 4
    for oid in [o for o in walk if o.endswith(".240.2")]:
        del walk[oid]

    async def moved(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return walk

    monkeypatch.setattr(snmp_service, "walk_target", moved)
    await _import(client, headers, [DESK_IP])
    link = (await _links(db_session))[(f"snmp-{DESK}", f"snmp-{PI}")]
    assert link.label == "ether4"
    rows = await _rows(db_session)
    assert {p["key"]: p["value"] for p in rows[PI].properties}["Switch port"] == "desk-sw ether4"


async def test_approving_a_host_draws_its_cable(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    design = Design(id=str(uuid.uuid4()), name="Net")
    db_session.add(design)
    _known(db_session, mac=PI, friendly_name="pi")
    await db_session.commit()
    await _import(client, headers, [DESK_IP])

    rows = await _rows(db_session)
    res = await client.post(
        "/api/v1/scan/pending/bulk-approve",
        json={"device_ids": [rows[DESK].id, rows[PI].id], "design_id": design.id},
        headers=headers,
    )
    (edge,) = res.json()["edges"]
    assert (edge["type"], edge["label"], edge["speed"]) == ("ethernet", "ether3", "1 Gbps")
    assert (edge["source_handle"], edge["target_handle"]) == ("bottom", "top")


async def test_test_connection_reports_hosts_and_shared_ports(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    res = await client.post("/api/v1/snmp/test-connection", headers=headers,
                            json={"targets": [CORE_IP, DESK_IP], "credentials": CREDS})
    body = res.json()
    assert [(t["host"], t["endpoints"]) for t in body["targets"]] == [(CORE_IP, 1), (DESK_IP, 2)]
    assert body["shared_ports"] == [{"switch": "core-sw", "port": "port 5", "macs": 3}]
    assert (await db_session.execute(select(InventoryDevice))).scalars().all() == []


@pytest.mark.parametrize("limit", [0, 65])
async def test_the_mac_limit_is_bounded(client: AsyncClient, headers: dict, walks: list, limit: int) -> None:
    res = await _import(client, headers, [CORE_IP], modes={"edge_port_max_macs": limit})
    assert res.status_code == 422


@pytest.mark.parametrize("host", ["switch", "sw-1.home.arpa", "core.lan.", "192.168.1.2", "fe80::1"])
def test_valid_targets_are_accepted(host: str) -> None:
    from app.schemas.snmp import SnmpConnectionRequest

    assert SnmpConnectionRequest(targets=[host]).targets == [host]


def test_target_validation_does_not_backtrack() -> None:
    """Regression (CodeQL py/redos): a run of digits ending in a bad character
    took exponential time to reject while the dot between labels was optional."""
    import time

    from pydantic import ValidationError

    from app.schemas.snmp import SnmpConnectionRequest

    start = time.perf_counter()
    for bad in ("0" * 60 + "!", "a" * 200 + "_", "00." * 80 + "-"):
        with pytest.raises(ValidationError):
            SnmpConnectionRequest(targets=[bad])
    assert time.perf_counter() - start < 1


async def test_a_saved_canvas_does_not_confirm_our_router_guess(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    """Regression: saving a canvas appends ``canvas`` to each placed row's
    sources, which made the next import treat SNMP's own router guess as
    confirmed and flip the tree (core → router became router → core)."""
    await _import(client, headers, [CORE_IP, DESK_IP])
    router = (await _rows(db_session))[ROUTER]
    router.discovery_sources = [*router.discovery_sources, "canvas"]  # as a canvas save leaves it
    router.status = "approved"
    await db_session.commit()

    await _import(client, headers, [CORE_IP, DESK_IP])
    links = await _links(db_session)
    assert (f"snmp-{CORE}", f"snmp-{ROUTER}") in links
    assert (f"snmp-{ROUTER}", f"snmp-{CORE}") not in links


async def test_a_router_drawn_by_hand_roots_the_links(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    db_session.add(InventoryDevice(
        id=str(uuid.uuid4()), ip="192.168.1.1", mac=ROUTER, friendly_name="gw", suggested_type="router",
        status="approved", discovery_source="canvas", discovery_sources=["canvas"],
    ))
    await db_session.commit()
    await _import(client, headers, [CORE_IP, DESK_IP])
    assert (f"snmp-{ROUTER}", f"snmp-{CORE}") in await _links(db_session)
