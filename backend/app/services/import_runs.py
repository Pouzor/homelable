"""Plumbing shared by every importer: Scan History runs, the error contract of an
inline import, the background job lifecycle and the auto-sync settings.

Each import leaves one ``scan_runs`` row. Two shapes exist:

- **Background** (Proxmox, Unraid, Zigbee, Z-Wave, and every auto-sync): the
  route or the scheduler opens a ``running`` row with :func:`open_run`, then
  :func:`run_import_job` does the work and closes it.
- **Inline** (UniFi, Omada, Tailscale manual imports answer in about a second):
  :meth:`Importer.import_inline` fetches, persists and writes the row once,
  already terminal.

``AsyncSessionLocal`` is read through ``app.db.database`` at call time, so a test
pointing that factory at its own engine reaches every job.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, NamedTuple, Protocol, TypeVar

from fastapi import BackgroundTasks, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.scheduler import reschedule_sync, set_sync_enabled
from app.db import database
from app.db.models import ScanRun

logger = logging.getLogger(__name__)

Devices = list[dict[str, Any]]


class JobOutcome(NamedTuple):
    devices_found: int
    # Non-fatal advisory shown as a warning on a run that is done (Proxmox
    # guest visibility, Unraid partial data). None on a clean run.
    notice: str | None = None


Job = Callable[[AsyncSession], Awaitable[JobOutcome]]


class _Imported(Protocol):
    @property
    def device_count(self) -> int: ...


R = TypeVar("R", bound=_Imported)
Persist = Callable[[AsyncSession, Devices], Awaitable[R]]


async def open_run(db: AsyncSession, kind: str, target: str, *, label: str | None = None) -> ScanRun:
    """A ``running`` scan run, for a job that closes it later."""
    run = ScanRun(status="running", kind=kind, ranges=[target], label=label)
    db.add(run)
    await db.commit()
    await db.refresh(run)
    return run


async def run_import_job(run_id: str, label: str, job: Job) -> None:
    """Run ``job`` in its own session and close the run: done, or error.

    A done run nudges every open inventory to reload, so what the import
    created shows without a manual refresh.
    """
    async with database.AsyncSessionLocal() as db:
        try:
            outcome = await job(db)
            run = await db.get(ScanRun, run_id)
            if run:
                run.status = "done"
                run.devices_found = outcome.devices_found
                run.finished_at = datetime.now(timezone.utc)
                run.error = outcome.notice
                await db.commit()
            from app.api.routes.status import broadcast_scan_update  # avoid circular import
            await broadcast_scan_update(run_id=run_id, devices_found=outcome.devices_found)
        except Exception as exc:
            logger.exception("%s import %s failed", label, run_id)
            await db.rollback()
            run = await db.get(ScanRun, run_id)
            if run:
                run.status = "error"
                run.error = str(exc)[:500]
                run.finished_at = datetime.now(timezone.utc)
                await db.commit()


def fetch_then_persist(fetch: Callable[[], Awaitable[Devices]], persist: Persist[R]) -> Job:
    """The background job of an inline importer."""
    async def job(db: AsyncSession) -> JobOutcome:
        result = await persist(db, await fetch())
        return JobOutcome(result.device_count)
    return job


@dataclass(frozen=True)
class Importer:
    """One importer: its Scan History ``kind`` (also its settings prefix, its
    scheduler job and its route module), its display label, and how it finds
    its connection in the server env.

    The auto-sync and ``/sync-now`` read the connection from the env only, so
    they need it set; ``missing`` names what is lacking when it is not
    (``"no UniFi host/credentials configured"``).
    """

    kind: str
    label: str
    ready: Callable[[], bool]
    missing: str

    def require_env(self) -> None:
        """For ``/sync-now``: a 400 when the env is not configured."""
        if not self.ready():
            raise HTTPException(status_code=400, detail=f"Cannot sync: {self.missing} on the server.")

    def auto_sync_ready(self) -> bool:
        """For the scheduled job: False, with a warning, when the env is not configured."""
        if self.ready():
            return True
        logger.warning("%s auto-sync enabled but %s - skipping", self.label, self.missing)
        return False

    async def queue(
        self,
        db: AsyncSession,
        background_tasks: BackgroundTasks,
        target: str,
        job: Job,
        *,
        label: str | None = None,
    ) -> ScanRun:
        """For ``/import-pending`` and ``/sync-now``: open a ``running`` run and
        run ``job`` in the background once the response is sent. The run comes
        back at once so the UI can follow it in Scan History."""
        run = await open_run(db, self.kind, target, label=label)
        background_tasks.add_task(run_import_job, run.id, self.label, job)
        return run

    async def sync_from_env(self, target: str, job: Job, *, run_label: str | None = None) -> None:
        """One background pass: open the run, then run the job."""
        async with database.AsyncSessionLocal() as db:
            run_id = (await open_run(db, self.kind, target, label=run_label)).id
        await run_import_job(run_id, self.label, job)

    async def import_inline(
        self, db: AsyncSession, *, target: str, fetch: Awaitable[Devices], persist: Persist[R]
    ) -> R:
        """Await ``fetch``, persist its devices and log the run in Scan History.

        A ``ConnectionError`` carries a message written for the user (the
        services never put a credential in one), so it is answered as a 502.
        Anything else is logged and answered with a generic 500: its text may
        hold internals the client must not see.
        """
        started_at = datetime.now(timezone.utc)
        unexpected = f"Unexpected error during {self.label} import"
        try:
            devices = await fetch
        except ConnectionError as exc:
            await self._record(db, target, started_at, status="error", error=str(exc))
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception(unexpected)
            await self._record(db, target, started_at, status="error", error=unexpected)
            raise HTTPException(status_code=500, detail=unexpected) from exc

        result = await persist(db, devices)
        await self._record(db, target, started_at, status="done", devices_found=result.device_count)
        return result

    async def _record(
        self,
        db: AsyncSession,
        target: str,
        started_at: datetime,
        *,
        status: str,
        devices_found: int = 0,
        error: str | None = None,
    ) -> None:
        db.add(ScanRun(
            status=status,
            kind=self.kind,
            ranges=[target],
            devices_found=devices_found,
            started_at=started_at,
            finished_at=datetime.now(timezone.utc),
            error=error,
        ))
        await db.commit()

    def save_sync(self, *, enabled: bool, interval: int, **fields: Any) -> None:
        """Persist the auto-sync activation, interval and ``fields`` (other
        ``settings`` attributes), and apply them to the running scheduler."""
        if enabled and not self.ready():
            raise HTTPException(
                status_code=400, detail=f"Cannot enable auto-sync: {self.missing} in the server env."
            )
        try:
            setattr(settings, f"{self.kind}_sync_enabled", enabled)
            setattr(settings, f"{self.kind}_sync_interval", interval)
            for name, value in fields.items():
                setattr(settings, name, value)
            settings.save_overrides()
            set_sync_enabled(self.kind, enabled)
            if enabled:
                reschedule_sync(self.kind, interval)
        except Exception as exc:
            logger.exception("Could not save the %s auto-sync settings", self.label)
            raise HTTPException(
                status_code=500, detail=f"Could not save the {self.label} auto-sync settings"
            ) from exc
