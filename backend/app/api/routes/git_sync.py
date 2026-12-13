"""Git sync — push the documentation and every diagram to a git repository,
and restore from it.

Configured in `.env` only (`GIT_SYNC_*`); the UI reads what is configured and
triggers a sync, it never edits the connection. See `services/git_sync.py` for
what lands in the repository, `services/git_restore.py` and
`services/git_restore_apply.py` for the way back.
"""

from __future__ import annotations

import asyncio
import dataclasses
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
from app.core.scheduler import (
    SYNC_IMPORTERS,
    reschedule_service_checks,
    reschedule_status_checks,
    reschedule_sync,
    set_service_checks_enabled,
    set_sync_enabled,
    sync_interval,
)
from app.db.database import Base, get_db
from app.db.models import (
    Design,
    Document,
    DocumentRevision,
    InventoryDevice,
    InventoryDeviceLink,
)
from app.services.doc_export import ExportDoc
from app.services.git_restore import (
    CATEGORIES,
    MEDIA,
    SETTINGS_CATEGORY,
    SETTINGS_ITEM,
    Choice,
    Item,
    RestoreError,
    Snapshot,
    diff,
    fetch_tip,
    is_empty,
    link_warnings,
    missing_sections,
    parse_tree,
    resolve,
)
from app.services.git_restore_apply import apply, backup_database, merge_settings, write_media
from app.services.git_sync import (
    REDACTION_URL_PASSWORDS,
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

# One sync or restore at a time: a restore must not read a half-written state,
# nor a sync push one.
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


# ── Restore ───────────────────────────────────────────────────────────────────

Category = Literal["diagrams", "racks", "styles", "documents", "history", "inventory", "media", "settings"]
ItemStatus = Literal["git_only", "local_only", "changed", "unchanged"]


class RestoreItem(BaseModel):
    id: str
    label: str
    status: ItemStatus


class RestoreCategory(BaseModel):
    # status -> number of items
    counts: dict[str, int]
    items: list[RestoreItem]


class RestorePreview(BaseModel):
    commit: str
    # `empty`: nothing on this instance yet — restore everything. `merge`: choose.
    mode: Literal["empty", "merge"]
    categories: dict[str, RestoreCategory]
    # Categories this backup does not hold (made by an older version).
    missing: list[str]
    # What the backup holds only masked, e.g. "url-passwords".
    redactions: list[str]
    warnings: list[str]


class RestoreRequest(BaseModel):
    # The commit the preview showed: the restore refuses one that has moved since.
    commit: str
    decisions: dict[Category, Choice] = {}
    overrides: dict[Category, dict[str, Choice]] = {}
    # With "git": also remove what exists only on this instance.
    prune_local_only: bool = False


class RestoreResult(BaseModel):
    commit: str
    # The database as it was just before the restore.
    backup_path: str
    applied: dict[str, int]
    removed: dict[str, int]
    skipped: list[str]
    relinked: int


def _restore_dir() -> Path:
    # Its own working copy: the sync's is reset to the remote on every push.
    return settings.git_sync_dir().parent / "git-restore"


def _media_names() -> set[str]:
    base = settings.media_dir()
    return {entry.name for entry in base.iterdir() if entry.is_file()} if base.is_dir() else set()


def _configured() -> GitSyncConfig:
    cfg = _config()
    if cfg is None:
        raise HTTPException(400, "Git sync is not configured — set GIT_SYNC_REPO_URL in the server .env")
    try:
        sync_subdir(cfg.path)
    except GitSyncError as exc:
        raise HTTPException(400, str(exc)) from exc
    return cfg


async def _compare(
    db: AsyncSession, cfg: GitSyncConfig
) -> tuple[str, Snapshot, Snapshot, dict[str, list[Item]]]:
    """`(commit, git, local, items)` for the branch tip. Raises the HTTP error to send."""
    try:
        fetched = await asyncio.to_thread(fetch_tip, cfg, _restore_dir(), _data_dir() / "git-sync-known_hosts")
    except GitSyncError as exc:
        raise HTTPException(502, f"Could not read the repository: {scrub(str(exc), cfg)}") from exc
    except RestoreError as exc:
        raise HTTPException(422, str(exc)) from exc
    if fetched is None:
        raise HTTPException(404, f"Nothing to restore: the branch {cfg.branch!r} does not exist yet")
    commit, files = fetched
    try:
        git = parse_tree(files)
    except RestoreError as exc:
        raise HTTPException(422, str(exc)) from exc

    docs, diagrams, extras = await _collect(db)
    # Masked like the backup was, so an untouched value compares equal to its masked copy.
    extras = dataclasses.replace(extras, mask_passwords=REDACTION_URL_PASSWORDS in git.redactions)
    local = parse_tree(build_tree(docs, diagrams, {}, extras))
    items = diff(git, local, await asyncio.to_thread(_media_names))
    return commit, git, local, items


def _apply_ui_settings() -> None:
    """Reload the settings file and put the schedules in step, as saving them from the UI does."""
    settings.load_overrides()
    reschedule_status_checks(max(10, settings.status_checker_interval))
    set_service_checks_enabled(settings.service_check_enabled)
    if settings.service_check_enabled:
        reschedule_service_checks(max(30, settings.service_check_interval))
    for kind in SYNC_IMPORTERS:
        set_sync_enabled(kind, bool(getattr(settings, f"{kind}_sync_enabled")))
        reschedule_sync(kind, sync_interval(kind))


@router.get("/restore/preview", response_model=RestorePreview)
async def restore_preview(
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> RestorePreview:
    cfg = _configured()
    if _lock.locked():
        raise HTTPException(409, "A git sync or restore is already running")
    async with _lock:
        commit, git, local, items = await _compare(db, cfg)

    missing = missing_sections(git)
    warnings = list(git.warnings)
    if missing:
        warnings.append("This backup was made by an older version and does not hold: " + ", ".join(missing))
    if REDACTION_URL_PASSWORDS in git.redactions:
        warnings.append(
            "Passwords inside URLs were masked in this backup: where the local value is the same URL, "
            "its password is kept; anything new comes back without one"
        )
    warnings += link_warnings(git, local)
    categories = {
        category: RestoreCategory(
            counts={status: sum(1 for i in category_items if i.status == status) for status in ItemStatus.__args__},  # type: ignore[attr-defined]
            items=[RestoreItem(id=i.id, label=i.label, status=i.status) for i in category_items],
        )
        for category, category_items in items.items()
    }
    return RestorePreview(
        commit=commit,
        mode="empty" if is_empty(local) else "merge",
        categories=categories,
        missing=missing,
        redactions=sorted(git.redactions),
        warnings=warnings,
    )


@router.post("/restore", response_model=RestoreResult)
async def restore(
    body: RestoreRequest,
    db: AsyncSession = Depends(get_db),
    _: str = Depends(get_current_user),
) -> RestoreResult:
    cfg = _configured()
    if _lock.locked():
        raise HTTPException(409, "A git sync or restore is already running")
    async with _lock:
        commit, git, _local, items = await _compare(db, cfg)
        if commit != body.commit:
            raise HTTPException(409, "The backup changed since the preview — preview it again")
        actions = resolve(
            items,
            {str(k): v for k, v in body.decisions.items()},
            {str(k): v for k, v in body.overrides.items()},
            body.prune_local_only,
        )

        try:
            backup = await asyncio.to_thread(backup_database, Path(settings.sqlite_path), _data_dir() / "backups")
        except Exception as exc:
            logger.exception("git restore: could not back up the database")
            raise HTTPException(500, "Could not back up the database — nothing was restored") from exc

        try:
            result = await apply(db, git, actions)
        except Exception as exc:
            logger.exception("git restore failed")
            raise HTTPException(
                500, f"The restore failed and was rolled back. The database before it: {backup}"
            ) from exc

        # After the commit, so a rolled-back restore leaves no file behind.
        media = {name: git.media[name] for name, action in actions.get(MEDIA, {}).items() if action == "write"}
        if media:
            try:
                written = await asyncio.to_thread(write_media, settings.media_dir(), media)
            except OSError:
                logger.exception("git restore: could not write the media files")
                result.skipped.append("Media files: could not be written")
            else:
                if written:
                    result.applied[MEDIA] = written

        if actions.get(SETTINGS_CATEGORY, {}).get(SETTINGS_ITEM) == "write" and git.settings is not None:
            try:
                await asyncio.to_thread(merge_settings, settings.override_path(), git.settings)
                _apply_ui_settings()
                result.applied[SETTINGS_CATEGORY] = 1
            except Exception:
                logger.exception("git restore: could not apply the settings")
                result.skipped.append("Settings: could not be written")

    return RestoreResult(
        commit=commit,
        backup_path=str(backup),
        applied={c: result.applied[c] for c in CATEGORIES if c in result.applied},
        removed={c: result.removed[c] for c in CATEGORIES if c in result.removed},
        skipped=result.skipped,
        relinked=result.relinked,
    )
