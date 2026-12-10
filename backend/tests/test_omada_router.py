"""API + persistence tests for /api/v1/omada/*."""

from __future__ import annotations

from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.models import ScanRun

_ENV_URL = "https://omada.lan:8043"


@pytest.fixture(autouse=True)
def _clear_omada_env():
    saved = {
        key: getattr(settings, key)
        for key in (
            "omada_url", "omada_id", "omada_client_id", "omada_client_secret", "omada_site",
            "omada_sync_enabled", "omada_sync_interval",
            "omada_import_infrastructure", "omada_import_clients",
        )
    }
    settings.omada_url = ""
    settings.omada_id = ""
    settings.omada_client_id = ""
    settings.omada_client_secret = ""
    settings.omada_site = ""
    yield
    for key, value in saved.items():
        setattr(settings, key, value)


def _configure_env() -> None:
    settings.omada_url = _ENV_URL
    settings.omada_id = "env-cid"
    settings.omada_client_id = "env-client"
    settings.omada_client_secret = "env-secret"


def _device(mac: str, **over: Any) -> dict[str, Any]:
    dev: dict[str, Any] = {
        "ieee_address": f"omada-{mac}",
        "mac": mac,
        "ip": "192.168.0.3",
        "hostname": "Living Room AP",
        "label": "Living Room AP",
        "type": "ap",
        "vendor": "TP-Link",
        "model": "EAP653",
        "properties": [{"key": "Model", "value": "EAP653", "icon": "Box", "visible": False}],
        "source": "omada",
    }
    dev.update(over)
    return dev


_FETCH = "app.api.routes.omada.fetch_omada_inventory"


# --- auth ------------------------------------------------------------------

# --- config ----------------------------------------------------------------

@pytest.mark.asyncio
async def test_config_credentials_configured_false_when_empty(client: AsyncClient, headers: dict) -> None:
    res = await client.get("/api/v1/omada/config", headers=headers)
    assert res.json()["credentials_configured"] is False


@pytest.mark.asyncio
async def test_save_config_rejects_no_source(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/omada/config",
        json={"sync_enabled": False, "modes": {"infrastructure": False, "clients": False}},
        headers=headers,
    )
    assert res.status_code == 422


# --- credentials -----------------------------------------------------------

@pytest.mark.asyncio
async def test_env_secret_is_used_for_the_configured_controller(client: AsyncClient, headers: dict) -> None:
    _configure_env()
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post(
            "/api/v1/omada/import-pending",
            json={"url": "OMADA.lan:8043/"},
            headers=headers,
        )
    assert res.status_code == 200
    kwargs = fetch.call_args.kwargs
    assert kwargs["url"] == _ENV_URL
    assert kwargs["omada_id"] == "env-cid"
    assert kwargs["client_id"] == "env-client"
    assert kwargs["client_secret"] == "env-secret"


@pytest.mark.asyncio
async def test_env_secret_is_never_sent_to_another_controller(client: AsyncClient, headers: dict) -> None:
    _configure_env()
    with patch(_FETCH, new_callable=AsyncMock) as fetch:
        res = await client.post(
            "/api/v1/omada/import-pending",
            json={"url": "https://attacker.example"},
            headers=headers,
        )
    assert res.status_code == 400
    fetch.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/api/v1/omada/import-pending", "/api/v1/omada/test-connection"])
async def test_a_request_cannot_turn_off_tls_verification_for_the_env_secret(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, path: str,
) -> None:
    _configure_env()
    monkeypatch.setattr(settings, "omada_verify_tls", True)
    with (
        patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch,
        patch(
            "app.api.routes.omada.test_omada_connection",
            new_callable=AsyncMock,
            return_value=(True, "ok", {}),
        ) as check,
    ):
        res = await client.post(path, json={"url": _ENV_URL, "verify_tls": False}, headers=headers)
    assert res.status_code == 200
    called = fetch if path.endswith("import-pending") else check
    assert called.call_args.kwargs["client_secret"] == "env-secret"
    assert called.call_args.kwargs["verify_tls"] is True


@pytest.mark.asyncio
async def test_a_request_can_turn_on_tls_verification_for_the_env_secret(
    client: AsyncClient, headers: dict,
) -> None:
    _configure_env()
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post(
            "/api/v1/omada/import-pending", json={"url": _ENV_URL, "verify_tls": True}, headers=headers,
        )
    assert res.status_code == 200
    assert fetch.call_args.kwargs["verify_tls"] is True


@pytest.mark.asyncio
async def test_a_request_with_its_own_secret_chooses_tls_verification(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_env()
    monkeypatch.setattr(settings, "omada_verify_tls", True)
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post(
            "/api/v1/omada/import-pending",
            json={"url": _ENV_URL, "client_secret": "mine", "verify_tls": False},
            headers=headers,
        )
    assert res.status_code == 200
    assert fetch.call_args.kwargs["client_secret"] == "mine"
    assert fetch.call_args.kwargs["verify_tls"] is False


@pytest.mark.asyncio
async def test_request_credentials_reach_any_controller(client: AsyncClient, headers: dict) -> None:
    with patch(_FETCH, new_callable=AsyncMock, return_value=[]) as fetch:
        res = await client.post(
            "/api/v1/omada/import-pending",
            json={
                "url": "https://euw1-omada-northbound.tplinkcloud.com",
                "omada_id": "cloud-cid",
                "client_id": "mine",
                "client_secret": "s3cret",
                "site": "Home",
                "modes": {"infrastructure": True, "clients": True},
            },
            headers=headers,
        )
    assert res.status_code == 200
    kwargs = fetch.call_args.kwargs
    assert kwargs["omada_id"] == "cloud-cid"
    assert kwargs["client_secret"] == "s3cret"
    assert kwargs["site"] == "Home"
    assert kwargs["clients"] is True


@pytest.mark.asyncio
async def test_an_invalid_url_is_rejected(client: AsyncClient, headers: dict) -> None:
    res = await client.post(
        "/api/v1/omada/test-connection",
        json={"url": "ftp://omada.lan", "client_id": "a", "client_secret": "b"},
        headers=headers,
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_test_connection_returns_the_counts(client: AsyncClient, headers: dict) -> None:
    with patch(
        "app.api.routes.omada.test_omada_connection",
        new_callable=AsyncMock,
        return_value=(True, "Connected — 3 device(s) found in 1 site(s)", {"infrastructure": 3}),
    ):
        res = await client.post(
            "/api/v1/omada/test-connection",
            json={"url": _ENV_URL, "client_id": "a", "client_secret": "b"},
            headers=headers,
        )
    assert res.status_code == 200
    assert res.json() == {
        "connected": True,
        "message": "Connected — 3 device(s) found in 1 site(s)",
        "counts": {"infrastructure": 3},
    }


# --- import + Scan History ---------------------------------------------------

@pytest.mark.asyncio
async def test_import_records_a_done_run(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    devices = [
        _device("50:c7:bf:00:00:03"),
        _device("aa:bb:cc:00:00:01", type="computer", source="omada-client"),
    ]
    with patch(_FETCH, new_callable=AsyncMock, return_value=devices):
        res = await client.post(
            "/api/v1/omada/import-pending",
            json={"url": _ENV_URL, "client_id": "a", "client_secret": "b"},
            headers=headers,
        )
    assert res.status_code == 200
    assert res.json() == {
        "device_count": 2, "pending_created": 2, "pending_updated": 0,
        "infra_count": 1, "client_count": 1,
    }
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert run.kind == "omada"
    assert run.status == "done"
    assert run.ranges == ["omada.lan:8043"]
    assert run.devices_found == 2


@pytest.mark.asyncio
async def test_sync_now_uses_the_env_controller_and_modes(client: AsyncClient, headers: dict) -> None:
    _configure_env()
    settings.omada_site = "Home"
    settings.omada_import_infrastructure = True
    settings.omada_import_clients = True
    with patch(_FETCH, new_callable=AsyncMock, return_value=[_device("50:c7:bf:00:00:03")]) as fetch:
        res = await client.post("/api/v1/omada/sync-now", headers=headers)
    assert res.status_code == 200
    assert res.json()["pending_created"] == 1
    kwargs = fetch.call_args.kwargs
    assert kwargs["url"] == _ENV_URL
    assert kwargs["site"] == "Home"
    assert kwargs["clients"] is True


# --- persistence -------------------------------------------------------------

# --- error paths ---------------------------------------------------------------

# --- auto-sync job -------------------------------------------------------------

_BROADCAST = "app.services.import_runs.broadcast_scan_update"


