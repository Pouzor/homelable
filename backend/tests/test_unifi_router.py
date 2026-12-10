"""API + persistence tests for /api/v1/unifi/*."""

from __future__ import annotations

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes.unifi import _persist_devices
from app.core.config import settings
from app.db.models import InventoryDevice, ScanRun


@pytest.fixture(autouse=True)


def _clear_unifi_env():
    host = settings.unifi_host
    url = settings.unifi_url
    user = settings.unifi_username
    pw = settings.unifi_password
    settings.unifi_host = ""
    settings.unifi_url = ""
    settings.unifi_username = ""
    settings.unifi_password = ""
    yield
    settings.unifi_host = host
    settings.unifi_url = url
    settings.unifi_username = user
    settings.unifi_password = pw


async def test_config_credentials_configured_false_when_empty(client: AsyncClient, headers: dict) -> None:
    res = await client.get("/api/v1/unifi/config", headers=headers)
    assert res.status_code == 200
    assert res.json()["credentials_configured"] is False


async def test_config_exposes_the_import_modes(client: AsyncClient, headers: dict) -> None:
    res = await client.get("/api/v1/unifi/config", headers=headers)
    assert res.status_code == 200
    modes = res.json()["modes"]
    # Infrastructure only by default: list/user is long and IP-less.
    assert modes == {
        "infrastructure": True,
        "known_clients": False,
        "active_clients": False,
    }


async def test_import_with_no_source_selected_is_rejected(
    client: AsyncClient, headers: dict
) -> None:
    res = await client.post(
        "/api/v1/unifi/import-pending",
        headers=headers,
        json={
            "host": "unifi.local",
            "username": "admin",
            "password": "pw",
            "modes": {
                "infrastructure": False,
                "known_clients": False,
                "active_clients": False,
            },
        },
    )
    assert res.status_code == 422


async def test_clients_persist_under_their_own_source(db_session: AsyncSession) -> None:
    """A client keeps discovery_source "unifi-client", infra keeps "unifi"."""
    devices = [
        {
            "ieee_address": "unifi-00:27:22:e0:00:02",
            "mac": "00:27:22:e0:00:02",
            "ip": "192.168.1.101",
            "hostname": "USW Ultra",
            "label": "USW Ultra",
            "type": "switch",
            "vendor": "Ubiquiti",
            "properties": [],
            "source": "unifi",
        },
        {
            "ieee_address": "unifi-bc:24:11:8d:26:ed",
            "mac": "bc:24:11:8d:26:ed",
            "ip": None,
            "hostname": "Paperless",
            "label": "Paperless",
            "type": "computer",
            "vendor": "Proxmox Server Solutions GmbH",
            "properties": [],
            "source": "unifi-client",
        },
    ]
    result = await _persist_devices(db_session, devices)
    assert (result.infra_count, result.client_count) == (1, 1)
    assert result.pending_created == 2

    rows = (await db_session.execute(select(InventoryDevice))).scalars().all()
    by_mac = {r.mac: r for r in rows}
    assert by_mac["00:27:22:e0:00:02"].discovery_sources == ["unifi"]
    assert by_mac["bc:24:11:8d:26:ed"].discovery_sources == ["unifi-client"]
    # Clients are approvable like any other discovery: they land pending with a
    # suggested type.
    assert by_mac["bc:24:11:8d:26:ed"].status == "pending"
    assert by_mac["bc:24:11:8d:26:ed"].suggested_type == "computer"


async def test_sync_moves_a_client_to_its_new_last_ip(db_session: AsyncSession) -> None:
    """Regression #671: on Network 10.x a client reports its lease only in
    `last_ip`, so a DHCP move came through as ip=None and the row kept its stale
    address — and the status checker kept pinging it."""
    from app.services.unifi_service import _normalize_client

    mac = "bc:24:11:00:00:71"
    first = _normalize_client({"mac": mac, "name": "plug", "last_ip": "192.168.1.40"})
    moved = _normalize_client({"mac": mac, "name": "plug", "last_ip": "192.168.1.77"})
    assert first is not None and moved is not None

    await _persist_devices(db_session, [first])
    result = await _persist_devices(db_session, [moved])
    assert result.pending_updated == 1

    row = (
        await db_session.execute(select(InventoryDevice).where(InventoryDevice.mac == mac))
    ).scalar_one()
    assert row.ip == "192.168.1.77"


_ONE_DEVICE = [
    {
        "ieee_address": "unifi-00:27:22:e0:00:09",
        "mac": "00:27:22:e0:00:09",
        "ip": "192.168.1.109",
        "hostname": "USW Lite",
        "label": "USW Lite",
        "type": "switch",
        "vendor": "Ubiquiti",
        "properties": [],
        "source": "unifi",
    }
]


async def test_sync_now_uses_port_written_in_unifi_host(
    client: AsyncClient, headers: dict, db_session: AsyncSession, monkeypatch
) -> None:
    """Regression #551: UNIFI_HOST=10.0.0.5:443 was joined with UNIFI_PORT into
    10.0.0.5:443:8443 and failed with "Invalid port"."""
    monkeypatch.setattr(settings, "unifi_url", "")
    monkeypatch.setattr(settings, "unifi_host", "10.0.0.5:443")
    monkeypatch.setattr(settings, "unifi_port", 8443)
    monkeypatch.setattr(settings, "unifi_username", "admin")
    monkeypatch.setattr(settings, "unifi_password", "pw")
    seen: dict = {}

    async def _fake_fetch(**kwargs):
        seen.update(kwargs)
        return _ONE_DEVICE

    monkeypatch.setattr("app.api.routes.unifi.fetch_unifi_inventory", _fake_fetch)

    res = await client.post("/api/v1/unifi/sync-now", headers=headers)
    assert res.status_code == 200
    assert seen["host"] == "10.0.0.5"
    assert seen["port"] == 443
    runs = (await db_session.execute(select(ScanRun))).scalars().all()
    assert runs[0].ranges == ["10.0.0.5:443"]
