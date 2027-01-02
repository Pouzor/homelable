"""The contract every importer route module keeps, tested once for all of them.

Each importer (``app.api.routes.<kind>``) serves ``/test-connection``,
``/import-pending``, ``/sync-now`` and ``/config``, exposes ``IMPORTER`` and an
``auto_sync()`` for the scheduler, and reads its auto-sync connection from the
server env only. What differs per importer is the table below; what each one
does with its data is tested in its own suite.
"""

from __future__ import annotations

import importlib
from dataclasses import dataclass, field
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import PortainerInstance, settings
from app.core.scheduler import SYNC_IMPORTERS
from app.db.models import ScanRun


@dataclass(frozen=True)
class Case:
    kind: str
    # Settings that make the env ready. Their "blank" (`""`, `[]`) is "not configured".
    env: dict[str, Any]
    # The Scan History target of an auto-sync with ``env``.
    target: str
    # Env values a response must never carry.
    secrets: tuple[str, ...]
    # POST /config extras beyond sync_enabled/interval, and the settings they set.
    sync_extra: dict[str, Any] = field(default_factory=dict)
    saved: dict[str, Any] = field(default_factory=dict)
    run_label: str | None = None


CASES = [
    Case(
        "proxmox",
        {"proxmox_host": "pve.lan", "proxmox_token_id": "root@pam!t", "proxmox_token_secret": "pve-s3cret",
         "proxmox_endpoints": []},
        "pve.lan:8006",
        ("pve-s3cret",),
        run_label="pve.lan",
    ),
    Case(
        "unraid",
        {"unraid_host": "tower.lan", "unraid_api_key": "unraid-s3cret"},
        "tower.lan:80",
        ("unraid-s3cret",),
        {"include_offline": False},
        {"unraid_sync_include_offline": False},
    ),
    Case(
        "zigbee",
        {"zigbee_mqtt_host": "mqtt.lan", "zigbee_mqtt_password": "zb-s3cret"},
        "mqtt.lan:1883",
        ("zb-s3cret",),
        {"include_mesh_links": True},
        {"zigbee_sync_include_mesh_links": True},
    ),
    Case(
        "zwave",
        {"zwave_mqtt_host": "mqtt.lan", "zwave_mqtt_password": "zw-s3cret"},
        "mqtt.lan:1883",
        ("zw-s3cret",),
    ),
    Case(
        "unifi",
        {"unifi_url": "", "unifi_host": "unifi.lan", "unifi_username": "admin",
         "unifi_password": "unifi-s3cret", "unifi_api_key": ""},
        "unifi.lan:443",
        ("unifi-s3cret",),
        {"modes": {"infrastructure": True, "known_clients": True, "active_clients": False}},
        {"unifi_import_known_clients": True},
    ),
    Case(
        "omada",
        {"omada_url": "https://omada.lan:8043", "omada_client_id": "cid", "omada_client_secret": "omada-s3cret"},
        "omada.lan:8043",
        ("omada-s3cret",),
        {"modes": {"infrastructure": True, "clients": True}},
        {"omada_import_clients": True},
    ),
    Case(
        "tailscale",
        {"tailscale_api_key": "tskey-api-s3cret", "tailscale_oauth_client_id": "",
         "tailscale_oauth_client_secret": ""},
        "tailnet:-",
        ("tskey-api-s3cret",),
        {"include_shared": True, "tags": ["server"]},
        {"tailscale_include_shared": True, "tailscale_tag_filter": ["tag:server"]},
    ),
    Case(
        "opnsense",
        {"opnsense_url": "https://fw.lan", "opnsense_api_key": "key", "opnsense_api_secret": "opn-s3cret"},
        "fw.lan",
        ("opn-s3cret",),
        {"modes": {"infrastructure": True, "dhcp_clients": True, "arp_clients": True}},
        {"opnsense_import_arp_clients": True},
    ),
    Case(
        "snmp",
        {"snmp_hosts": ["sw1.lan"], "snmp_version": "2c", "snmp_community": "snmp-s3cret"},
        "sw1.lan",
        ("snmp-s3cret",),
        {"modes": {"endpoint_links": True, "unknown_endpoints": True, "edge_port_max_macs": 2}},
        {"snmp_import_unknown_endpoints": True, "snmp_import_edge_port_max_macs": 2},
    ),
    Case(
        "portainer",
        {"portainer_instances": [PortainerInstance(
            name="lab", url="https://portainer.lan:9443", api_key="ptr-test-secret", verify_tls=True,
        )]},
        "lab@https://portainer.lan:9443",
        ("ptr-test-secret",),
    ),
]
BY_KIND = pytest.mark.parametrize("case", CASES, ids=[c.kind for c in CASES])


def _blank(value: Any) -> Any:
    return type(value)()


def _configure(monkeypatch: pytest.MonkeyPatch, case: Case, *, ready: bool) -> None:
    for name, value in case.env.items():
        monkeypatch.setattr(settings, name, value if ready else _blank(value))


def test_every_scheduled_importer_is_covered_here():
    assert {c.kind for c in CASES} == set(SYNC_IMPORTERS)


@BY_KIND
def test_the_module_exposes_its_importer(case: Case):
    module = importlib.import_module(f"app.api.routes.{case.kind}")
    assert module.IMPORTER.kind == case.kind
    assert module.IMPORTER.label == SYNC_IMPORTERS[case.kind]
    assert callable(module.auto_sync)


@BY_KIND
@pytest.mark.parametrize(
    ("method", "path"),
    [("POST", "test-connection"), ("POST", "import-pending"), ("POST", "sync-now"),
     ("GET", "config"), ("POST", "config")],
)
async def test_every_route_requires_auth(client: AsyncClient, case: Case, method: str, path: str):
    res = await client.request(method, f"/api/v1/{case.kind}/{path}", json={})
    assert res.status_code == 401


@BY_KIND
async def test_config_never_returns_a_secret(
    client: AsyncClient, headers: dict, case: Case, monkeypatch: pytest.MonkeyPatch
):
    _configure(monkeypatch, case, ready=True)
    res = await client.get(f"/api/v1/{case.kind}/config", headers=headers)
    assert res.status_code == 200
    for secret in case.secrets:
        assert secret not in res.text


@BY_KIND
async def test_sync_now_needs_the_env(
    client: AsyncClient, headers: dict, case: Case, monkeypatch: pytest.MonkeyPatch
):
    _configure(monkeypatch, case, ready=False)
    res = await client.post(f"/api/v1/{case.kind}/sync-now", headers=headers)
    assert res.status_code == 400
    assert res.json()["detail"].startswith("Cannot sync: no ")


@BY_KIND
async def test_auto_sync_cannot_be_enabled_without_the_env(
    client: AsyncClient, headers: dict, case: Case, monkeypatch: pytest.MonkeyPatch
):
    _configure(monkeypatch, case, ready=False)
    res = await client.post(
        f"/api/v1/{case.kind}/config", headers=headers,
        json={"sync_enabled": True, "sync_interval": 600, **case.sync_extra},
    )
    assert res.status_code == 400
    assert res.json()["detail"].startswith("Cannot enable auto-sync: no ")


@BY_KIND
async def test_save_config_persists_the_sync_fields_and_schedules_them(
    client: AsyncClient, headers: dict, case: Case, monkeypatch: pytest.MonkeyPatch
):
    _configure(monkeypatch, case, ready=True)
    # Restored after the test: the save writes them on the shared settings.
    for name in (f"{case.kind}_sync_enabled", f"{case.kind}_sync_interval", *case.saved):
        monkeypatch.setattr(settings, name, getattr(settings, name))
    with patch.object(type(settings), "save_overrides") as save, \
         patch("app.services.import_runs.set_sync_enabled") as set_enabled, \
         patch("app.services.import_runs.reschedule_sync") as reschedule:
        res = await client.post(
            f"/api/v1/{case.kind}/config", headers=headers,
            json={"sync_enabled": True, "sync_interval": 600, **case.sync_extra},
        )
    assert res.status_code == 200, res.text
    assert res.json()["sync_enabled"] is True
    assert getattr(settings, f"{case.kind}_sync_interval") == 600
    for name, value in case.saved.items():
        assert getattr(settings, name) == value
    save.assert_called_once()
    set_enabled.assert_called_once_with(case.kind, True)
    reschedule.assert_called_once_with(case.kind, 600)


@BY_KIND
async def test_save_config_hides_why_it_failed(
    client: AsyncClient, headers: dict, case: Case, monkeypatch: pytest.MonkeyPatch
):
    _configure(monkeypatch, case, ready=True)
    for name in (f"{case.kind}_sync_enabled", f"{case.kind}_sync_interval", *case.saved):
        monkeypatch.setattr(settings, name, getattr(settings, name))
    with patch.object(type(settings), "save_overrides", side_effect=OSError("/data/secret/path")):
        res = await client.post(
            f"/api/v1/{case.kind}/config", headers=headers,
            json={"sync_enabled": False, "sync_interval": 600, **case.sync_extra},
        )
    assert res.status_code == 500
    assert "secret/path" not in res.text


@BY_KIND
async def test_auto_sync_skips_an_unconfigured_env(
    db_session: AsyncSession, case: Case, monkeypatch: pytest.MonkeyPatch
):
    _configure(monkeypatch, case, ready=False)
    module = importlib.import_module(f"app.api.routes.{case.kind}")
    with patch("app.services.import_runs.run_import_job", new_callable=AsyncMock) as job:
        await module.auto_sync()
    job.assert_not_called()
    assert (await db_session.execute(select(ScanRun))).scalars().first() is None


@BY_KIND
async def test_auto_sync_opens_a_run_for_its_job(
    db_session: AsyncSession, case: Case, monkeypatch: pytest.MonkeyPatch
):
    _configure(monkeypatch, case, ready=True)
    module = importlib.import_module(f"app.api.routes.{case.kind}")
    with patch("app.services.import_runs.run_import_job", new_callable=AsyncMock) as job:
        await module.auto_sync()
    run = (await db_session.execute(select(ScanRun))).scalars().one()
    assert (run.kind, run.status, run.ranges, run.label) == (
        case.kind, "running", [case.target], case.run_label
    )
    run_id, label, work = job.await_args.args
    assert (run_id, label) == (run.id, SYNC_IMPORTERS[case.kind])
    assert callable(work)



@BY_KIND
@pytest.mark.parametrize("interval", [299, 86401])
async def test_save_config_refuses_an_interval_outside_5_min_to_24_h(
    client: AsyncClient, headers: dict, case: Case, monkeypatch: pytest.MonkeyPatch, interval: int
):
    _configure(monkeypatch, case, ready=True)
    with patch.object(type(settings), "save_overrides") as save:
        res = await client.post(
            f"/api/v1/{case.kind}/config", headers=headers,
            json={"sync_enabled": False, "sync_interval": interval, **case.sync_extra},
        )
    assert res.status_code == 422
    save.assert_not_called()


@BY_KIND
@pytest.mark.parametrize("interval", [300, 86400])
async def test_save_config_accepts_both_interval_bounds(
    client: AsyncClient, headers: dict, case: Case, monkeypatch: pytest.MonkeyPatch, interval: int
):
    _configure(monkeypatch, case, ready=True)
    for name in (f"{case.kind}_sync_enabled", f"{case.kind}_sync_interval", *case.saved):
        monkeypatch.setattr(settings, name, getattr(settings, name))
    with patch.object(type(settings), "save_overrides"), \
         patch("app.services.import_runs.set_sync_enabled"), \
         patch("app.services.import_runs.reschedule_sync"):
        res = await client.post(
            f"/api/v1/{case.kind}/config", headers=headers,
            json={"sync_enabled": False, "sync_interval": interval, **case.sync_extra},
        )
    assert res.status_code == 200, res.text
    assert getattr(settings, f"{case.kind}_sync_interval") == interval


@BY_KIND
def test_every_sync_config_extends_the_shared_base(case: Case):
    from app.schemas.sync import SyncConfigBase

    module = importlib.import_module(f"app.api.routes.{case.kind}")
    bodies = [
        a for a in vars(module).values()
        if isinstance(a, type) and a.__name__.endswith("SyncConfig")
    ]
    assert bodies, f"no *SyncConfig imported by app.api.routes.{case.kind}"
    for body in bodies:
        assert issubclass(body, SyncConfigBase)
