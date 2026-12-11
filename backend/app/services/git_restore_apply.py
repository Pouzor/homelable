"""Restore from the git sync repository — the write side.

`apply` writes the chosen items of a parsed backup in one transaction. Rows
are written directly, by id: going through `canvas/save` or `racks/save` would
run the inventory write-backs, and the inventory is restored on its own.

Foreign keys are off at runtime (see `services/doc_links.py`), so every cascade
and every `SET NULL` is done here by hand; a final sweep clears whatever
reference the chosen mix of local and git rows left dangling.
"""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pydantic import ValidationError
from sqlalchemy import DateTime, delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.database import Base
from app.db.models import (
    CanvasState,
    Design,
    Document,
    DocumentRevision,
    Edge,
    InventoryDevice,
    InventoryDeviceLink,
    Node,
    Rack,
    RackCable,
    RackDevice,
)
from app.schemas.canvas import EdgeSave, NodeSave
from app.schemas.racks import RackSaveRequest
from app.services.doc_links import unlink_documents
from app.services.doc_search import index_document, unindex_document
from app.services.doc_tree import REVISION_LIMIT, parse_frontmatter, tags_from
from app.services.git_restore import (
    DIAGRAMS,
    DOCUMENTS,
    HISTORY,
    INVENTORY,
    LINKS_ITEM,
    RACKS,
    STYLE_VIEWPORT_KEYS,
    STYLES,
    Action,
    DesignSnap,
    DocSnap,
    Snapshot,
    canvas_style,
    derived_slug,
    device_label,
)
from app.services.git_sync import _MEDIA_NAME, CONTENT_INVENTORY, REDACTION_URL_PASSWORDS, mask_credentials
from app.services.inventory_sync import (
    CANVAS_SOURCE,
    DEVICE_SCALARS,
    VIEW_LISTS,
    is_furniture,
    next_view,
    node_columns,
    view_from_facts,
)

_MEDIA_FILE_NAME = re.compile(_MEDIA_NAME)


@dataclass
class ApplyResult:
    # category -> items written from git
    applied: dict[str, int] = field(default_factory=dict)
    # category -> local items removed
    removed: dict[str, int] = field(default_factory=dict)
    # Items left out, and why.
    skipped: list[str] = field(default_factory=list)
    # References cleared because what they named is gone.
    relinked: int = 0

    def count(self, bucket: dict[str, int], category: str) -> None:
        bucket[category] = bucket.get(category, 0) + 1


# ── Outside the database ──────────────────────────────────────────────────────


def backup_database(sqlite_path: Path, backups_dir: Path) -> Path:
    """A consistent copy of the database, taken before a restore writes anything. Blocking.

    SQLite's online backup, not a file copy: a copy taken mid-write (or without
    the WAL beside it) could be torn.
    """
    if not sqlite_path.is_file():
        raise FileNotFoundError(f"database not found at {sqlite_path}")
    backups_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
    target = backups_dir / f"homelab-{stamp}.db"
    source = sqlite3.connect(f"file:{sqlite_path}?mode=ro", uri=True)
    try:
        copy = sqlite3.connect(target)
        try:
            source.backup(copy)
        finally:
            copy.close()
    finally:
        source.close()
    return target


def write_media(media_dir: Path, files: Mapping[str, bytes]) -> int:
    """Add the uploads missing from disk; an existing file is never overwritten. Blocking."""
    media_dir.mkdir(parents=True, exist_ok=True)
    written = 0
    for name, content in files.items():
        # Names come from the backup: only the shape the media route serves is written.
        if not _MEDIA_FILE_NAME.fullmatch(name):
            continue
        try:
            with open(media_dir / name, "xb") as handle:
                handle.write(content)
        except FileExistsError:
            continue
        written += 1
    return written


def merge_settings(path: Path, restored: Mapping[str, Any]) -> None:
    """The backup's saved settings over the local file; keys only the local file has stay. Blocking."""
    try:
        current = json.loads(path.read_text())
    except (OSError, ValueError):
        current = {}
    merged = {**(current if isinstance(current, dict) else {}), **restored}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(merged))


# ── Row helpers ───────────────────────────────────────────────────────────────


def _parse_dt(value: str) -> datetime | None:
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


def _columns(model: type[Base], row: Mapping[str, Any]) -> dict[str, Any]:
    """The keys of `row` that are columns of `model`, dates parsed back."""
    out: dict[str, Any] = {}
    for col in model.__table__.columns:
        if col.key not in row:
            continue
        value = row[col.key]
        if isinstance(col.type, DateTime) and isinstance(value, str):
            value = _parse_dt(value)
        out[col.key] = value
    return out


def _keep_unmasked(incoming: Any, current: Any, masked: bool) -> Any:
    """The local value when the backup's is only its masked copy (`user:***@`)."""
    if masked and current is not None and incoming != current and mask_credentials(current) == incoming:
        return current
    return incoming


def _in_order(reference: Any, values: dict[str, Any]) -> dict[str, Any]:
    """`values` with the keys of `reference` first, in its order: a restored file
    then reads back byte for byte, and the next sync pushes nothing."""
    order = [k for k in reference if k in values] if isinstance(reference, dict) else []
    return {**{k: values[k] for k in order}, **{k: v for k, v in values.items() if k not in order}}


class _Writer:
    def __init__(self, db: AsyncSession, git: Snapshot, result: ApplyResult) -> None:
        self.db = db
        self.git = git
        self.result = result
        self.masked = REDACTION_URL_PASSWORDS in git.redactions

    async def upsert(self, model: type[Base], values: dict[str, Any], key: str = "id") -> Any:
        obj = await self.db.get(model, values[key])
        if obj is None:
            obj = model(**values)
            self.db.add(obj)
        else:
            for name, value in values.items():
                setattr(obj, name, _keep_unmasked(value, getattr(obj, name), self.masked))
        return obj

    async def _exists(self, query: Any) -> bool:
        return (await self.db.execute(query.limit(1))).first() is not None

    # ── Inventory ──

    async def inventory(self, actions: Mapping[str, Action]) -> None:
        for row_id, action in actions.items():
            if row_id == LINKS_ITEM or action != "delete":
                continue
            await self.delete_device(row_id)
            self.result.count(self.result.removed, INVENTORY)
        await self.db.flush()
        for row_id, action in actions.items():
            if row_id == LINKS_ITEM or action != "write":
                continue
            row = self.git.inventory[row_id]
            ieee = row.get("ieee_address")
            if ieee and await self._exists(
                select(InventoryDevice.id).where(InventoryDevice.ieee_address == ieee, InventoryDevice.id != row_id)
            ):
                self.result.skipped.append(
                    f"Inventory device “{device_label(row)}”: another local device has its IEEE address"
                )
                continue
            await self.upsert(InventoryDevice, _columns(InventoryDevice, row))
            self.result.count(self.result.applied, INVENTORY)
        if LINKS_ITEM in actions:
            # One item: the backup's list replaces the local one, or (pruned) empties it.
            await self.db.execute(delete(InventoryDeviceLink))
            if actions[LINKS_ITEM] == "write":
                for link in self.git.links:
                    self.db.add(InventoryDeviceLink(**_columns(InventoryDeviceLink, link)))
                self.result.count(self.result.applied, INVENTORY)
            else:
                self.result.count(self.result.removed, INVENTORY)
        await self.db.flush()

    async def delete_device(self, device_id: str) -> None:
        await self.db.execute(update(Node).where(Node.device_id == device_id).values(device_id=None))
        await self.db.execute(update(RackDevice).where(RackDevice.device_id == device_id).values(device_id=None))
        await unlink_documents(self.db, device_ids=[device_id])
        await self.db.execute(delete(InventoryDevice).where(InventoryDevice.id == device_id))

    async def _rebuild_device(self, node: Mapping[str, Any]) -> None:
        """A minimal inventory row from a hydrated node: a backup made before the inventory was."""
        device_id = node.get("device_id")
        if not isinstance(device_id, str) or not device_id or is_furniture(node.get("type")):
            return
        if await self.db.get(InventoryDevice, device_id) is not None:
            return
        ieee = node.get("ieee_address")
        if ieee and await self._exists(select(InventoryDevice.id).where(InventoryDevice.ieee_address == ieee)):
            ieee = None
        self.db.add(
            InventoryDevice(
                id=device_id,
                **{key: node.get(key) for key in DEVICE_SCALARS},
                services=list(node.get("services") or []),
                properties=list(node.get("properties") or []),
                show_hardware=bool(node.get("show_hardware")),
                ieee_address=ieee,
                label=node.get("label"),
                type=node.get("type"),
                status="approved",
                discovery_source=CANVAS_SOURCE,
                discovery_sources=[CANVAS_SOURCE],
            )
        )
        await self.db.flush()

    # ── Designs ──

    async def designs(self, category: str, actions: Mapping[str, Action]) -> None:
        for design_id, action in actions.items():
            if action == "delete":
                await self.delete_design(design_id)
                self.result.count(self.result.removed, category)
        for design_id, action in actions.items():
            if action != "write":
                continue
            design = self.git.designs[design_id]
            try:
                if design.is_rack:
                    await self._write_rack(design)
                else:
                    await self._write_canvas(design)
            except ValidationError as exc:
                self.result.skipped.append(
                    f"Diagram “{design.name}”: invalid in the backup ({exc.error_count()} errors)"
                )
                continue
            self.result.count(self.result.applied, category)
        await self.db.flush()

    async def delete_design(self, design_id: str) -> None:
        """The unwind `routes/designs.delete_design` does, without its last-design guard."""
        for model in (RackCable, RackDevice, Rack, Edge):
            await self.db.execute(delete(model).where(model.design_id == design_id))
        node_ids = list((await self.db.execute(select(Node.id).where(Node.design_id == design_id))).scalars())
        await unlink_documents(self.db, node_ids=node_ids, design_ids=[design_id])
        await self.db.execute(delete(Node).where(Node.design_id == design_id))
        await self.db.execute(delete(CanvasState).where(CanvasState.design_id == design_id))
        await self.db.execute(delete(Design).where(Design.id == design_id))

    async def _write_design(self, design: DesignSnap) -> None:
        values: dict[str, Any] = {
            "id": design.id,
            "name": design.name,
            "design_type": design.design_type,
            "icon": design.icon,
        }
        if design.meta is not None:
            values.update(_columns(Design, {k: v for k, v in design.meta.items() if k != "id"}))
        await self.upsert(Design, values)
        await self.db.flush()

    async def _canvas_state(self, design_id: str, viewport: dict[str, Any]) -> CanvasState:
        state = await self.db.get(CanvasState, design_id)
        if state is None:
            state = CanvasState(design_id=design_id, viewport=viewport)
            self.db.add(state)
        else:
            state.viewport = viewport
            state.saved_at = datetime.now(timezone.utc)
        return state

    async def _write_canvas(self, design: DesignSnap) -> None:
        raw_nodes = [n for n in design.state.get("nodes") or [] if isinstance(n, dict)]
        raw_edges = [e for e in design.state.get("edges") or [] if isinstance(e, dict)]
        # Validate all of it before touching anything: a bad canvas is skipped whole.
        nodes = [(NodeSave.model_validate(raw), raw) for raw in raw_nodes]
        edges = [(EdgeSave.model_validate(raw), raw) for raw in raw_edges]
        await self._write_design(design)

        keep_nodes = {n.id for n, _ in nodes}
        keep_edges = {e.id for e, _ in edges}
        gone = [
            node_id
            for node_id in (await self.db.execute(select(Node.id).where(Node.design_id == design.id))).scalars()
            if node_id not in keep_nodes
        ]
        if gone:
            await unlink_documents(self.db, node_ids=gone)
            await self.db.execute(delete(Node).where(Node.id.in_(gone)))
        await self.db.execute(delete(Edge).where(Edge.design_id == design.id, Edge.id.not_in(keep_edges)))

        rebuild = not self.git.has(CONTENT_INVENTORY)
        for node, raw in nodes:
            if rebuild:
                await self._rebuild_device(raw)
            values = node_columns(node.model_dump())
            values["design_id"] = design.id
            values.update(_columns(Node, {k: raw[k] for k in ("created_at", "updated_at") if k in raw}))
            device = await self.db.get(InventoryDevice, node.device_id) if node.device_id else None
            # Not in the backup: rebuilt from the lists the node was drawn with.
            # Part of the same write — set after it, it would bump `updated_at`.
            view = view_from_facts({k: raw[k] for k in VIEW_LISTS if isinstance(raw.get(k), list)})
            values["display_view"] = next_view(None, view, device, strict=True)
            await self.upsert(Node, values)
        await self.db.flush()
        for edge, raw in edges:
            values = edge.model_dump()
            values["design_id"] = design.id
            values.update(_columns(Edge, {k: raw[k] for k in ("created_at",) if k in raw}))
            await self.upsert(Edge, values)

        current = await self.db.get(CanvasState, design.id)
        local_viewport = (current.viewport or {}) if current is not None else {}
        # The look is the `styles` category's: the content keeps the local one.
        viewport = {k: v for k, v in (design.state.get("viewport") or {}).items() if k not in STYLE_VIEWPORT_KEYS}
        viewport.update({k: local_viewport[k] for k in STYLE_VIEWPORT_KEYS if k in local_viewport})
        await self._canvas_state(design.id, _in_order(design.state.get("viewport"), viewport))

    async def _write_rack(self, design: DesignSnap) -> None:
        state = design.state
        request = RackSaveRequest.model_validate(
            {
                "design_id": design.id,
                "racks": state.get("racks") or [],
                "devices": state.get("devices") or [],
                "cables": state.get("cables") or [],
                "viewport": state.get("viewport") or {},
            }
        )
        await self._write_design(design)
        rack_ids = {r.id for r in request.racks}
        device_ids = {d.id for d in request.devices}
        cable_ids = {c.id for c in request.cables}
        await self.db.execute(delete(RackCable).where(RackCable.design_id == design.id, RackCable.id.not_in(cable_ids)))
        await self.db.execute(
            delete(RackDevice).where(RackDevice.design_id == design.id, RackDevice.id.not_in(device_ids))
        )
        await self.db.execute(delete(Rack).where(Rack.design_id == design.id, Rack.id.not_in(rack_ids)))
        for rack in request.racks:
            await self.upsert(Rack, {**rack.model_dump(), "design_id": design.id})
        await self.db.flush()
        for mount in request.devices:
            await self.upsert(RackDevice, {**mount.model_dump(), "design_id": design.id})
        await self.db.flush()
        for cable in request.cables:
            await self.upsert(RackCable, {**cable.model_dump(), "design_id": design.id})
        await self._canvas_state(design.id, dict(request.viewport))

    async def styles(self, actions: Mapping[str, Action]) -> None:
        for design_id, action in actions.items():
            state = await self.db.get(CanvasState, design_id)
            if action == "delete":
                # A look kept only locally: back to the default theme and style.
                if state is not None:
                    state.viewport = {k: v for k, v in (state.viewport or {}).items() if k not in STYLE_VIEWPORT_KEYS}
                    state.custom_style = None
                    self.result.count(self.result.removed, STYLES)
                continue
            design = self.git.designs[design_id]
            if await self.db.get(Design, design_id) is None:
                self.result.skipped.append(f"Style of “{design.name}”: the diagram is not on this instance")
                continue
            look = canvas_style(design.state)
            viewport = {k: v for k, v in (state.viewport if state else {}).items() if k not in STYLE_VIEWPORT_KEYS}
            viewport.update({k: look[k] for k in STYLE_VIEWPORT_KEYS if look.get(k) is not None})
            state = await self._canvas_state(design_id, _in_order(design.state.get("viewport"), viewport))
            state.custom_style = look["custom_style"]
            self.result.count(self.result.applied, STYLES)
        await self.db.flush()

    # ── Documents ──

    async def documents(self, actions: Mapping[str, Action]) -> None:
        for doc_id, action in actions.items():
            if action == "delete":
                await self.delete_document(doc_id)
                self.result.count(self.result.removed, DOCUMENTS)
        await self.db.flush()
        for doc_id, action in actions.items():
            if action != "write":
                continue
            doc = self.git.documents[doc_id]
            clash = await self._document_clash(doc)
            if clash:
                self.result.skipped.append(f"Document “{doc.title}”: {clash}")
                continue
            await self._write_document(doc)
            self.result.count(self.result.applied, DOCUMENTS)
        await self.db.flush()

    async def _document_clash(self, doc: DocSnap) -> str | None:
        """Why the document cannot be written next to the local ones (unique indexes), or None."""
        links = dict(doc.links)
        if doc.meta is not None:
            links = {k: doc.meta[k] for k in ("device_id", "node_id", "design_id") if doc.meta.get(k)}
        for key, ref in links.items():
            column = getattr(Document, key)
            if await self._exists(select(Document.id).where(column == ref, Document.id != doc.id)):
                return f"another local document already describes this {key[:-3]}"
        if doc.meta and doc.meta.get("is_homepage") and await self._exists(
            select(Document.id).where(Document.is_homepage.is_(True), Document.id != doc.id)
        ):
            return "another local document is the homepage"
        return None

    async def _write_document(self, doc: DocSnap) -> None:
        existing = await self.db.get(Document, doc.id)
        values: dict[str, Any] = {"id": doc.id, "kind": doc.kind, "body": doc.body, **doc.links}
        if doc.meta is not None:
            values.update(_columns(Document, {k: v for k, v in doc.meta.items() if k not in ("id", "body")}))
        else:
            # A backup from before the metadata: the cache is rebuilt from the body.
            frontmatter = parse_frontmatter(doc.body)
            values.update(frontmatter=frontmatter, tags=tags_from(frontmatter))
            if existing is None:
                values.update(title=doc.title, slug=derived_slug(doc.path))
        if existing is not None and existing.body != doc.body:
            # What the restore replaces stays one click away in the history.
            self.db.add(
                DocumentRevision(document_id=doc.id, title=existing.title, body=existing.body, reason="restore")
            )
        written = await self.upsert(Document, values)
        await self.db.flush()
        await index_document(self.db, written)
        await self._trim_history(doc.id)

    async def delete_document(self, doc_id: str) -> None:
        await self.db.execute(delete(DocumentRevision).where(DocumentRevision.document_id == doc_id))
        # Children that survive move to the top level rather than vanish with it.
        await self.db.execute(update(Document).where(Document.parent_id == doc_id).values(parent_id=None))
        await unindex_document(self.db, doc_id)
        await self.db.execute(delete(Document).where(Document.id == doc_id))

    async def history(self, actions: Mapping[str, Action]) -> None:
        for doc_id, action in actions.items():
            if action == "delete":
                await self.db.execute(delete(DocumentRevision).where(DocumentRevision.document_id == doc_id))
                self.result.count(self.result.removed, HISTORY)
                continue
            if await self.db.get(Document, doc_id) is None:
                title = self.git.documents[doc_id].title if doc_id in self.git.documents else doc_id
                self.result.skipped.append(f"History of “{title}”: the document is not on this instance")
                continue
            known = set(
                (
                    await self.db.execute(select(DocumentRevision.id).where(DocumentRevision.document_id == doc_id))
                ).scalars()
            )
            for revision in self.git.history.get(doc_id, []):
                if revision["id"] in known:
                    continue
                values = _columns(DocumentRevision, revision)
                values["document_id"] = doc_id
                self.db.add(DocumentRevision(**values))
            await self.db.flush()
            await self._trim_history(doc_id)
            self.result.count(self.result.applied, HISTORY)

    async def _trim_history(self, doc_id: str) -> None:
        stale = (
            await self.db.execute(
                select(DocumentRevision.id)
                .where(DocumentRevision.document_id == doc_id)
                .order_by(DocumentRevision.saved_at.desc(), DocumentRevision.id.desc())
                .offset(REVISION_LIMIT)
            )
        ).scalars().all()
        if stale:
            await self.db.execute(delete(DocumentRevision).where(DocumentRevision.id.in_(stale)))

    # ── Dangling references ──

    async def sweep(self) -> None:
        """Clear every reference to a row that is not there, as `ON DELETE` would have."""
        devices = select(InventoryDevice.id)
        nodes = select(Node.id)
        designs = select(Design.id)
        documents = select(Document.id)
        statements = [
            update(Node).where(Node.device_id.is_not(None), Node.device_id.not_in(devices)).values(device_id=None),
            update(Node).where(Node.parent_id.is_not(None), Node.parent_id.not_in(nodes)).values(parent_id=None),
            delete(Edge).where((Edge.source.not_in(nodes)) | (Edge.target.not_in(nodes))),
            update(RackDevice)
            .where(RackDevice.device_id.is_not(None), RackDevice.device_id.not_in(devices))
            .values(device_id=None),
            update(RackDevice)
            .where(RackDevice.node_id.is_not(None), RackDevice.node_id.not_in(nodes))
            .values(node_id=None),
            update(Document)
            .where(Document.device_id.is_not(None), Document.device_id.not_in(devices))
            .values(device_id=None),
            update(Document).where(Document.node_id.is_not(None), Document.node_id.not_in(nodes)).values(node_id=None),
            update(Document)
            .where(Document.design_id.is_not(None), Document.design_id.not_in(designs))
            .values(design_id=None),
            update(Document)
            .where(Document.parent_id.is_not(None), Document.parent_id.not_in(documents))
            .values(parent_id=None),
        ]
        for statement in statements:
            result = await self.db.execute(statement.execution_options(synchronize_session=False))
            self.result.relinked += max(result.rowcount or 0, 0)


async def apply(db: AsyncSession, git: Snapshot, actions: Mapping[str, Mapping[str, Action]]) -> ApplyResult:
    """Write the chosen items of `git`, then commit. Media and settings are the caller's (files, not rows)."""
    result = ApplyResult()
    writer = _Writer(db, git, result)
    try:
        await writer.inventory(actions.get(INVENTORY, {}))
        await writer.designs(DIAGRAMS, actions.get(DIAGRAMS, {}))
        await writer.designs(RACKS, actions.get(RACKS, {}))
        await writer.styles(actions.get(STYLES, {}))
        await writer.documents(actions.get(DOCUMENTS, {}))
        await writer.history(actions.get(HISTORY, {}))
        await db.flush()
        await writer.sweep()
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    # The sweep's bulk statements bypass the identity map: reload on next access.
    db.expire_all()
    return result
