"""Restore from the git sync repository — the read side, with no database.

`fetch_tip` checks the branch tip out into a working copy of its own and reads
the files the sync owns. `parse_tree` turns those files into a `Snapshot`; the
local side goes through the very same parser, from the tree `build_tree` would
push now, so both sides are compared in the same shape. `diff` sorts every item
into `git_only`, `local_only`, `changed` or `unchanged`, and `resolve` turns the
user's choices into what to write and what to delete.

Ids come from the manifest and from the files' own content, never from paths:
paths follow names, and a rename would read as a delete plus a create.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, Literal

from app.services.doc_tree import parse_frontmatter
from app.services.git_sync import (
    _MEDIA_NAME,
    CONTENT_DESIGNS_META,
    CONTENT_DOCUMENTS_META,
    CONTENT_HISTORY,
    CONTENT_INVENTORY,
    CONTENT_SETTINGS,
    DESIGNS_META,
    DIAGRAMS_DIR,
    DOCS_DIR,
    DOCUMENTS_META,
    HISTORY_DIR,
    INVENTORY_DEVICES,
    INVENTORY_LINKS,
    MANAGED_DIRS,
    MANIFEST,
    MANIFEST_FORMAT,
    MEDIA_DIR,
    SETTINGS,
    GitSyncConfig,
    GitSyncError,
    _checkout_remote,
    _Git,
    git_env,
    sync_subdir,
)

Status = Literal["git_only", "local_only", "changed", "unchanged"]
Choice = Literal["local", "git"]
Action = Literal["write", "delete"]

DIAGRAMS = "diagrams"
RACKS = "racks"
STYLES = "styles"
DOCUMENTS = "documents"
HISTORY = "history"
INVENTORY = "inventory"
MEDIA = "media"
SETTINGS_CATEGORY = "settings"
# In the order a restore applies them.
CATEGORIES = (MEDIA, INVENTORY, DIAGRAMS, RACKS, STYLES, DOCUMENTS, HISTORY, SETTINGS_CATEGORY)

# The inventory's mesh links have no stable id: they travel as one item.
LINKS_ITEM = "links"
SETTINGS_ITEM = "settings"
# A canvas' look, restored apart from its content: the theme picked for it and
# its custom style.
STYLE_VIEWPORT_KEYS = ("theme_id",)

# The optional section each category needs; None = in every backup.
_CATEGORY_SECTION: dict[str, str | None] = {
    DIAGRAMS: None,
    RACKS: None,
    STYLES: None,
    DOCUMENTS: None,
    MEDIA: None,
    HISTORY: CONTENT_HISTORY,
    INVENTORY: CONTENT_INVENTORY,
    SETTINGS_CATEGORY: CONTENT_SETTINGS,
}

_MEDIA_FILE = re.compile(rf"/api/v1/media/({_MEDIA_NAME})")


class RestoreError(Exception):
    """A backup that cannot be restored. The message is safe to show the user."""


@dataclass(frozen=True)
class DocSnap:
    id: str
    kind: str
    # Under `Documentation/`, as the backup laid it out.
    path: str
    # As stored: media links turned back into `/api/v1/media/…`.
    body: str
    # device_id / node_id / design_id, from the manifest.
    links: dict[str, str]
    # The `documents.json` entry; None in a backup made before it.
    meta: dict[str, Any] | None

    @property
    def title(self) -> str:
        if self.meta and self.meta.get("title"):
            return str(self.meta["title"])
        return derived_title(self.body, self.path)


@dataclass(frozen=True)
class DesignSnap:
    id: str
    name: str
    design_type: str
    icon: str | None
    # `canvas.json` or `rack.json`.
    state: dict[str, Any]
    # The `designs.json` entry; None in a backup made before it.
    meta: dict[str, Any] | None

    @property
    def is_rack(self) -> bool:
        return self.design_type == "rack"


@dataclass
class Snapshot:
    # None: a backup made before `contents` existed (bodies, diagrams, media only).
    contents: frozenset[str] | None
    redactions: frozenset[str]
    documents: dict[str, DocSnap] = field(default_factory=dict)
    designs: dict[str, DesignSnap] = field(default_factory=dict)
    # document id -> revisions, oldest first
    history: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    inventory: dict[str, dict[str, Any]] = field(default_factory=dict)
    links: list[dict[str, Any]] = field(default_factory=list)
    settings: dict[str, Any] | None = None
    # upload name -> bytes
    media: dict[str, bytes] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def has(self, section: str) -> bool:
        return self.contents is not None and section in self.contents

    def has_category(self, category: str) -> bool:
        section = _CATEGORY_SECTION[category]
        return section is None or self.has(section)


@dataclass(frozen=True)
class Item:
    id: str
    label: str
    status: Status


# ── Fetch ─────────────────────────────────────────────────────────────────────


def fetch_tip(cfg: GitSyncConfig, workdir: Path, known_hosts: Path) -> tuple[str, dict[str, bytes]] | None:
    """`(commit, files)` of the branch tip, or None when the branch does not exist. Blocking.

    `files` holds what the sync owns, by path under the sync path. A symbolic
    link anywhere in it is refused: a restore reads the server's disk through it.
    """
    subdir = sync_subdir(cfg.path)
    git = _Git(cfg, workdir, git_env(cfg, known_hosts))
    workdir.mkdir(parents=True, exist_ok=True)
    _checkout_remote(git, cfg)
    head = git("rev-parse", "--verify", "-q", "HEAD", check=False).stdout.strip()
    if not head:
        return None

    root = workdir / subdir if subdir else workdir
    if root.is_symlink() or not root.resolve().is_relative_to(workdir.resolve()):
        raise GitSyncError(f"GIT_SYNC_PATH {cfg.path!r} must be a folder inside the repository")
    files: dict[str, bytes] = {}
    if not root.is_dir():
        return head, files
    for name in MANAGED_DIRS:
        base = root / name
        if base.is_symlink():
            raise RestoreError(f"The backup holds a symbolic link ({name}) — refusing to restore it")
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            rel = path.relative_to(root).as_posix()
            if path.is_symlink():
                raise RestoreError(f"The backup holds a symbolic link ({rel}) — refusing to restore it")
            if path.is_file():
                files[rel] = path.read_bytes()
    return head, files


# ── Parse ─────────────────────────────────────────────────────────────────────


def unrelink(body: str, doc_path: str, media_urls: Mapping[str, str]) -> str:
    """The reverse of the sync's `_relink`: `../_media/<name>` back to the upload URL.

    `doc_path` is under `Documentation/`. Only names the manifest maps are
    turned back; anything else is left as the user wrote it.
    """
    prefix = "../" * doc_path.count("/") + MEDIA_DIR.removeprefix(f"{DOCS_DIR}/") + "/"
    pattern = re.compile(r"(?<![\w./:-])" + re.escape(prefix) + rf"({_MEDIA_NAME})")

    def swap(match: re.Match[str]) -> str:
        return media_urls.get(f"{MEDIA_DIR}/{match.group(1)}", match.group(0))

    return pattern.sub(swap, body)


def derived_title(body: str, path: str) -> str:
    """A title for a document backed up without its metadata: frontmatter, heading, file name."""
    title = parse_frontmatter(body).get("title")
    if isinstance(title, str) and title.strip():
        return title.strip()
    for line in body.splitlines():
        if line.startswith("# ") and line[2:].strip():
            return line[2:].strip()
    return derived_slug(path).replace("-", " ") or "Untitled"


def derived_slug(path: str) -> str:
    """The slug the export path was made from (a folder's is its directory's name)."""
    pure = PurePosixPath(path)
    return pure.parent.name if pure.stem == "index" and pure.parent.name else pure.stem


def _json(files: Mapping[str, bytes], path: str, warnings: list[str]) -> Any:
    raw = files.get(path)
    if raw is None:
        return None
    try:
        return json.loads(raw.decode())
    except (UnicodeDecodeError, ValueError):
        warnings.append(f"{path} is not valid JSON — skipped")
        return None


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def parse_tree(files: Mapping[str, bytes]) -> Snapshot:
    """A backup's files (by path under the sync path) as a snapshot.

    A broken item is dropped with a warning; only a missing or unknown manifest
    refuses the whole backup.
    """
    warnings: list[str] = []
    manifest = _json(files, MANIFEST, warnings)
    if not isinstance(manifest, dict):
        raise RestoreError("The repository holds no Homelable backup (no .homelable/manifest.json)")
    if manifest.get("format") != MANIFEST_FORMAT:
        raise RestoreError(f"Unsupported backup format {manifest.get('format')!r}")

    raw_contents = manifest.get("contents")
    contents = frozenset(str(c) for c in raw_contents) if isinstance(raw_contents, list) else None
    redactions = frozenset(str(r) for r in manifest.get("redactions") or [] if isinstance(r, str))
    snap = Snapshot(contents=contents, redactions=redactions, warnings=warnings)

    media_urls = {str(k): str(v) for k, v in _dict(manifest.get("media")).items()}
    for path, url in media_urls.items():
        match = _MEDIA_FILE.fullmatch(url)
        if match is None:
            continue
        content = files.get(path)
        if content is None:
            warnings.append(f"{path} is listed in the manifest but missing — skipped")
            continue
        snap.media.setdefault(match.group(1), content)

    docs_meta = _dict(_json(files, DOCUMENTS_META, warnings)) if snap.has(CONTENT_DOCUMENTS_META) else None
    for path, entry in _dict(manifest.get("documents")).items():
        entry = _dict(entry)
        doc_id, raw = entry.get("id"), files.get(path)
        if not isinstance(doc_id, str) or not doc_id:
            warnings.append(f"{path}: no document id in the manifest — skipped")
            continue
        if raw is None or not path.startswith(f"{DOCS_DIR}/"):
            warnings.append(f"{path} is listed in the manifest but missing — skipped")
            continue
        try:
            text = raw.decode()
        except UnicodeDecodeError:
            warnings.append(f"{path} is not UTF-8 text — skipped")
            continue
        rel = path.removeprefix(f"{DOCS_DIR}/")
        snap.documents[doc_id] = DocSnap(
            id=doc_id,
            kind=str(entry.get("kind") or "page"),
            path=rel,
            body=unrelink(text, rel, media_urls),
            links={k: str(entry[k]) for k in ("device_id", "node_id", "design_id") if entry.get(k)},
            meta=_dict(docs_meta.get(doc_id)) if docs_meta is not None and doc_id in docs_meta else None,
        )

    designs_meta = _dict(_json(files, DESIGNS_META, warnings)) if snap.has(CONTENT_DESIGNS_META) else None
    for folder, entry in _dict(manifest.get("diagrams")).items():
        if not folder.startswith(f"{DIAGRAMS_DIR}/"):
            continue
        design = _dict(_json(files, f"{folder}/design.json", warnings))
        design_id = design.get("id") or _dict(entry).get("id")
        design_type = str(design.get("design_type") or _dict(entry).get("design_type") or "network")
        if not isinstance(design_id, str) or not design_id:
            warnings.append(f"{folder}: no design id — skipped")
            continue
        state_file = f"{folder}/{'rack' if design_type == 'rack' else 'canvas'}.json"
        state = _json(files, state_file, warnings)
        if not isinstance(state, dict):
            warnings.append(f"{state_file} is missing — the diagram was skipped")
            continue
        snap.designs[design_id] = DesignSnap(
            id=design_id,
            name=str(design.get("name") or "Untitled"),
            design_type=design_type,
            icon=design.get("icon") if isinstance(design.get("icon"), str) else None,
            state=state,
            meta=_dict(designs_meta.get(design_id)) if designs_meta is not None and design_id in designs_meta else None,
        )

    if snap.has(CONTENT_HISTORY):
        for path in sorted(p for p in files if p.startswith(f"{HISTORY_DIR}/") and p.endswith(".json")):
            data = _dict(_json(files, path, warnings))
            doc_id, revisions = data.get("document_id"), data.get("revisions")
            if not isinstance(doc_id, str) or not isinstance(revisions, list):
                warnings.append(f"{path} is not a revision history — skipped")
                continue
            snap.history[doc_id] = [r for r in revisions if isinstance(r, dict) and isinstance(r.get("id"), str)]

    if snap.has(CONTENT_INVENTORY):
        devices = _json(files, INVENTORY_DEVICES, warnings)
        for row in devices if isinstance(devices, list) else []:
            if isinstance(row, dict) and isinstance(row.get("id"), str):
                snap.inventory[row["id"]] = row
        links = _json(files, INVENTORY_LINKS, warnings)
        snap.links = [link for link in links if isinstance(link, dict)] if isinstance(links, list) else []

    if snap.has(CONTENT_SETTINGS):
        settings = _json(files, SETTINGS, warnings)
        snap.settings = settings if isinstance(settings, dict) else None
    return snap


# ── Compare ───────────────────────────────────────────────────────────────────


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, default=str)


def canvas_content(state: Mapping[str, Any]) -> dict[str, Any]:
    """A canvas state without its look (what the `styles` category restores)."""
    out = {k: v for k, v in state.items() if k != "custom_style"}
    viewport = _dict(state.get("viewport"))
    out["viewport"] = {k: v for k, v in viewport.items() if k not in STYLE_VIEWPORT_KEYS}
    return out


def canvas_style(state: Mapping[str, Any]) -> dict[str, Any]:
    viewport = _dict(state.get("viewport"))
    return {
        **{k: viewport.get(k) for k in STYLE_VIEWPORT_KEYS},
        "custom_style": state.get("custom_style"),
    }


def device_label(row: Mapping[str, Any]) -> str:
    for key in ("label", "friendly_name", "hostname", "ip", "mac", "ieee_address"):
        value = row.get(key)
        if value:
            return str(value)
    return str(row.get("id"))


def _items(snap: Snapshot, category: str, sections: Snapshot) -> dict[str, tuple[str, str]]:
    """`id -> (label, fingerprint)` of one category; `sections` says which optional data to compare."""
    out: dict[str, tuple[str, str]] = {}
    if category in (DIAGRAMS, RACKS):
        for d in snap.designs.values():
            if d.is_rack != (category == RACKS):
                continue
            body = {
                "name": d.name,
                "design_type": d.design_type,
                "icon": d.icon,
                "state": d.state if d.is_rack else canvas_content(d.state),
                "meta": d.meta if sections.has(CONTENT_DESIGNS_META) else None,
            }
            out[d.id] = (d.name, _canonical(body))
    elif category == STYLES:
        for d in snap.designs.values():
            if not d.is_rack:
                out[d.id] = (d.name, _canonical(canvas_style(d.state)))
    elif category == DOCUMENTS:
        for doc in snap.documents.values():
            body = {
                "kind": doc.kind,
                "body": doc.body,
                "links": doc.links,
                "meta": doc.meta if sections.has(CONTENT_DOCUMENTS_META) else None,
            }
            out[doc.id] = (doc.title, _canonical(body))
    elif category == HISTORY:
        for doc_id, revisions in snap.history.items():
            if not revisions:
                continue
            owner = snap.documents.get(doc_id)
            out[doc_id] = (owner.title if owner else doc_id, _canonical(revisions))
    elif category == INVENTORY:
        for row_id, row in snap.inventory.items():
            out[row_id] = (device_label(row), _canonical(row))
        links = sorted(snap.links, key=_canonical)
        if links:
            out[LINKS_ITEM] = ("Discovered links between devices", _canonical(links))
    elif category == MEDIA:
        for name, content in snap.media.items():
            out[name] = (name, str(len(content)))
    elif category == SETTINGS_CATEGORY and snap.settings is not None:
        out[SETTINGS_ITEM] = ("Saved settings", _canonical(snap.settings))
    return out


def diff(git: Snapshot, local: Snapshot, local_media: set[str]) -> dict[str, list[Item]]:
    """Every item of every category the backup holds, with its status.

    A category the backup does not hold is absent from the result, never empty.
    Media are only ever added: one already on disk is `unchanged`, whatever its
    bytes, and local files are not listed.
    """
    out: dict[str, list[Item]] = {}
    for category in CATEGORIES:
        if not git.has_category(category):
            continue
        if category == MEDIA:
            out[MEDIA] = [
                Item(name, name, "unchanged" if name in local_media else "git_only")
                for name in sorted(git.media)
            ]
            continue
        theirs, ours = _items(git, category, git), _items(local, category, git)
        items: list[Item] = []
        for item_id in sorted(theirs.keys() | ours.keys()):
            if item_id not in ours:
                items.append(Item(item_id, theirs[item_id][0], "git_only"))
            elif item_id not in theirs:
                items.append(Item(item_id, ours[item_id][0], "local_only"))
            else:
                status: Status = "unchanged" if theirs[item_id][1] == ours[item_id][1] else "changed"
                items.append(Item(item_id, theirs[item_id][0], status))
        out[category] = items
    return out


def is_empty(local: Snapshot) -> bool:
    """No documents, no inventory row, no canvas with a node, no rack with a rack."""
    if local.documents or local.inventory:
        return False
    return not any(d.state.get("racks" if d.is_rack else "nodes") for d in local.designs.values())


def missing_sections(git: Snapshot) -> list[str]:
    """The categories this backup does not hold."""
    return [c for c in CATEGORIES if not git.has_category(c)]


def _node_ids(snap: Snapshot) -> set[str]:
    return {
        str(n.get("id"))
        for d in snap.designs.values()
        if not d.is_rack
        for n in d.state.get("nodes") or []
        if isinstance(n, dict)
    }


def link_warnings(git: Snapshot, local: Snapshot) -> list[str]:
    """What the backup points at that exists on neither side, and unique clashes with local rows.

    A dangling reference is cleared on restore (as `ON DELETE SET NULL` would);
    a clashing item is skipped (decision: warn, never overwrite another row).
    """
    warnings: list[str] = []
    devices = git.inventory.keys() | local.inventory.keys()
    nodes = _node_ids(git) | _node_ids(local)
    designs = git.designs.keys() | local.designs.keys()

    for doc in git.documents.values():
        targets = {"device_id": devices, "node_id": nodes, "design_id": designs}
        for key, known in targets.items():
            ref = doc.links.get(key)
            # Without an inventory section the device rows are rebuilt from the
            # canvas nodes, so only a backup that holds one can say a row is gone.
            if ref and ref not in known and (key != "device_id" or git.has(CONTENT_INVENTORY)):
                warnings.append(f"Document “{doc.title}” is linked to a {key[:-3]} that no longer exists")
    if git.has(CONTENT_INVENTORY):
        for d in git.designs.values():
            rows = d.state.get("devices" if d.is_rack else "nodes") or []
            for row in rows:
                ref = row.get("device_id") if isinstance(row, dict) else None
                if ref and ref not in devices:
                    label = row.get("label") or row.get("id")
                    warnings.append(f"“{label}” in “{d.name}” points at an inventory device that no longer exists")

    local_ieee = {
        row["ieee_address"]: row_id for row_id, row in local.inventory.items() if row.get("ieee_address")
    }
    for row_id, row in git.inventory.items():
        other = local_ieee.get(row.get("ieee_address") or "")
        if other and other != row_id:
            warnings.append(
                f"Inventory device “{device_label(row)}” has the IEEE address of local device "
                f"“{device_label(local.inventory[other])}” — it will be skipped"
            )
    for doc in git.documents.values():
        for key, ref in doc.links.items():
            for local_doc in local.documents.values():
                if local_doc.id != doc.id and local_doc.links.get(key) == ref:
                    warnings.append(
                        f"Document “{doc.title}” describes the same {key[:-3]} as local document "
                        f"“{local_doc.title}” — it will be skipped"
                    )
        if doc.meta and doc.meta.get("is_homepage"):
            for local_doc in local.documents.values():
                if local_doc.id != doc.id and local_doc.meta and local_doc.meta.get("is_homepage"):
                    warnings.append(
                        f"Document “{doc.title}” is the homepage, and so is local document "
                        f"“{local_doc.title}” — it will be skipped"
                    )
    return warnings


# ── Choices ───────────────────────────────────────────────────────────────────


def resolve(
    items: Mapping[str, list[Item]],
    decisions: Mapping[str, Choice],
    overrides: Mapping[str, Mapping[str, Choice]],
    prune_local_only: bool,
) -> dict[str, dict[str, Action]]:
    """What to do with each item: `write` it from git, `delete` the local one, or nothing.

    An item's choice is its override, else its category's decision, else local.
    Git wins on `git_only` and `changed`; a `local_only` item goes only when git
    is chosen *and* `prune_local_only` is set. Media are never deleted.
    """
    out: dict[str, dict[str, Action]] = {}
    for category, category_items in items.items():
        default = decisions.get(category, "local")
        chosen = overrides.get(category, {})
        actions: dict[str, Action] = {}
        for item in category_items:
            if chosen.get(item.id, default) != "git":
                continue
            if item.status in ("git_only", "changed"):
                actions[item.id] = "write"
            elif item.status == "local_only" and prune_local_only and category != MEDIA:
                actions[item.id] = "delete"
        out[category] = actions
    return out
