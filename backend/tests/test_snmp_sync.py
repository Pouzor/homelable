"""SNMP auto-sync and Re-sync now (Tier 3a): SNMP_HOSTS with the env credential
and the modes saved from Settings. The shared importer contract (auth, 400s,
interval bounds, secrets) is in test_importer_routes.py."""

from __future__ import annotations

from typing import Any
from unittest.mock import patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes import snmp as snmp_route
from app.core.config import Settings, settings
from app.db.models import InventoryDevice, InventoryDeviceLink, ScanRun
from app.services import snmp_service
from app.services.snmp_service import SOURCE_FDB_LINK, SOURCE_LINK, SnmpAuth, SnmpError
from tests.snmp_walks import load_walk

CORE_IP, DESK_IP, DEAD_IP = "192.168.1.2", "192.168.1.3", "10.9.9.9"
WALKS = {CORE_IP: "core_switch", DESK_IP: "desk_switch"}
PI = "02:00:00:00:f0:01"


@pytest.fixture(autouse=True)
def _snmp_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """A configured v2c env with the default modes, whatever the developer's .env says."""
    for name, value in {
        "snmp_hosts": [CORE_IP, DESK_IP], "snmp_port": 161, "snmp_version": "2c",
        "snmp_community": "envsecret", "snmp_v3_user": "", "snmp_v3_auth_key": "", "snmp_v3_priv_key": "",
        "snmp_sync_enabled": False, "snmp_sync_interval": 3600,
        "snmp_import_endpoint_links": True, "snmp_import_unknown_endpoints": False,
        "snmp_import_edge_port_max_macs": 1,
    }.items():
        monkeypatch.setattr(settings, name, value)


@pytest.fixture
def walks(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, SnmpAuth]]:
    calls: list[tuple[str, SnmpAuth]] = []

    async def fake(host: str, port: int, auth: SnmpAuth, *, timeout: float, retries: int) -> dict[str, Any]:
        calls.append((host, auth))
        if host not in WALKS:
            raise SnmpError("No SNMP response received before timeout")
        return load_walk(WALKS[host])

    monkeypatch.setattr(snmp_service, "walk_target", fake)
    return calls


async def _links(db: AsyncSession) -> list[InventoryDeviceLink]:
    return list((await db.execute(select(InventoryDeviceLink))).scalars().all())


def _known_pi(db: AsyncSession) -> None:
    db.add(InventoryDevice(status="pending", mac=PI, discovery_source="arp", discovery_sources=["arp"]))


# ── auto-sync ────────────────────────────────────────────────────────────────


async def test_auto_sync_imports_the_env_hosts_with_the_env_credential(
    db_session: AsyncSession, walks: list
) -> None:
    await snmp_route.auto_sync()

    assert sorted(host for host, _ in walks) == [CORE_IP, DESK_IP]
    assert {auth.community for _, auth in walks} == {"envsecret"}
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status, run.ranges, run.error) == ("snmp", "done", [f"{CORE_IP}, {DESK_IP}"], None)
    assert run.devices_found > 0
    assert any(link.discovery_source == SOURCE_LINK for link in await _links(db_session))


async def test_auto_sync_notes_a_target_that_did_not_answer(
    db_session: AsyncSession, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "snmp_hosts", [CORE_IP, DEAD_IP])
    await snmp_route.auto_sync()

    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert run.status == "done"
    assert run.error == f"No answer from {DEAD_IP}"


async def test_auto_sync_with_every_target_down_is_an_error_run(
    db_session: AsyncSession, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "snmp_hosts", [DEAD_IP])
    await snmp_route.auto_sync()

    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert run.status == "error"


async def test_auto_sync_follows_the_saved_modes(
    db_session: AsyncSession, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    _known_pi(db_session)
    await db_session.commit()

    monkeypatch.setattr(settings, "snmp_import_endpoint_links", False)
    await snmp_route.auto_sync()
    assert not [link for link in await _links(db_session) if link.discovery_source == SOURCE_FDB_LINK]

    monkeypatch.setattr(settings, "snmp_import_endpoint_links", True)
    await snmp_route.auto_sync()
    assert [link for link in await _links(db_session) if link.discovery_source == SOURCE_FDB_LINK]


async def test_auto_sync_never_touches_a_canvas(db_session: AsyncSession, walks: list) -> None:
    from app.db.models import Edge, Node

    await snmp_route.auto_sync()
    assert (await db_session.execute(select(Node))).scalars().first() is None
    assert (await db_session.execute(select(Edge))).scalars().first() is None


# ── Re-sync now ──────────────────────────────────────────────────────────────


async def test_sync_now_imports_the_env_hosts(
    client: AsyncClient, headers: dict, db_session: AsyncSession, walks: list
) -> None:
    res = await client.post("/api/v1/snmp/sync-now", headers=headers)

    assert res.status_code == 200, res.text
    body = res.json()
    assert [(t["host"], t["ok"]) for t in body["targets"]] == [(CORE_IP, True), (DESK_IP, True)]
    assert body["link_count"] > 0
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status) == ("snmp", "done")


async def test_sync_now_trims_and_deduplicates_the_env_hosts(
    client: AsyncClient, headers: dict, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "snmp_hosts", [f" {CORE_IP} ", CORE_IP, ""])
    res = await client.post("/api/v1/snmp/sync-now", headers=headers)
    assert res.status_code == 200, res.text
    assert [host for host, _ in walks] == [CORE_IP]


async def test_sync_now_uses_the_saved_shared_port_limit(
    client: AsyncClient, headers: dict, walks: list, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Core port 5 carries 3 MACs: shared at the default limit, an edge port at 3.
    shared = (await client.post("/api/v1/snmp/sync-now", headers=headers)).json()["shared_ports"]
    assert any(p["macs"] == 3 for p in shared)

    monkeypatch.setattr(settings, "snmp_import_edge_port_max_macs", 3)
    shared = (await client.post("/api/v1/snmp/sync-now", headers=headers)).json()["shared_ports"]
    assert not any(p["macs"] == 3 for p in shared)


# ── config ───────────────────────────────────────────────────────────────────


async def test_config_carries_the_sync_settings_and_modes(client: AsyncClient, headers: dict) -> None:
    body = (await client.get("/api/v1/snmp/config", headers=headers)).json()
    assert (body["sync_enabled"], body["sync_interval"]) == (False, 3600)
    assert body["modes"] == {"endpoint_links": True, "unknown_endpoints": False, "edge_port_max_macs": 1}
    assert "envsecret" not in str(body)


async def test_config_clamps_a_shared_port_limit_edited_by_hand(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "snmp_import_edge_port_max_macs", 0)
    body = (await client.get("/api/v1/snmp/config", headers=headers)).json()
    assert body["modes"]["edge_port_max_macs"] == 1


async def test_save_config_persists_the_modes(client: AsyncClient, headers: dict) -> None:
    modes = {"endpoint_links": False, "unknown_endpoints": True, "edge_port_max_macs": 4}
    with patch.object(type(settings), "save_overrides"), \
         patch("app.services.import_runs.set_sync_enabled"), \
         patch("app.services.import_runs.reschedule_sync"):
        res = await client.post(
            "/api/v1/snmp/config", headers=headers,
            json={"sync_enabled": True, "sync_interval": 900, "modes": modes},
        )
    assert res.status_code == 200, res.text
    assert res.json()["modes"] == modes
    assert (settings.snmp_import_endpoint_links, settings.snmp_import_unknown_endpoints,
            settings.snmp_import_edge_port_max_macs) == (False, True, 4)


@pytest.mark.parametrize("limit", [0, 65])
async def test_save_config_refuses_a_shared_port_limit_out_of_range(
    client: AsyncClient, headers: dict, limit: int
) -> None:
    with patch.object(type(settings), "save_overrides") as save:
        res = await client.post(
            "/api/v1/snmp/config", headers=headers,
            json={"sync_enabled": False, "sync_interval": 900, "modes": {"edge_port_max_macs": limit}},
        )
    assert res.status_code == 422
    save.assert_not_called()


def test_the_modes_survive_a_restart(tmp_path) -> None:
    s = Settings(secret_key="x", sqlite_path=str(tmp_path / "homelab.db"))
    s.snmp_import_endpoint_links = False
    s.snmp_import_unknown_endpoints = True
    s.snmp_import_edge_port_max_macs = 5
    s.snmp_sync_enabled = True
    s.save_overrides()

    fresh = Settings(secret_key="x", sqlite_path=str(tmp_path / "homelab.db"))
    fresh.load_overrides()
    assert (fresh.snmp_import_endpoint_links, fresh.snmp_import_unknown_endpoints,
            fresh.snmp_import_edge_port_max_macs, fresh.snmp_sync_enabled) == (False, True, 5, True)
