"""API + persistence tests for /api/v1/pfsense/*.

What every importer route shares (auth, /config persistence, auto-sync) is in
test_importer_routes.py. This covers what is pfSense's own.
"""

from __future__ import annotations

from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.models import InventoryDevice, ScanRun
from app.services.pfsense_service import PfsenseApiError, PfsenseCounts

_ENV_URL = "https://fw.lan"
_FETCH = "app.api.routes.pfsense.fetch_pfsense_inventory"
_CHECK = "app.api.routes.pfsense.test_pfsense_connection"
_BODY = {"url": "https://10.0.0.1", "api_key": "k"}


@pytest.fixture(autouse=True)
def _clear_pfsense_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in {
        "pfsense_url": "", "pfsense_api_key": "", "pfsense_verify_tls": False,
        "pfsense_import_infrastructure": True, "pfsense_import_dhcp_clients": True,
        "pfsense_import_arp_clients": False,
    }.items():
        monkeypatch.setattr(settings, key, value)
    for key in ("pfsense_sync_enabled", "pfsense_sync_interval"):
        monkeypatch.setattr(settings, key, getattr(settings, key))


def _configure_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "pfsense_url", "FW.lan/")
    monkeypatch.setattr(settings, "pfsense_api_key", "env-key")


def _firewall(**over: Any) -> dict[str, Any]:
    dev: dict[str, Any] = {
        "ieee_address": "pfsense-02:00:5e:00:01:01", "mac": "02:00:5e:00:01:01", "ip": "10.0.0.1",
        "hostname": None, "label": "pfSense", "type": "firewall", "os": "pfSense 2.7.2-RELEASE",
        "vendor": None, "model": None,
        "properties": [{"key": "pfSense version", "value": "2.7.2-RELEASE", "icon": "CircuitBoard", "visible": False}],
        "source": "pfsense",
    }
    dev.update(over)
    return dev


def _client(mac: str, ip: str, hostname: str | None, **over: Any) -> dict[str, Any]:
    dev: dict[str, Any] = {
        "ieee_address": f"pfsense-{mac}", "mac": mac, "ip": ip, "hostname": hostname,
        "label": hostname or ip, "type": "generic", "os": None,
        "vendor": None, "model": None,
        "properties": [{"key": "DHCP", "value": "dynamic", "icon": "Network", "visible": False}],
        "source": "pfsense-client",
    }
    dev.update(over)
    return dev


# --- config ------------------------------------------------------------------

async def test_config_reports_the_env_without_its_key(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    res = await client.get("/api/v1/pfsense/config", headers=headers)
    body = res.json()
    assert body["url"] == _ENV_URL
    assert body["credentials_configured"] is True
    assert body["modes"] == {"infrastructure": True, "dhcp_clients": True, "arp_clients": False}
    assert "env-key" not in res.text


async def test_config_without_env(client: AsyncClient, headers: dict) -> None:
    body = (await client.get("/api/v1/pfsense/config", headers=headers)).json()
    assert body["url"] == ""
    assert body["credentials_configured"] is False


async def test_save_config_rejects_no_source(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/pfsense/config", headers=headers,
        json={"sync_enabled": False, "modes": {"infrastructure": False, "dhcp_clients": False, "arp_clients": False}},
    )
    assert res.status_code == 422


# --- credentials -------------------------------------------------------------

async def test_env_key_is_used_for_the_configured_firewall(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post("/api/v1/pfsense/import-pending", json={"url": "fw.lan"}, headers=headers)
    assert res.status_code == 200, res.text
    kwargs = fetch.call_args.kwargs
    assert (kwargs["url"], kwargs["api_key"]) == (_ENV_URL, "env-key")


async def test_env_key_is_never_sent_to_another_host(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    with patch(_FETCH, new_callable=AsyncMock) as fetch:
        res = await client.post(
            "/api/v1/pfsense/import-pending", json={"url": "https://attacker.example"}, headers=headers,
        )
    assert res.status_code == 400
    assert "only used for PFSENSE_URL" in res.json()["detail"]
    fetch.assert_not_called()


async def test_no_credentials_anywhere(client: AsyncClient, headers: dict) -> None:
    res = await client.post("/api/v1/pfsense/test-connection", json={"url": _ENV_URL}, headers=headers)
    assert res.status_code == 400
    assert res.json()["detail"] == "No pfSense API key provided and none configured on the server."


async def test_request_key_reaches_any_firewall_with_its_modes(client: AsyncClient, headers: dict) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post(
            "/api/v1/pfsense/import-pending",
            json={
                "url": "https://10.0.0.1:8443", "api_key": "k",
                "modes": {"infrastructure": False, "dhcp_clients": True, "arp_clients": True},
            },
            headers=headers,
        )
    assert res.status_code == 200
    kwargs = fetch.call_args.kwargs
    assert (kwargs["api_key"], kwargs["verify_tls"]) == ("k", False)
    assert (kwargs["infrastructure"], kwargs["dhcp_clients"], kwargs["arp_clients"]) == (False, True, True)


@pytest.mark.parametrize("path", ["/api/v1/pfsense/import-pending", "/api/v1/pfsense/test-connection"])
async def test_a_request_cannot_turn_off_tls_verification_for_the_env_key(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    _configure_env(monkeypatch)
    monkeypatch.setattr(settings, "pfsense_verify_tls", True)
    with (
        patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch,
        patch(_CHECK, new_callable=AsyncMock, return_value=(True, "ok", None)) as check,
    ):
        res = await client.post(path, json={"url": _ENV_URL, "verify_tls": False}, headers=headers)
    assert res.status_code == 200
    called = fetch if path.endswith("import-pending") else check
    assert called.call_args.kwargs["api_key"] == "env-key"
    assert called.call_args.kwargs["verify_tls"] is True


async def test_an_invalid_url_is_rejected(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/pfsense/test-connection", json={"url": "ftp://fw.lan", "api_key": "k"}, headers=headers,
    )
    assert res.status_code == 422


# --- test connection ---------------------------------------------------------

async def test_test_connection_returns_the_counts(client: AsyncClient, headers: dict) -> None:
    with patch(
        _CHECK, new_callable=AsyncMock,
        return_value=(True, "Connected to pfSense 2.7.2", PfsenseCounts(infrastructure=1, clients=3)),
    ):
        res = await client.post("/api/v1/pfsense/test-connection", json=_BODY, headers=headers)
    assert res.status_code == 200
    assert res.json() == {
        "connected": True,
        "message": "Connected to pfSense 2.7.2",
        "counts": {"infrastructure": 1, "clients": 3},
    }


async def test_test_connection_failure_has_no_counts(client: AsyncClient, headers: dict) -> None:
    with patch(_CHECK, new_callable=AsyncMock, return_value=(False, "pfSense rejected the API key", None)):
        res = await client.post("/api/v1/pfsense/test-connection", json=_BODY, headers=headers)
    assert res.json() == {"connected": False, "message": "pfSense rejected the API key", "counts": None}


# --- import + persistence ----------------------------------------------------

async def test_import_upserts_the_inventory_and_records_a_run(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    devices = [
        _firewall(),
        _client("02:00:5e:00:00:0a", "10.0.0.10", "nas"),
        _client("02:00:5e:00:00:0b", "10.0.0.11", None),
    ]
    with patch(_FETCH, new_callable=AsyncMock, return_value=devices):
        res = await client.post("/api/v1/pfsense/import-pending", json=_BODY, headers=headers)
    assert res.status_code == 200
    assert res.json() == {
        "device_count": 3, "pending_created": 3, "pending_updated": 0, "infra_count": 1, "client_count": 2,
    }
    rows = {r.ieee_address: r for r in (await db_session.execute(select(InventoryDevice))).scalars()}
    fw = rows["pfsense-02:00:5e:00:01:01"]
    assert (fw.status, fw.suggested_type, fw.discovery_source, fw.os) == (
        "pending", "firewall", "pfsense", "pfSense 2.7.2-RELEASE"
    )
    nas = rows["pfsense-02:00:5e:00:00:0a"]
    assert (nas.hostname, nas.ip, nas.mac, nas.discovery_source) == (
        "nas", "10.0.0.10", "02:00:5e:00:00:0a", "pfsense-client"
    )
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status, run.ranges, run.devices_found) == ("pfsense", "done", ["10.0.0.1"], 3)


async def test_reimport_keeps_approval_and_refreshes_what_pfsense_owns(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_client("02:00:5e:00:00:0a", "10.0.0.10", "old")]):
        await client.post("/api/v1/pfsense/import-pending", json=_BODY, headers=headers)
    row = (await db_session.execute(select(InventoryDevice))).scalars().one()
    row.status = "approved"
    await db_session.commit()

    renamed = _client("02:00:5e:00:00:0a", "10.0.0.20", "nas")
    with patch(_FETCH, new_callable=AsyncMock, return_value=[renamed]):
        res = await client.post("/api/v1/pfsense/import-pending", json=_BODY, headers=headers)
    assert res.json()["pending_updated"] == 1
    await db_session.refresh(row)
    assert row.status == "approved"
    assert (row.hostname, row.ip) == ("nas", "10.0.0.20")


async def test_import_matches_a_scanned_device_by_mac(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    """A device the network scan found first is enriched, never duplicated."""
    db_session.add(InventoryDevice(
        ip="10.0.0.10", mac="02:00:5e:00:00:0a", hostname="nas.lan",
        status="approved", discovery_source="scan", discovery_sources=["scan"],
    ))
    await db_session.commit()
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_client("02:00:5e:00:00:0a", "10.0.0.10", "nas")]):
        res = await client.post("/api/v1/pfsense/import-pending", json=_BODY, headers=headers)
    assert res.json()["pending_updated"] == 1
    (row,) = (await db_session.execute(select(InventoryDevice))).scalars().all()
    assert row.ieee_address == "pfsense-02:00:5e:00:00:0a"
    assert row.status == "approved"
    # Another source knows it: it keeps its own name.
    assert row.hostname == "nas.lan"
    assert set(row.discovery_sources or []) == {"scan", "pfsense-client"}


async def test_import_does_not_touch_an_opnsense_device_with_the_same_ip(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    """Two firewalls on one IP range: the MAC decides, not the address."""
    db_session.add(InventoryDevice(
        ieee_address="opnsense-02:00:5e:00:00:ff", ip="10.0.0.10", mac="02:00:5e:00:00:ff",
        status="approved", discovery_source="opnsense-client", discovery_sources=["opnsense-client"],
    ))
    await db_session.commit()
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_client("02:00:5e:00:00:0a", "10.0.0.10", "nas")]):
        res = await client.post("/api/v1/pfsense/import-pending", json=_BODY, headers=headers)
    assert (res.json()["pending_created"], res.json()["pending_updated"]) == (1, 0)
    assert len((await db_session.execute(select(InventoryDevice))).scalars().all()) == 2


async def test_import_error_is_a_502_with_the_message(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    with patch(_FETCH, new_callable=AsyncMock, side_effect=PfsenseApiError("Cannot reach 10.0.0.1")):
        res = await client.post("/api/v1/pfsense/import-pending", json=_BODY, headers=headers)
    assert res.status_code == 502
    assert res.json()["detail"] == "Cannot reach 10.0.0.1"
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.status, run.error) == ("error", "Cannot reach 10.0.0.1")


async def test_sync_now_uses_the_env_firewall_and_modes(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    monkeypatch.setattr(settings, "pfsense_import_arp_clients", True)
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_firewall()]) as fetch:
        res = await client.post("/api/v1/pfsense/sync-now", headers=headers)
    assert res.status_code == 200
    assert res.json()["pending_created"] == 1
    kwargs = fetch.call_args.kwargs
    assert (kwargs["url"], kwargs["api_key"]) == (_ENV_URL, "env-key")
    assert kwargs["arp_clients"] is True


@pytest.mark.parametrize("path", ["/api/v1/pfsense/import-pending", "/api/v1/pfsense/test-connection"])
async def test_a_typed_key_for_the_env_firewall_cannot_turn_off_tls_either(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    _configure_env(monkeypatch)
    monkeypatch.setattr(settings, "pfsense_verify_tls", True)
    with (
        patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch,
        patch(_CHECK, new_callable=AsyncMock, return_value=(True, "ok", None)) as check,
    ):
        res = await client.post(
            path, json={"url": _ENV_URL, "api_key": "typed-key", "verify_tls": False}, headers=headers,
        )
    assert res.status_code == 200
    called = fetch if path.endswith("import-pending") else check
    assert called.call_args.kwargs["api_key"] == "typed-key"
    assert called.call_args.kwargs["verify_tls"] is True


async def test_a_typed_key_for_another_firewall_keeps_its_own_tls_choice(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    monkeypatch.setattr(settings, "pfsense_verify_tls", True)
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        await client.post(
            "/api/v1/pfsense/import-pending",
            json={"url": "https://10.0.0.1", "api_key": "k", "verify_tls": False},
            headers=headers,
        )
    assert fetch.call_args.kwargs["verify_tls"] is False


@pytest.mark.parametrize("url", ["https://admin:s3cret@fw.lan", "https://key@10.0.0.1"])  # trufflehog:ignore
async def test_a_url_with_credentials_is_refused(client: AsyncClient, headers: dict, url: str) -> None:
    # The 422 repeats the input to the caller who sent it. Nothing is stored or called.
    with patch(_CHECK, new_callable=AsyncMock) as check:
        res = await client.post("/api/v1/pfsense/test-connection", json={"url": url, "api_key": "k"}, headers=headers)
    assert res.status_code == 422
    check.assert_not_called()


async def test_an_env_url_with_credentials_is_not_used_or_shown(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "pfsense_url", "https://admin:s3cret@fw.lan")  # trufflehog:ignore
    monkeypatch.setattr(settings, "pfsense_api_key", "env-key")
    res = await client.get("/api/v1/pfsense/config", headers=headers)
    assert res.json()["url"] == ""
    assert "s3cret" not in res.text
