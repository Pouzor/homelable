"""API + persistence tests for /api/v1/tailscale/*."""

from __future__ import annotations

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes.tailscale import _persist_devices
from app.core.config import settings
from app.db.models import InventoryDevice, ScanRun

_SECRETS = ("tailscale_api_key", "tailscale_oauth_client_id", "tailscale_oauth_client_secret")


@pytest.fixture(autouse=True)


def _clear_tailscale_env():
    saved = {name: getattr(settings, name) for name in (*_SECRETS, "tailscale_tailnet", "tailscale_tag_filter")}
    for name in _SECRETS:
        setattr(settings, name, "")
    settings.tailscale_tailnet = "-"
    settings.tailscale_tag_filter = []
    yield
    for name, value in saved.items():
        setattr(settings, name, value)


def _device(
    node: str = "nA1",
    ip: str | None = "100.64.0.5",
    hostname: str = "vps-clone",
    *,
    online: bool = True,
    props: list[dict] | None = None,
) -> dict:
    return {
        "ieee_address": f"tailscale-{node}",
        "ip": ip,
        "mac": None,
        "hostname": hostname,
        "label": hostname,
        "type": "server",
        "os": "ubuntu 24.04",
        "vendor": None,
        "model": None,
        "properties": props if props is not None else [
            {"key": "Tailscale IP", "value": ip, "icon": "Network", "visible": False},
        ],
        "online": online,
    }


async def _rows(db: AsyncSession) -> list[InventoryDevice]:
    return list((await db.execute(select(InventoryDevice))).scalars().all())


async def test_half_an_oauth_client_in_env_is_not_configured(client: AsyncClient, headers: dict) -> None:
    settings.tailscale_oauth_client_id = "kCLIENTID"
    res = await client.get("/api/v1/tailscale/config", headers=headers)
    assert res.json()["credentials_configured"] is False


async def test_half_an_oauth_client_in_a_request_is_rejected(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/tailscale/test-connection", json={"oauth_client_id": "kONLY"}, headers=headers
    )
    assert res.status_code == 400


async def test_a_request_credential_wins_over_the_env(client: AsyncClient, headers: dict, monkeypatch) -> None:
    settings.tailscale_api_key = "tskey-api-env"
    seen: dict = {}

    async def _fake_test(**kwargs):
        seen.update(kwargs)
        return True, "Connected — 0 device(s) to import", 0

    monkeypatch.setattr("app.api.routes.tailscale.test_tailscale_connection", _fake_test)
    res = await client.post(
        "/api/v1/tailscale/test-connection",
        json={"oauth_client_id": "kREQ", "oauth_client_secret": "sREQ", "tailnet": "example.com"},
        headers=headers,
    )
    assert res.status_code == 200
    assert seen["api_key"] is None
    assert seen["client_id"] == "kREQ"
    assert seen["tailnet"] == "example.com"


async def test_the_env_credential_is_the_fallback(client: AsyncClient, headers: dict, monkeypatch) -> None:
    settings.tailscale_oauth_client_id = "kENV"
    settings.tailscale_oauth_client_secret = "sENV"
    seen: dict = {}

    async def _fake_test(**kwargs):
        seen.update(kwargs)
        return True, "ok", 0

    monkeypatch.setattr("app.api.routes.tailscale.test_tailscale_connection", _fake_test)
    res = await client.post("/api/v1/tailscale/test-connection", json={}, headers=headers)
    assert res.status_code == 200
    assert (seen["client_id"], seen["client_secret"], seen["tailnet"]) == ("kENV", "sENV", "-")


async def test_import_pending_creates_rows_and_records_a_run(
    client: AsyncClient, headers: dict, db_session: AsyncSession, monkeypatch
) -> None:
    async def _fake_fetch(**_kwargs):
        return [_device("nA1"), _device("nB2", "100.64.0.6", "pixel", online=False)]

    monkeypatch.setattr("app.api.routes.tailscale.fetch_tailscale_inventory", _fake_fetch)
    res = await client.post("/api/v1/tailscale/import-pending", json={"api_key": "tskey-api-x"}, headers=headers)
    assert res.status_code == 200
    assert res.json() == {"device_count": 2, "pending_created": 2, "pending_updated": 0, "online_count": 1}

    rows = await _rows(db_session)
    assert {r.ieee_address for r in rows} == {"tailscale-nA1", "tailscale-nB2"}
    assert all(r.status == "pending" for r in rows)
    assert all(r.discovery_sources == ["tailscale"] for r in rows)

    runs = (await db_session.execute(select(ScanRun))).scalars().all()
    assert len(runs) == 1
    assert (runs[0].kind, runs[0].status, runs[0].devices_found) == ("tailscale", "done", 2)
    assert runs[0].ranges == ["tailnet:-"]
    assert runs[0].finished_at is not None


async def test_sync_now_uses_the_env_and_saved_filters(
    client: AsyncClient, headers: dict, db_session: AsyncSession, monkeypatch
) -> None:
    settings.tailscale_api_key = "tskey-api-env"
    monkeypatch.setattr(settings, "tailscale_include_shared", True)
    settings.tailscale_tag_filter = ["tag:server"]
    seen: dict = {}

    async def _fake_fetch(**kwargs):
        seen.update(kwargs)
        return [_device()]

    monkeypatch.setattr("app.api.routes.tailscale.fetch_tailscale_inventory", _fake_fetch)
    res = await client.post("/api/v1/tailscale/sync-now", headers=headers)
    assert res.status_code == 200
    assert seen["api_key"] == "tskey-api-env"
    assert seen["include_shared"] is True
    assert seen["tags"] == ["tag:server"]
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status) == ("tailscale", "done")


async def test_a_merged_row_keeps_its_identity_and_lan_address_first(db_session: AsyncSession) -> None:
    row = InventoryDevice(
        ieee_address="pve-pve1-101",
        ip="192.168.1.170, 100.64.0.5",
        hostname="vps-clone-guest",
        suggested_type="vm",
        status="approved",
        discovery_source="proxmox",
        discovery_sources=["proxmox"],
    )
    db_session.add(row)
    await db_session.commit()

    await _persist_devices(db_session, [_device()])
    await db_session.refresh(row)
    assert row.ieee_address == "pve-pve1-101"
    # LAN first: the status checker probes the first address.
    assert row.ip == "192.168.1.170, 100.64.0.5"
    assert row.discovery_sources == ["proxmox", "tailscale"]
    # Another source owns the description.
    assert (row.hostname, row.suggested_type) == ("vps-clone-guest", "vm")
    assert any(p["key"] == "Tailscale IP" for p in row.properties)


async def test_a_renumbered_device_drops_its_old_tailnet_address(db_session: AsyncSession) -> None:
    await _persist_devices(db_session, [_device(ip="100.64.0.5")])
    row = (await _rows(db_session))[0]
    row.ip = "192.168.1.170, 100.64.0.5"  # as after a hand merge with a LAN scan
    await db_session.commit()

    await _persist_devices(db_session, [_device(ip="100.64.0.77")])
    await db_session.refresh(row)
    assert row.ip == "192.168.1.170, 100.64.0.77"


async def test_a_device_without_a_tailnet_ipv4_is_still_imported(db_session: AsyncSession) -> None:
    await _persist_devices(db_session, [_device(ip=None, props=[])])
    row = (await _rows(db_session))[0]
    assert row.ieee_address == "tailscale-nA1"
    assert row.ip is None
