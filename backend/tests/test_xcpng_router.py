"""API + persistence tests for /api/v1/xcpng/*.

What every importer route shares (auth, /config persistence, auto-sync) is in
test_importer_routes.py. This covers what is XCP-ng's own.
"""

from __future__ import annotations

from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.models import InventoryDevice, InventoryDeviceLink, Node, ScanRun

_FETCH = "app.api.routes.xcpng.fetch_xcpng_inventory"
_CHECK = "app.api.routes.xcpng.test_xcpng_connection"
_BODY = {"host": "xo.local", "username": "u", "password": "p"}


@pytest.fixture(autouse=True)
def _clear_xcpng_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in {
        "xcpng_host": "", "xcpng_username": "", "xcpng_password": "", "xcpng_verify_tls": False,
    }.items():
        monkeypatch.setattr(settings, key, value)
    for key in ("xcpng_sync_enabled", "xcpng_sync_interval"):
        monkeypatch.setattr(settings, key, getattr(settings, key))


def _configure_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "xcpng_host", "XO.lan")
    monkeypatch.setattr(settings, "xcpng_username", "env-user")
    monkeypatch.setattr(settings, "xcpng_password", "env-pass")


def _host(**over: Any) -> dict[str, Any]:
    node: dict[str, Any] = {
        "id": "xcpng-host-h1", "label": "xcp-01", "type": "xcpng", "ieee_address": "xcpng-host-h1",
        "hostname": "xcp-01", "ip": "10.0.0.5", "mac": None, "status": "online", "cpu_count": 16,
        "ram_gb": 64.0, "vendor": "XCP-ng", "model": "8.3.0", "parent_ieee": None,
    }
    node.update(over)
    return node


def _vm(uuid: str = "v1", **over: Any) -> dict[str, Any]:
    node: dict[str, Any] = {
        "id": f"xcpng-vm-{uuid}", "label": f"vm-{uuid}", "type": "vm", "ieee_address": f"xcpng-vm-{uuid}",
        "hostname": f"vm-{uuid}", "ip": None, "mac": "aa:bb:cc:00:00:01", "status": "online",
        "cpu_count": 2, "ram_gb": 4.0, "vendor": "XCP-ng", "model": "VM", "parent_ieee": "xcpng-host-h1",
    }
    node.update(over)
    return node


def _edges(*uuids: str) -> list[dict[str, Any]]:
    return [{"source": "xcpng-host-h1", "target": f"xcpng-vm-{u}"} for u in uuids]


# --- config --------------------------------------------------------------------

async def test_config_reports_the_env_without_its_credentials(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    res = await client.get("/api/v1/xcpng/config", headers=headers)
    assert res.json()["host"] == "XO.lan"
    assert res.json()["credentials_configured"] is True
    assert "env-pass" not in res.text and "env-user" not in res.text


# --- credentials ---------------------------------------------------------------

async def test_env_credentials_are_used_for_the_configured_host(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    with patch(_CHECK, new_callable=AsyncMock, return_value=(True, "ok")) as check:
        res = await client.post("/api/v1/xcpng/test-connection", json={"host": "wss://xo.LAN/"}, headers=headers)
    assert res.status_code == 200
    kwargs = check.call_args.kwargs
    assert (kwargs["username"], kwargs["password"]) == ("env-user", "env-pass")


async def test_env_credentials_are_never_sent_to_another_host(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    with patch(_CHECK, new_callable=AsyncMock) as check:
        res = await client.post(
            "/api/v1/xcpng/test-connection", json={"host": "attacker.example", "username": "u"}, headers=headers,
        )
    assert res.status_code == 400
    assert "only used for XCPNG_HOST" in res.json()["detail"]
    check.assert_not_called()


async def test_no_credentials_anywhere(client: AsyncClient, headers: dict) -> None:
    res = await client.post("/api/v1/xcpng/test-connection", json={"host": "xo.local"}, headers=headers)
    assert res.status_code == 400
    assert res.json()["detail"] == "No XCP-ng credentials provided and none configured on the server."


async def test_a_request_cannot_turn_off_tls_for_the_env_credentials(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    monkeypatch.setattr(settings, "xcpng_verify_tls", True)
    with patch(_CHECK, new_callable=AsyncMock, return_value=(True, "ok")) as check:
        await client.post("/api/v1/xcpng/test-connection", json={"host": "xo.lan", "verify_tls": False}, headers=headers)
    assert check.call_args.kwargs["verify_tls"] is True


# --- import + persistence ------------------------------------------------------

async def test_import_upserts_rows_links_and_returns_the_nodes(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host(), _vm()], _edges("v1"))):
        res = await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    assert res.status_code == 200, res.text
    assert res.json()["device_count"] == 2
    rows = {r.ieee_address: r for r in (await db_session.execute(select(InventoryDevice))).scalars()}
    assert set(rows) == {"xcpng-host-h1", "xcpng-vm-v1"}
    assert (rows["xcpng-host-h1"].status, rows["xcpng-host-h1"].discovery_source) == ("pending", "xcpng")
    links = (await db_session.execute(select(InventoryDeviceLink))).scalars().all()
    assert [(link.source_ieee, link.target_ieee, link.discovery_source) for link in links] == [
        ("xcpng-host-h1", "xcpng-vm-v1", "xcpng_virtual")
    ]


async def test_import_pending_records_a_run(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host(), _vm()], _edges("v1"))):
        res = await client.post("/api/v1/xcpng/import-pending", json=_BODY, headers=headers)
    assert res.status_code == 200
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status, run.devices_found, run.ranges) == ("xcpng", "done", 2, ["xo.local"])


async def test_reimport_keeps_a_drawn_rows_approval_and_refreshes_it(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host(), _vm()], _edges("v1"))):
        await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    row = (await db_session.execute(
        select(InventoryDevice).where(InventoryDevice.ieee_address == "xcpng-vm-v1")
    )).scalars().one()
    row.status = "approved"
    db_session.add(Node(id="n1", type="vm", label="vm-v1", device_id=row.id, pos_x=0, pos_y=0))
    await db_session.commit()

    renamed = [_host(), _vm(label="web", hostname="web", ip="10.0.0.9")]
    with patch(_FETCH, new_callable=AsyncMock, return_value=(renamed, _edges("v1"))):
        res = await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    assert res.status_code == 200
    await db_session.refresh(row)
    assert row.status == "approved"  # still drawn
    assert (row.hostname, row.ip) == ("web", "10.0.0.9")


async def test_an_approved_row_drawn_nowhere_returns_to_pending(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host()], [])):
        await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    row = (await db_session.execute(select(InventoryDevice))).scalars().one()
    row.status = "approved"
    await db_session.commit()
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host()], [])):
        await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    await db_session.refresh(row)
    assert row.status == "pending"


async def test_import_matches_a_scanned_device_by_ip_and_mac(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    db_session.add(InventoryDevice(
        ip="10.0.0.9", mac="aa:bb:cc:00:00:01", hostname="scanned", status="pending",
        discovery_source="scan", discovery_sources=["scan"],
    ))
    await db_session.commit()
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_vm(ip="10.0.0.9")], [])):
        await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    (row,) = (await db_session.execute(select(InventoryDevice))).scalars().all()
    assert row.ieee_address == "xcpng-vm-v1"
    assert set(row.discovery_sources or []) == {"scan", "xcpng"}


async def test_links_are_replaced_per_host_not_wiped(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    db_session.add(InventoryDeviceLink(
        source_ieee="xcpng-host-other", target_ieee="xcpng-vm-z", discovery_source="xcpng_virtual",
    ))
    await db_session.commit()
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host(), _vm("a"), _vm("b")], _edges("a", "b"))):
        await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host(), _vm("a")], _edges("a"))):
        await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    links = {(lk.source_ieee, lk.target_ieee) for lk in (await db_session.execute(select(InventoryDeviceLink))).scalars()}
    assert links == {("xcpng-host-other", "xcpng-vm-z"), ("xcpng-host-h1", "xcpng-vm-a")}


async def test_import_error_is_a_502(client: AsyncClient, headers: dict) -> None:
    with patch(_FETCH, new_callable=AsyncMock, side_effect=ConnectionError("XO API connection failed")):
        res = await client.post("/api/v1/xcpng/import", json=_BODY, headers=headers)
    assert res.status_code == 502


async def test_sync_now_uses_the_env_host(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    with patch(_FETCH, new_callable=AsyncMock, return_value=([_host()], [])) as fetch:
        res = await client.post("/api/v1/xcpng/sync-now", headers=headers)
    assert res.status_code == 200
    assert fetch.call_args.kwargs["host"] == "XO.lan"
