"""API + persistence tests for /api/v1/opnsense/*.

What every importer route shares (auth, /config persistence, auto-sync) is in
test_importer_routes.py; this covers what is OPNsense's own.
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
from app.services.opnsense_service import OpnsenseApiError, OpnsenseCounts

_ENV_URL = "https://fw.lan"
_FETCH = "app.api.routes.opnsense.fetch_opnsense_inventory"
_CHECK = "app.api.routes.opnsense.test_opnsense_connection"


@pytest.fixture(autouse=True)
def _clear_opnsense_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in {
        "opnsense_url": "", "opnsense_api_key": "", "opnsense_api_secret": "",
        "opnsense_verify_tls": False,
        "opnsense_import_infrastructure": True, "opnsense_import_dhcp_clients": True,
        "opnsense_import_arp_clients": False,
    }.items():
        monkeypatch.setattr(settings, key, value)
    for key in ("opnsense_sync_enabled", "opnsense_sync_interval"):
        monkeypatch.setattr(settings, key, getattr(settings, key))


def _configure_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "opnsense_url", "FW.lan/")
    monkeypatch.setattr(settings, "opnsense_api_key", "env-key")
    monkeypatch.setattr(settings, "opnsense_api_secret", "env-secret")


def _firewall(**over: Any) -> dict[str, Any]:
    dev: dict[str, Any] = {
        "ieee_address": "opnsense-02:00:5e:00:00:01", "mac": "02:00:5e:00:00:01", "ip": "10.99.0.1",
        "hostname": None, "label": "OPNsense", "type": "firewall", "os": "OPNsense 26.7",
        "vendor": None, "model": None,
        "properties": [{"key": "OPNsense version", "value": "26.7", "icon": "CircuitBoard", "visible": False}],
        "source": "opnsense",
    }
    dev.update(over)
    return dev


def _client(mac: str, ip: str, hostname: str | None, **over: Any) -> dict[str, Any]:
    dev: dict[str, Any] = {
        "ieee_address": f"opnsense-{mac}", "mac": mac, "ip": ip, "hostname": hostname,
        "label": hostname or ip, "type": "generic", "os": None,
        "vendor": "Proxmox Server Solutions GmbH", "model": None,
        "properties": [{"key": "DHCP", "value": "dynamic", "icon": "Network", "visible": False}],
        "source": "opnsense-client",
    }
    dev.update(over)
    return dev


# --- config ------------------------------------------------------------------

async def test_config_reports_the_env_without_its_secret(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    res = await client.get("/api/v1/opnsense/config", headers=headers)
    body = res.json()
    assert body["url"] == _ENV_URL
    assert body["credentials_configured"] is True
    assert body["modes"] == {"infrastructure": True, "dhcp_clients": True, "arp_clients": False}
    assert "env-secret" not in res.text and "env-key" not in res.text


async def test_config_without_env(client: AsyncClient, headers: dict) -> None:
    body = (await client.get("/api/v1/opnsense/config", headers=headers)).json()
    assert body["url"] == ""
    assert body["credentials_configured"] is False


async def test_save_config_rejects_no_source(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/opnsense/config", headers=headers,
        json={"sync_enabled": False, "modes": {"infrastructure": False, "dhcp_clients": False, "arp_clients": False}},
    )
    assert res.status_code == 422


# --- credentials -------------------------------------------------------------

async def test_env_key_pair_is_used_for_the_configured_firewall(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post("/api/v1/opnsense/import-pending", json={"url": "fw.lan"}, headers=headers)
    assert res.status_code == 200, res.text
    kwargs = fetch.call_args.kwargs
    assert (kwargs["url"], kwargs["api_key"], kwargs["api_secret"]) == (_ENV_URL, "env-key", "env-secret")


async def test_env_secret_is_never_sent_to_another_host(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    with patch(_FETCH, new_callable=AsyncMock) as fetch:
        res = await client.post(
            "/api/v1/opnsense/import-pending",
            # A key alone does not unlock the env secret for another address.
            json={"url": "https://attacker.example", "api_key": "env-key"},
            headers=headers,
        )
    assert res.status_code == 400
    assert "only used for OPNSENSE_URL" in res.json()["detail"]
    fetch.assert_not_called()


async def test_no_credentials_anywhere(client: AsyncClient, headers: dict) -> None:
    res = await client.post("/api/v1/opnsense/test-connection", json={"url": _ENV_URL}, headers=headers)
    assert res.status_code == 400
    assert res.json()["detail"] == "No OPNsense API key/secret provided and none configured on the server."


async def test_a_typed_secret_needs_its_key(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/opnsense/test-connection", json={"url": _ENV_URL, "api_secret": "s"}, headers=headers,
    )
    assert res.status_code == 400


async def test_request_credentials_reach_any_firewall_with_their_modes(client: AsyncClient, headers: dict) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post(
            "/api/v1/opnsense/import-pending",
            json={
                "url": "https://10.99.0.1:8443", "api_key": "k", "api_secret": "s",
                "modes": {"infrastructure": False, "dhcp_clients": True, "arp_clients": True},
            },
            headers=headers,
        )
    assert res.status_code == 200
    kwargs = fetch.call_args.kwargs
    assert (kwargs["api_key"], kwargs["api_secret"], kwargs["verify_tls"]) == ("k", "s", False)
    assert (kwargs["infrastructure"], kwargs["dhcp_clients"], kwargs["arp_clients"]) == (False, True, True)


@pytest.mark.parametrize("path", ["/api/v1/opnsense/import-pending", "/api/v1/opnsense/test-connection"])
async def test_a_request_cannot_turn_off_tls_verification_for_the_env_secret(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    _configure_env(monkeypatch)
    monkeypatch.setattr(settings, "opnsense_verify_tls", True)
    with (
        patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch,
        patch(_CHECK, new_callable=AsyncMock, return_value=(True, "ok", None)) as check,
    ):
        res = await client.post(path, json={"url": _ENV_URL, "verify_tls": False}, headers=headers)
    assert res.status_code == 200
    called = fetch if path.endswith("import-pending") else check
    assert called.call_args.kwargs["api_secret"] == "env-secret"
    assert called.call_args.kwargs["verify_tls"] is True


async def test_an_invalid_url_is_rejected(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/opnsense/test-connection",
        json={"url": "ftp://fw.lan", "api_key": "k", "api_secret": "s"},
        headers=headers,
    )
    assert res.status_code == 422


# --- test connection ---------------------------------------------------------

async def test_test_connection_returns_the_counts(client: AsyncClient, headers: dict) -> None:
    counts = OpnsenseCounts(infrastructure=1, clients=3, dhcp_servers=("dnsmasq",))
    with patch(_CHECK, new_callable=AsyncMock, return_value=(True, "Connected to OPNsense 26.7", counts)):
        res = await client.post(
            "/api/v1/opnsense/test-connection",
            json={"url": _ENV_URL, "api_key": "k", "api_secret": "s"},
            headers=headers,
        )
    assert res.status_code == 200
    assert res.json() == {
        "connected": True,
        "message": "Connected to OPNsense 26.7",
        "counts": {"infrastructure": 1, "clients": 3, "dhcp_servers": ["dnsmasq"]},
    }


async def test_test_connection_failure_has_no_counts(client: AsyncClient, headers: dict) -> None:
    with patch(_CHECK, new_callable=AsyncMock, return_value=(False, "OPNsense rejected the API key", None)):
        res = await client.post(
            "/api/v1/opnsense/test-connection",
            json={"url": _ENV_URL, "api_key": "k", "api_secret": "s"},
            headers=headers,
        )
    assert res.json() == {"connected": False, "message": "OPNsense rejected the API key", "counts": None}


# --- import + persistence ----------------------------------------------------

async def test_import_upserts_the_inventory_and_records_a_run(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    devices = [
        _firewall(),
        _client("02:00:5e:00:00:03", "10.99.0.103", "hltest-client2"),
        _client("02:00:5e:00:00:02", "10.99.0.2", None),
    ]
    with patch(_FETCH, new_callable=AsyncMock, return_value=devices):
        res = await client.post(
            "/api/v1/opnsense/import-pending",
            json={"url": "https://10.99.0.1", "api_key": "k", "api_secret": "s"},
            headers=headers,
        )
    assert res.status_code == 200
    assert res.json() == {
        "device_count": 3, "pending_created": 3, "pending_updated": 0, "infra_count": 1, "client_count": 2,
    }
    rows = {r.ieee_address: r for r in (await db_session.execute(select(InventoryDevice))).scalars()}
    fw = rows["opnsense-02:00:5e:00:00:01"]
    assert (fw.status, fw.suggested_type, fw.discovery_source, fw.os) == ("pending", "firewall", "opnsense", "OPNsense 26.7")
    named = rows["opnsense-02:00:5e:00:00:03"]
    assert (named.hostname, named.ip, named.mac, named.discovery_source) == (
        "hltest-client2", "10.99.0.103", "02:00:5e:00:00:03", "opnsense-client"
    )
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status, run.ranges, run.devices_found) == ("opnsense", "done", ["10.99.0.1"], 3)


async def test_reimport_keeps_approval_and_refreshes_what_opnsense_owns(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    body = {"url": "https://10.99.0.1", "api_key": "k", "api_secret": "s"}
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_client("02:00:5e:00:00:03", "10.99.0.103", "*old*")]):
        await client.post("/api/v1/opnsense/import-pending", json=body, headers=headers)
    row = (await db_session.execute(select(InventoryDevice))).scalars().one()
    row.status = "approved"
    await db_session.commit()

    renamed = _client("02:00:5e:00:00:03", "10.99.0.104", "hltest-client2")
    with patch(_FETCH, new_callable=AsyncMock, return_value=[renamed]):
        res = await client.post("/api/v1/opnsense/import-pending", json=body, headers=headers)
    assert res.json()["pending_updated"] == 1
    await db_session.refresh(row)
    assert row.status == "approved"
    assert (row.hostname, row.ip) == ("hltest-client2", "10.99.0.104")


async def test_import_matches_a_scanned_device_by_mac(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    """A device the network scan found first is enriched, never duplicated."""
    db_session.add(InventoryDevice(
        ip="10.99.0.103", mac="02:00:5e:00:00:03", hostname="client2.lan",
        status="approved", discovery_source="scan", discovery_sources=["scan"],
    ))
    await db_session.commit()
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_client("02:00:5e:00:00:03", "10.99.0.103", "hltest-client2")]):
        res = await client.post(
            "/api/v1/opnsense/import-pending",
            json={"url": "https://10.99.0.1", "api_key": "k", "api_secret": "s"},
            headers=headers,
        )
    assert res.json()["pending_updated"] == 1
    (row,) = (await db_session.execute(select(InventoryDevice))).scalars().all()
    assert row.ieee_address == "opnsense-02:00:5e:00:00:03"
    assert row.status == "approved"
    # Another source knows it: it keeps its own name.
    assert row.hostname == "client2.lan"
    assert set(row.discovery_sources or []) == {"scan", "opnsense-client"}


async def test_import_error_is_a_502_with_the_message(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    with patch(_FETCH, new_callable=AsyncMock, side_effect=OpnsenseApiError("Cannot reach 10.99.0.1")):
        res = await client.post(
            "/api/v1/opnsense/import-pending",
            json={"url": "https://10.99.0.1", "api_key": "k", "api_secret": "s"},
            headers=headers,
        )
    assert res.status_code == 502
    assert res.json()["detail"] == "Cannot reach 10.99.0.1"
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.status, run.error) == ("error", "Cannot reach 10.99.0.1")


async def test_sync_now_uses_the_env_firewall_and_modes(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_env(monkeypatch)
    monkeypatch.setattr(settings, "opnsense_import_arp_clients", True)
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_firewall()]) as fetch:
        res = await client.post("/api/v1/opnsense/sync-now", headers=headers)
    assert res.status_code == 200
    assert res.json()["pending_created"] == 1
    kwargs = fetch.call_args.kwargs
    assert (kwargs["url"], kwargs["api_key"], kwargs["api_secret"]) == (_ENV_URL, "env-key", "env-secret")
    assert kwargs["arp_clients"] is True
