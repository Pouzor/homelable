"""The run plumbing every importer shares (``app.services.import_runs``)."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import InventoryDevice, ScanRun
from app.services.import_runs import (
    Importer,
    JobOutcome,
    fetch_then_persist,
    open_run,
    run_import_job,
)

IMPORTER = Importer(kind="unifi", label="UniFi", ready=lambda: True, missing="no UniFi host configured")
UNREADY = Importer(kind="unifi", label="UniFi", ready=lambda: False, missing="no UniFi host configured")


async def _fetch(devices: list[dict] | Exception):
    if isinstance(devices, Exception):
        raise devices
    return devices


async def _persist(db: AsyncSession, devices: list[dict]) -> SimpleNamespace:
    for d in devices:
        db.add(InventoryDevice(ieee_address=d["ieee_address"], status="pending"))
    await db.commit()
    return SimpleNamespace(device_count=len(devices))


async def _runs(db: AsyncSession) -> list[ScanRun]:
    return list((await db.execute(select(ScanRun))).scalars().all())


# --- inline import ------------------------------------------------------------


async def test_an_inline_import_persists_and_records_a_done_run(db_session: AsyncSession):
    result = await IMPORTER.import_inline(
        db_session, target="unifi.lan:443", fetch=_fetch([{"ieee_address": "unifi-a"}]), persist=_persist
    )
    assert result.device_count == 1
    [run] = await _runs(db_session)
    assert (run.kind, run.status, run.ranges, run.devices_found) == ("unifi", "done", ["unifi.lan:443"], 1)
    assert run.finished_at is not None


async def test_a_connection_error_is_a_502_with_its_message(db_session: AsyncSession):
    with pytest.raises(HTTPException) as err:
        await IMPORTER.import_inline(
            db_session, target="t", fetch=_fetch(ConnectionError("Controller refused the login")), persist=_persist
        )
    assert (err.value.status_code, err.value.detail) == (502, "Controller refused the login")
    [run] = await _runs(db_session)
    assert (run.status, run.error) == ("error", "Controller refused the login")


async def test_an_unexpected_error_is_a_500_that_leaks_nothing(db_session: AsyncSession):
    with pytest.raises(HTTPException) as err:
        await IMPORTER.import_inline(
            db_session, target="t", fetch=_fetch(RuntimeError("token=leaked")), persist=_persist
        )
    assert err.value.status_code == 500
    assert "leaked" not in str(err.value.detail)
    [run] = await _runs(db_session)
    assert run.status == "error"
    assert "leaked" not in (run.error or "")


# --- background job -------------------------------------------------------------


async def test_a_job_closes_its_run_done_with_its_notice_and_broadcasts(db_session: AsyncSession):
    run = await open_run(db_session, "proxmox", "pve.lan:8006", label="pve")
    assert (run.status, run.label) == ("running", "pve")

    async def job(db: AsyncSession) -> JobOutcome:
        return JobOutcome(3, "2 guests hidden")

    with patch("app.services.import_runs.broadcast_scan_update", new_callable=AsyncMock) as broadcast:
        await run_import_job(run.id, "Proxmox", job)
    await db_session.refresh(run)
    assert (run.status, run.devices_found, run.error) == ("done", 3, "2 guests hidden")
    broadcast.assert_awaited_once_with(run_id=run.id, devices_found=3)


async def test_a_failed_job_rolls_back_and_marks_its_run(db_session: AsyncSession):
    run = await open_run(db_session, "unraid", "tower:80")

    async def job(db: AsyncSession) -> JobOutcome:
        db.add(InventoryDevice(ieee_address="half-written", status="pending"))
        await db.flush()
        raise RuntimeError("API answered garbage")

    with patch("app.services.import_runs.broadcast_scan_update", new_callable=AsyncMock) as broadcast:
        await run_import_job(run.id, "Unraid", job)
    await db_session.refresh(run)
    assert (run.status, run.error) == ("error", "API answered garbage")
    assert (await db_session.execute(select(InventoryDevice))).scalars().first() is None
    broadcast.assert_not_called()


async def test_an_env_sync_opens_a_run_then_runs_the_fetch_and_persist(db_session: AsyncSession):
    job = fetch_then_persist(lambda: _fetch([{"ieee_address": "unifi-a"}, {"ieee_address": "unifi-b"}]), _persist)
    with patch("app.services.import_runs.broadcast_scan_update", new_callable=AsyncMock):
        await IMPORTER.sync_from_env("unifi.lan:443", job, run_label="Home")
    [run] = await _runs(db_session)
    assert (run.kind, run.status, run.devices_found, run.label) == ("unifi", "done", 2, "Home")


# --- env and auto-sync settings ---------------------------------------------------


def test_sync_now_needs_the_env():
    IMPORTER.require_env()
    with pytest.raises(HTTPException) as err:
        UNREADY.require_env()
    assert (err.value.status_code, err.value.detail) == (400, "Cannot sync: no UniFi host configured on the server.")


def test_an_auto_sync_without_env_is_skipped_with_a_warning(caplog):
    assert IMPORTER.auto_sync_ready() is True
    assert UNREADY.auto_sync_ready() is False
    assert "UniFi auto-sync enabled but no UniFi host configured" in caplog.text


def test_save_sync_refuses_to_enable_without_the_env_and_changes_nothing():
    with patch("app.services.import_runs.settings") as s, \
         patch("app.services.import_runs.set_sync_enabled") as set_enabled, \
         pytest.raises(HTTPException) as err:
        UNREADY.save_sync(enabled=True, interval=600)
    assert err.value.detail == "Cannot enable auto-sync: no UniFi host configured in the server env."
    s.save_overrides.assert_not_called()
    set_enabled.assert_not_called()


def test_save_sync_disabling_needs_no_env_and_does_not_reschedule():
    with patch("app.services.import_runs.settings") as s, \
         patch("app.services.import_runs.set_sync_enabled") as set_enabled, \
         patch("app.services.import_runs.reschedule_sync") as reschedule:
        UNREADY.save_sync(enabled=False, interval=900, unifi_import_known_clients=True)
    assert (s.unifi_sync_enabled, s.unifi_sync_interval, s.unifi_import_known_clients) == (False, 900, True)
    s.save_overrides.assert_called_once_with()
    set_enabled.assert_called_once_with("unifi", False)
    reschedule.assert_not_called()



async def test_queue_opens_a_running_run_and_runs_the_job_after_the_response(db_session: AsyncSession):
    from fastapi import BackgroundTasks

    tasks = BackgroundTasks()
    job = fetch_then_persist(lambda: _fetch([{"ieee_address": "aa"}]), _persist)
    with patch("app.services.import_runs.broadcast_scan_update", new_callable=AsyncMock):
        run = await IMPORTER.queue(db_session, tasks, "unifi.lan:443", job, label="lab")
        (stored,) = await _runs(db_session)
        assert stored.id == run.id
        assert (stored.kind, stored.status, stored.ranges, stored.label) == (
            "unifi", "running", ["unifi.lan:443"], "lab"
        )
        # Queued, not run: nothing is imported until the response is sent.
        assert (await db_session.execute(select(InventoryDevice))).scalars().first() is None
        await tasks()

    await db_session.refresh(stored)
    assert (stored.status, stored.devices_found) == ("done", 1)
    assert (await db_session.execute(select(InventoryDevice))).scalars().one().ieee_address == "aa"


async def test_queue_hands_the_job_to_run_import_job_under_its_label(db_session: AsyncSession):
    from fastapi import BackgroundTasks

    tasks = BackgroundTasks()
    job = AsyncMock()
    with patch("app.services.import_runs.run_import_job", new_callable=AsyncMock) as run_job:
        run = await IMPORTER.queue(db_session, tasks, "unifi.lan:443", job)
        await tasks()
    run_job.assert_awaited_once_with(run.id, "UniFi", job)
    assert run.label is None
