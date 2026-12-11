"""Git sync — push the documentation and every diagram to a git repository.

Configured in `.env` only (`GIT_SYNC_*`); the UI reads what is configured and
triggers a sync, it never edits the connection. See `services/git_sync.py` for
what lands in the repository.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.api.routes.canvas import load_canvas
from app.api.routes.racks import load_racks
from app.core.config import settings
from app.db.database import Base, get_db
from app.db.models import (
    Design,
    Document,
    DocumentRevision,
    InventoryDevice,
    InventoryDeviceLink,
)
from app.services.doc_export import ExportDoc
from app.services.git_sync import (
    DiagramExport,
    GitSyncConfig,
    GitSyncError,
    SyncExtras,
    build_tree,
    commit_message,
    media_refs,
    public_url,
    push,
    scrub,
    sync_subdir,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# One sync at a time: two would share the working copy.
_lock = asyncio.Lock()


class GitSyncLast(BaseModel):
    status: Literal["pushed", "unchanged", "failed"]
    at: datetime
    commit: str | None = None
    files_changed: int = 0
    error: str | None = None


class GitSyncStatus(BaseModel):
    configured: bool
    repo_url: str | None = None
    branch: str | None = None
    path: str | None = None
    auth: Literal["token", "ssh", "none"] | None = None
    # GIT_SYNC_MASK_PASSWORDS: URL passwords are masked in what is pushed.
    mask_passwords: bool = False
    running: bool = False
    last: GitSyncLast | None = None


class GitSyncResponse(BaseModel):
    status: Literal["pushed", "unchanged"]
    commit: str | None
    files_changed: int
    documents: int
    diagrams: int
    synced_at: datetime


def _config() -> GitSyncConfig | None:
    if not settings.git_sync_repo_url:
        return None
    return GitSyncConfig(
        repo_url=settings.git_sync_repo_url,
        branch=settings.git_sync_branch or "main",
        path=settings.git_sync_path,
        token=settings.git_sync_token,
        username=settings.git_sync_username,
        ssh_key=settings.git_sync_ssh_key,
        author_name=settings.git_sync_author_name or "Homelable",
        author_email=settings.git_sync_author_email or "homelable@localhost",
    )


def _data_dir() -> Path:
    return Path(settings.sqlite_path).parent


def _state_path() -> Path:
    # Beside the working copy, not inside it: the working copy is wiped whenever
    # it has to be rebuilt.
    return _data_dir() / "git-sync-state.json"


def _read_last() -> GitSyncLast | None:
    try:
        return GitSyncLast.model_validate_json(_state_path().read_text())
    except (OSError, ValueError):
        return None


def _write_last(last: GitSyncLast) -> None:
    try:
        _state_path().parent.mkdir(parents=True, exist_ok=True)
        _state_path().write_text(last.model_dump_json())
    except OSError:
        logger.warning("git sync: could not record the last sync", exc_info=True)


def _plain(model: BaseModel) -> dict[str, Any]:
    data: dict[str, Any] = json.loads(model.model_dump_json())
    return data


def _read_media(names: set[str]) -> dict[str, bytes]:
    """The bytes of each upload in `names` still on disk.

    Names are only matched against the directory listing, never joined into a
    path — the same rule the media route serves by.
    """
    base = settings.media_dir()
    if not names or not base.is_dir():
        return {}
    return {entry.name: entry.read_bytes() for entry in base.iterdir() if entry.name in names and entry.is_file()}


# Document columns the export already carries elsewhere: the body is the `.md`
# file, the id is the key. Every other column is pushed.
_DOC_BODY_KEYS = frozenset({"id", "body"})
# Design columns already in `design.json`, plus the one that moves on every touch.
_DESIGN_JSON_KEYS = frozenset({"name", "design_type", "icon", "updated_at"})


def _json_value(value: Any) -> Any:
    if isinstance(value, datetime | date):
        return value.isoformat()
    return value


def _row(obj: Base, exclude: frozenset[str] = frozenset()) -> dict[str, Any]:
    """Every column of `obj` as plain JSON-able data, minus `exclude`."""
    return {
        col.key: _json_value(getattr(obj, col.key))
        for col in obj.__table__.columns
        if col.key not in exclude
    }


async def _collect_extras(db: AsyncSession, documents: list[Document], designs: list[Design]) -> SyncExtras:
    history: dict[str, list[dict[str, Any]]] = {}
    for rev in (await db.execute(select(DocumentRevision))).scalars().all():
        history.setdefault(rev.document_id, []).append(_row(rev, frozenset({"document_id"})))
    inventory = [_row(d) for d in (await db.execute(select(InventoryDevice))).scalars().all()]
    links = [_row(link) for link in (await db.execute(select(InventoryDeviceLink))).scalars().all()]
    return SyncExtras(
        documents={doc.id: _row(doc, _DOC_BODY_KEYS) for doc in documents},
        designs={design.id: _row(design, _DESIGN_JSON_KEYS | {"id"}) for design in designs},
        history=history,
        inventory=inventory,
        links=links,
        settings=await asyncio.to_thread(_read_ui_settings),
        mask_passwords=settings.git_sync_mask_passwords,
    )


def _read_ui_settings() -> dict[str, Any] | None:
    """The settings file the UI writes, `{}` when nothing was ever saved, None if unreadable.

    Only that file: the `.env` values are never read here.
    """
    try:
        data = json.loads(settings.override_path().read_text())
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        logger.warning("git sync: could not read the saved settings", exc_info=True)
        return None
    return data if isinstance(data, dict) else None


async def _collect(db: AsyncSession) -> tuple[list[ExportDoc], list[DiagramExport], SyncExtras]:
    documents = list((await db.execute(select(Document))).scalars().all())
    designs = list((await db.execute(select(Design))).scalars().all())
    # Read before the canvas loaders run, so no row is read after they touch the session.
    extras = await _collect_extras(db, documents, designs)
    designs_meta = [(d.id, d.name, d.design_type, d.icon) for d in designs]
    docs = [
        ExportDoc(
            id=doc.id,
            kind=doc.kind,
            title=doc.title,
            slug=doc.slug,
            parent_id=doc.parent_id,
            body=doc.body or "",
            device_id=doc.device_id,
            node_id=doc.node_id,
            design_id=doc.design_id,
        )
        for doc in documents
    ]
    diagrams: list[DiagramExport] = []
    for design_id, name, design_type, icon in designs_meta:
        # The same loaders the canvas uses, so a pushed diagram is exactly what
        # the API serves — and what an import will be able to save back.
        if design_type == "rack":
            state = _plain(await load_racks(design_id=design_id, db=db, _=""))
        else:
            state = _plain(await load_canvas(design_id=design_id, db=db, _=""))
        diagrams.append(
            DiagramExport(
                id=design_id,
                name=name,
                design_type=design_type,
                icon=icon,
                state=state,
            )
        )
    return docs, diagrams, extras


@router.get("", response_model=GitSyncStatus)
async def get_status(_: str = Depends(get_current_user)) -> GitSyncStatus:
    cfg = _config()
    if cfg is None:
        return GitSyncStatus(configured=False)
    return GitSyncStatus(
        configured=True,
        repo_url=public_url(cfg.repo_url),
        branch=cfg.branch,
        path=cfg.path,
        auth=cfg.auth,  # type: ignore[arg-type]
        mask_passwords=settings.git_sync_mask_passwords,
        running=_lock.locked(),
        last=_read_last(),
    )


@router.post("", response_model=GitSyncResponse)
async def sync(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> GitSyncResponse:
    cfg = _config()
    if cfg is None:
        raise HTTPException(400, "Git sync is not configured — set GIT_SYNC_REPO_URL in the server .env")
    try:
        sync_subdir(cfg.path)
    except GitSyncError as exc:
        raise HTTPException(400, str(exc)) from exc
    if _lock.locked():
        raise HTTPException(409, "A git sync is already running")

    async with _lock:
        docs, diagrams, extras = await _collect(db)
        media = await asyncio.to_thread(_read_media, media_refs(docs, diagrams, extras))
        files = build_tree(docs, diagrams, media, extras)
        now = datetime.now(timezone.utc)
        try:
            # git is blocking I/O, network included — never on the event loop.
            result = await asyncio.to_thread(
                push,
                cfg,
                settings.git_sync_dir(),
                files,
                commit_message(len(docs), len(diagrams)),
                _data_dir() / "git-sync-known_hosts",
            )
        except GitSyncError as exc:
            message = scrub(str(exc), cfg)
            _write_last(GitSyncLast(status="failed", at=now, error=message))
            raise HTTPException(502, f"Git sync failed: {message}") from exc

    _write_last(
        GitSyncLast(
            status=result.status,  # type: ignore[arg-type]
            at=now,
            commit=result.commit,
            files_changed=result.files_changed,
        )
    )
    return GitSyncResponse(
        status=result.status,  # type: ignore[arg-type]
        commit=result.commit,
        files_changed=result.files_changed,
        documents=len(docs),
        diagrams=len(diagrams),
        synced_at=now,
    )
