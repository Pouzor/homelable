"""Push the documentation space and every diagram to a git repository.

One way: a commit per sync that changed something. Every file is recorded in a
manifest against its id, for a future import (paths cannot follow a rename).

Layout, under `GIT_SYNC_PATH` (the repository root when empty):

    README.md                       written on the first sync only, then the user's
    Documentation/…                 one `.md` per document, laid out by `doc_export`
    Documentation/_media/…          every uploaded file a document embeds
    Diagrams/<name>/design.json     the design itself
    Diagrams/<name>/canvas.json     nodes, edges, viewport  (network, electrical)
    Diagrams/<name>/rack.json       racks, mounts, cables   (rack)
    Diagrams/<name>/floor-plan.*    the canvas' uploaded floor plan, if it has one
    Diagrams/<name>/icons/…         the uploaded icons its nodes and services use
    Inventory/devices.json          the Device Inventory
    Inventory/links.json            the mesh links discovered between devices
    .homelable/manifest.json        path -> id, for the import to come
    .homelable/documents.json       what a document carries outside its body
    .homelable/designs.json         what a design carries outside design.json
    .homelable/history/<id>.json    a document's revision history
    .homelable/settings.json        the settings saved from the UI (intervals, scan ranges)

The four top folders are rewritten whole; nothing else is touched, so the
repository can be shared. Embedded uploads are relinked to `_media/` so the
repository renders on its own; `canvas.json` keeps the raw URLs. The working
copy is a cache, reset to the remote branch before every sync.

Every file an earlier sync wrote keeps its exact bytes: the data added later
lands in files of its own, listed in the manifest's `contents`, so a repository
pushed before them only gains files. Nothing from `.env` (the git credentials
included) is ever written. Everything else is: with GIT_SYNC_MASK_PASSWORDS on,
the password inside a `scheme://user:password@` URL of a diagram, the inventory
or the document settings is masked, and the manifest's `redactions` says so,
so an import can warn that those values are not in the backup.
"""

from __future__ import annotations

import base64
import json
import os
import re
import shlex
import shutil
import subprocess
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit, urlunsplit

from app.services.doc_export import ExportDoc, export_layout, safe_segment

DOCS_DIR = "Documentation"
DIAGRAMS_DIR = "Diagrams"
INVENTORY_DIR = "Inventory"
META_DIR = ".homelable"
MANIFEST = f"{META_DIR}/manifest.json"
DOCUMENTS_META = f"{META_DIR}/documents.json"
DESIGNS_META = f"{META_DIR}/designs.json"
HISTORY_DIR = f"{META_DIR}/history"
SETTINGS = f"{META_DIR}/settings.json"
INVENTORY_DEVICES = f"{INVENTORY_DIR}/devices.json"
INVENTORY_LINKS = f"{INVENTORY_DIR}/links.json"
README = "README.md"
# Directories the sync owns under its path: wiped and rewritten on every sync.
MANAGED_DIRS = (DOCS_DIR, DIAGRAMS_DIR, INVENTORY_DIR, META_DIR)
# The layout of the files format 1 defined. Data added since is additive and
# announced in the manifest's `contents`, so a format-1 reader still reads it.
MANIFEST_FORMAT = 1
# Optional sections, as `contents` names them. An import treats a section
# missing from `contents` as "not in this backup", never as "empty".
CONTENT_DOCUMENTS_META = "documents-meta"
CONTENT_DESIGNS_META = "designs-meta"
CONTENT_HISTORY = "history"
CONTENT_INVENTORY = "inventory"
CONTENT_SETTINGS = "settings"
# What the manifest's `redactions` lists when the sync masked something.
REDACTION_URL_PASSWORDS = "url-passwords"
MEDIA_DIR = f"{DOCS_DIR}/_media"
# An upload as the editor writes it; a full `http://host/…` URL is someone else's.
_MEDIA_NAME = r"[0-9a-f]{32}\.(?:png|jpg|webp|svg|pdf)"
_MEDIA_REF = re.compile(rf"(?<![\w./:-])/api/v1/media/({_MEDIA_NAME})")
# A floor plan's `imageData`: the upload URL, or an older inline `data:` URL.
_MEDIA_URL = re.compile(rf"/api/v1/media/({_MEDIA_NAME})")
FLOOR_PLAN = "floor-plan"
ICONS_DIR = "icons"
# An uploaded custom icon: `url:` + the media route's path.
_ICON_REF = re.compile(rf"url:/api/v1/media/({_MEDIA_NAME})")

# Live reachability: committing it would make every sync a diff of pings.
VOLATILE_NODE_KEYS = frozenset({"status", "last_seen", "last_scan", "response_time_ms"})
VOLATILE_RACK_DEVICE_KEYS = frozenset({"status"})
# Reachability, scan bookkeeping and radio quality of an inventory row.
VOLATILE_INVENTORY_KEYS = frozenset(
    {"status_live", "last_seen", "last_scan", "response_time_ms", "updated_at", "lqi"}
)
# A link row is rebuilt by every mesh import: its id and dates churn, its LQI moves.
VOLATILE_LINK_KEYS = frozenset({"id", "lqi", "discovered_at"})

# `scheme://user:password@` — the password part never reaches the repository.
# Greedy up to the last `@` before the path, so a password holding a raw `@`,
# `?` or `#` is masked whole. A query carrying an `@` with no path before it is
# masked too far (the host with it) — the safe side of the ambiguity.
_URL_PASSWORD = re.compile(r"(?i)(\b[a-z][a-z0-9+.-]*://[^\s/:@]*:)[^\s/]*@")
MASK = "***"

GIT_TIMEOUT = 120  # seconds, per git command

README_TEXT = """# Homelab documentation

Pushed by [Homelable](https://github.com/Pouzor/homelable). This file is written
on the first sync only — edit it freely, it is never overwritten.

- `Documentation/` — every document, one Markdown file each, frontmatter included.
  Library folders are folders here, and a folder's own page is its `index.md`.
  Documents linked to a device, a canvas node or a whole canvas sit under
  `devices/`, `nodes/` and `designs/`. Images and files a document embeds are in
  `Documentation/_media/`.
- `Diagrams/` — one folder per canvas: `design.json`, plus `canvas.json` for a
  network or electrical canvas, or `rack.json` for a rack, the floor plan image
  when the canvas has one, and under `icons/` the uploaded icons its nodes use.
- `Inventory/` — the Device Inventory and the links discovered between devices.
- `.homelable/` — what the import needs: ids, document settings and history,
  and the settings saved from the UI.

`Documentation/`, `Diagrams/`, `Inventory/` and `.homelable/` are rewritten on
every sync: anything changed there by hand is overwritten by the next one.
"""


class GitSyncError(Exception):
    """A sync that could not complete. The message is safe to show the user."""


@dataclass(frozen=True)
class GitSyncConfig:
    repo_url: str
    branch: str = "main"
    path: str = ""
    token: str = ""
    username: str = "git"
    ssh_key: str = ""
    author_name: str = "Homelable"
    author_email: str = "homelable@localhost"

    @property
    def auth(self) -> str:
        """Which credential the sync authenticates with: token, ssh or none."""
        if self.token or _url_userinfo(self.repo_url):
            return "token"
        if self.ssh_key:
            return "ssh"
        return "none"


@dataclass(frozen=True)
class DiagramExport:
    """One design and its raw state, as the API serves it."""

    id: str
    name: str
    design_type: str
    icon: str | None
    # `canvas.json` or `rack.json` content — already a plain JSON-able dict.
    state: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SyncExtras:
    """What a sync carries beyond document bodies and diagram states.

    Each field is plain JSON-able data. `settings` None means the settings file
    could not be read, so the backup holds none (unlike `{}`, no setting saved).
    """

    # document id -> the fields a document carries outside its body
    documents: dict[str, dict[str, Any]] = field(default_factory=dict)
    # design id -> the fields a design carries outside design.json
    designs: dict[str, dict[str, Any]] = field(default_factory=dict)
    # document id -> its revisions, any order
    history: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    inventory: list[dict[str, Any]] = field(default_factory=list)
    links: list[dict[str, Any]] = field(default_factory=list)
    settings: dict[str, Any] | None = None
    # GIT_SYNC_MASK_PASSWORDS: mask URL passwords in the structured files.
    mask_passwords: bool = False


@dataclass(frozen=True)
class SyncResult:
    status: str  # "pushed" | "unchanged"
    commit: str | None
    files_changed: int




def sync_subdir(raw: str) -> str:
    """`GIT_SYNC_PATH` as a clean relative path ("" = root); anything escaping the copy or at `.git` is refused."""
    parts = [p for p in (raw or "").replace("\\", "/").split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts) or (parts and parts[0] == ".git"):
        raise GitSyncError(f"GIT_SYNC_PATH {raw!r} must be a folder inside the repository")
    return "/".join(parts)


def _json_bytes(data: Any) -> bytes:
    return (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode()


def _strip(rows: list[dict[str, Any]], keys: frozenset[str]) -> list[dict[str, Any]]:
    return [{k: v for k, v in row.items() if k not in keys} for row in rows]


def mask_credentials(value: Any) -> Any:
    """`value` with the password of every `scheme://user:password@` URL in it masked.

    Walks dicts and lists; dict keys are left alone. Document bodies are not
    passed here: an export never rewrites what the user wrote.
    """
    if isinstance(value, str):
        return _URL_PASSWORD.sub(lambda m: f"{m.group(1)}{MASK}@", value) if "@" in value else value
    if isinstance(value, dict):
        return {k: mask_credentials(v) for k, v in value.items()}
    if isinstance(value, list):
        return [mask_credentials(v) for v in value]
    return value


def diagram_files(diagram: DiagramExport, *, mask: bool = False) -> dict[str, bytes]:
    """The files of one diagram folder, relative to it; `mask` masks URL passwords."""
    meta = {
        "id": diagram.id,
        "name": diagram.name,
        "design_type": diagram.design_type,
        "icon": diagram.icon,
    }
    state = mask_credentials(dict(diagram.state)) if mask else dict(diagram.state)
    if diagram.design_type == "rack":
        state["devices"] = _strip(list(state.get("devices", [])), VOLATILE_RACK_DEVICE_KEYS)
        return {"design.json": _json_bytes(meta), "rack.json": _json_bytes(state)}
    state["nodes"] = _strip(list(state.get("nodes", [])), VOLATILE_NODE_KEYS)
    # Whether the canvas was ever saved is load-time bookkeeping, not content.
    state.pop("initialized", None)
    return {"design.json": _json_bytes(meta), "canvas.json": _json_bytes(state)}


def _diagram_folders(diagrams: list[DiagramExport]) -> list[tuple[DiagramExport, str]]:
    """A folder name per diagram, stable and never colliding (names are not unique)."""
    taken: set[str] = set()
    out: list[tuple[DiagramExport, str]] = []
    for diagram in sorted(diagrams, key=lambda d: (d.name.lower(), d.id)):
        name = safe_segment(diagram.name)
        candidate, suffix = name, 2
        while candidate in taken:
            candidate = f"{name}-{suffix}"
            suffix += 1
        taken.add(candidate)
        out.append((diagram, candidate))
    return out


def floor_plan_ref(diagram: DiagramExport) -> str | None:
    """The upload name of the diagram's floor plan, or None."""
    viewport = diagram.state.get("viewport")
    floor_map = viewport.get("floor_map") if isinstance(viewport, dict) else None
    image = floor_map.get("imageData") if isinstance(floor_map, dict) else None
    match = _MEDIA_URL.fullmatch(image) if isinstance(image, str) else None
    return match.group(1) if match else None


def _icon_ref(key: Any) -> str | None:
    match = _ICON_REF.fullmatch(key) if isinstance(key, str) else None
    return match.group(1) if match else None


def icon_refs(diagram: DiagramExport) -> set[str]:
    """The upload names the diagram's nodes and their services use as icons."""
    names: set[str] = set()
    for node in diagram.state.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        keys = [node.get("custom_icon")]
        keys += [svc.get("icon") for svc in node.get("services") or [] if isinstance(svc, dict)]
        names.update(name for name in map(_icon_ref, keys) if name)
    return names


def _body_refs(bodies: list[str]) -> set[str]:
    return {match.group(1) for body in bodies for match in _MEDIA_REF.finditer(body or "")}


def _revision_bodies(extras: SyncExtras | None) -> list[str]:
    if extras is None:
        return []
    return [str(rev.get("body") or "") for revs in extras.history.values() for rev in revs]


def media_refs(
    docs: list[ExportDoc],
    diagrams: list[DiagramExport] | None = None,
    extras: SyncExtras | None = None,
) -> set[str]:
    """The upload names the documents (and their history) embed and the diagrams use as floor plans or icons."""
    names = _body_refs([doc.body for doc in docs] + _revision_bodies(extras))
    for diagram in diagrams or []:
        name = floor_plan_ref(diagram)
        if name:
            names.add(name)
        names |= icon_refs(diagram)
    return names


def _relink(body: str, path: str, media: Mapping[str, bytes]) -> str:
    """`body` with each embedded upload relinked to `_media/`; a missing upload keeps its link."""
    prefix = "../" * path.count("/") + MEDIA_DIR.removeprefix(f"{DOCS_DIR}/") + "/"

    def swap(match: re.Match[str]) -> str:
        name = match.group(1)
        return prefix + name if name in media else match.group(0)

    return _MEDIA_REF.sub(swap, body)


def _sorted_by_id(data: dict[str, Any]) -> dict[str, Any]:
    return {key: data[key] for key in sorted(data)}


def _history_files(history: dict[str, list[dict[str, Any]]]) -> dict[str, bytes]:
    """One file per document with a history, oldest revision first."""
    files: dict[str, bytes] = {}
    taken: set[str] = set()
    for doc_id in sorted(history):
        revisions = history[doc_id]
        if not revisions:
            continue
        name, candidate, suffix = safe_segment(doc_id), safe_segment(doc_id), 2
        while candidate in taken:
            candidate = f"{name}-{suffix}"
            suffix += 1
        taken.add(candidate)
        ordered = sorted(revisions, key=lambda r: (str(r.get("saved_at") or ""), str(r.get("id") or "")))
        files[f"{HISTORY_DIR}/{candidate}.json"] = _json_bytes({"document_id": doc_id, "revisions": ordered})
    return files


def _extra_files(extras: SyncExtras) -> tuple[dict[str, bytes], list[str]]:
    """The files of the sections added after format 1, and their `contents` names."""
    masked = mask_credentials if extras.mask_passwords else (lambda value: value)
    devices = sorted(_strip(extras.inventory, VOLATILE_INVENTORY_KEYS), key=lambda d: str(d.get("id")))
    links = _strip(extras.links, VOLATILE_LINK_KEYS)
    links.sort(key=lambda link: json.dumps(link, sort_keys=True, default=str))
    files: dict[str, bytes] = {
        DOCUMENTS_META: _json_bytes(masked(_sorted_by_id(extras.documents))),
        DESIGNS_META: _json_bytes(_sorted_by_id(extras.designs)),
        INVENTORY_DEVICES: _json_bytes(masked(devices)),
        INVENTORY_LINKS: _json_bytes(links),
    }
    files.update(_history_files(extras.history))
    contents = [CONTENT_DOCUMENTS_META, CONTENT_DESIGNS_META, CONTENT_HISTORY, CONTENT_INVENTORY]
    if extras.settings is not None:
        files[SETTINGS] = _json_bytes(_sorted_by_id(extras.settings))
        contents.append(CONTENT_SETTINGS)
    return files, contents


def build_tree(
    docs: list[ExportDoc],
    diagrams: list[DiagramExport],
    media: Mapping[str, bytes] | None = None,
    extras: SyncExtras | None = None,
) -> dict[str, bytes]:
    """Every file the sync owns, by path under the sync path. Pure."""
    media = media or {}
    files: dict[str, bytes] = {}
    doc_entries: dict[str, dict[str, str]] = {}
    for doc, path in export_layout(docs):
        files[f"{DOCS_DIR}/{path}"] = _relink(doc.body or "", path, media).encode()
        entry = {"id": doc.id, "kind": doc.kind}
        for key in ("device_id", "node_id", "design_id"):
            value = getattr(doc, key)
            if value:
                entry[key] = value
        doc_entries[f"{DOCS_DIR}/{path}"] = entry

    diagram_entries: dict[str, dict[str, str]] = {}
    diagram_media: dict[str, str] = {}
    for diagram, folder in _diagram_folders(diagrams):
        base = f"{DIAGRAMS_DIR}/{folder}"
        mask = extras is not None and extras.mask_passwords
        for name, content in diagram_files(diagram, mask=mask).items():
            files[f"{base}/{name}"] = content
        diagram_entries[base] = {"id": diagram.id, "design_type": diagram.design_type}
        plan = floor_plan_ref(diagram)
        if plan and plan in media:
            path = f"{base}/{FLOOR_PLAN}{Path(plan).suffix}"
            files[path] = media[plan]
            diagram_media[path] = f"/api/v1/media/{plan}"
        for icon in sorted(icon_refs(diagram) & media.keys()):
            path = f"{base}/{ICONS_DIR}/{icon}"
            files[path] = media[icon]
            diagram_media[path] = f"/api/v1/media/{icon}"

    media_entries: dict[str, str] = {}
    for name in sorted(media_refs(docs, extras=extras) & media.keys()):
        files[f"{MEDIA_DIR}/{name}"] = media[name]
        # What the import turns the relative link back into.
        media_entries[f"{MEDIA_DIR}/{name}"] = f"/api/v1/media/{name}"
    media_entries.update(diagram_media)

    manifest: dict[str, Any] = {
        "format": MANIFEST_FORMAT,
        "documents": doc_entries,
        "diagrams": diagram_entries,
        "media": media_entries,
    }
    if extras is not None:
        extra, contents = _extra_files(extras)
        files.update(extra)
        manifest["contents"] = contents
        # Values the backup does not hold as they are: an import warns about them.
        manifest["redactions"] = [REDACTION_URL_PASSWORDS] if extras.mask_passwords else []
    files[MANIFEST] = _json_bytes(manifest)
    return files


def commit_message(doc_count: int, diagram_count: int) -> str:
    docs = f"{doc_count} document{'s' if doc_count != 1 else ''}"
    diagrams = f"{diagram_count} diagram{'s' if diagram_count != 1 else ''}"
    return f"Homelable sync: {docs}, {diagrams}"




def public_url(url: str) -> str:
    """The repository URL with any `user:password@` stripped, for display."""
    parts = urlsplit(url)
    if parts.scheme in ("http", "https") and "@" in parts.netloc:
        host = parts.netloc.rsplit("@", 1)[1]
        return urlunsplit((parts.scheme, host, parts.path, parts.query, parts.fragment))
    return url


def _url_userinfo(url: str) -> tuple[str, str] | None:
    """`(user, password)` embedded in an HTTP(S) URL, or None; never left in the URL git stores."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.password:
        return None
    return unquote(parts.username or "git"), unquote(parts.password)


def _basic(cfg: GitSyncConfig) -> str | None:
    """The basic-auth value git sends, from GIT_SYNC_TOKEN or else the URL."""
    if cfg.token:
        user, secret = cfg.username or "git", cfg.token
    else:
        creds = _url_userinfo(cfg.repo_url)
        if creds is None:
            return None
        user, secret = creds
    return base64.b64encode(f"{user}:{secret}".encode()).decode()


def _secrets(cfg: GitSyncConfig) -> list[str]:
    out: list[str | None] = [cfg.token, _basic(cfg)]
    creds = _url_userinfo(cfg.repo_url)
    if creds:
        out.append(creds[1])
    userinfo = urlsplit(cfg.repo_url).netloc.rpartition("@")[0]
    if userinfo:
        out.append(userinfo)
    return [s for s in out if s]


def scrub(text: str, cfg: GitSyncConfig) -> str:
    """Remove every credential from a git message before it reaches a user."""
    for secret in _secrets(cfg):
        text = text.replace(secret, "***")
    return text


def git_env(cfg: GitSyncConfig, known_hosts: Path) -> dict[str, str]:
    """The environment every git command runs in, inheriting no `GIT_*` variable.

    The token goes through `GIT_CONFIG_*` as an `http.extraHeader` — never on the
    command line nor in `.git/config`. Git never prompts.
    """
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    basic = _basic(cfg)
    if basic:
        env["GIT_CONFIG_COUNT"] = "1"
        env["GIT_CONFIG_KEY_0"] = "http.extraHeader"
        env["GIT_CONFIG_VALUE_0"] = f"Authorization: Basic {basic}"
    if cfg.ssh_key:
        env["GIT_SSH_COMMAND"] = " ".join(
            [
                "ssh",
                "-i", shlex.quote(cfg.ssh_key),
                "-o", "IdentitiesOnly=yes",
                "-o", "BatchMode=yes",
                # First contact pins the host key; a changed one then fails.
                "-o", "StrictHostKeyChecking=accept-new",
                "-o", f"UserKnownHostsFile={shlex.quote(str(known_hosts))}",
            ]
        )
    return env


# Git commands are blocking: run them in a thread.


_REJECTED = re.compile(r"\[rejected\]|non-fast-forward|fetch first", re.IGNORECASE)


class _Git:
    def __init__(self, cfg: GitSyncConfig, workdir: Path, env: dict[str, str]) -> None:
        self.cfg = cfg
        self.workdir = workdir
        self.env = env

    def __call__(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        try:
            result = subprocess.run(
                ["git", *args],
                cwd=self.workdir,
                env=self.env,
                capture_output=True,
                text=True,
                timeout=GIT_TIMEOUT,
            )
        except FileNotFoundError as exc:
            raise GitSyncError("git is not installed on the server") from exc
        except subprocess.TimeoutExpired as exc:
            raise GitSyncError(f"git {args[0]} timed out after {GIT_TIMEOUT}s") from exc
        if check and result.returncode != 0:
            message = (result.stderr or result.stdout).strip() or f"git {args[0]} failed"
            raise GitSyncError(scrub(message, self.cfg))
        return result


def _reset_workdir(workdir: Path) -> None:
    if workdir.exists():
        shutil.rmtree(workdir)
    workdir.mkdir(parents=True)


def _checkout_remote(git: _Git, cfg: GitSyncConfig) -> None:
    """Make the working copy exactly the remote branch — or empty, if it has none."""
    workdir = git.workdir
    if not (workdir / ".git").is_dir():
        _reset_workdir(workdir)
        git("init", "-q")
    # Credentials-free: any user:password in the URL travels in the auth header.
    git("config", "remote.origin.url", public_url(cfg.repo_url))

    heads = git("ls-remote", "--heads", "origin", f"refs/heads/{cfg.branch}").stdout.strip()
    if heads:
        # Shallow: pushing on top of the tip needs only the tip.
        git("fetch", "-q", "--depth=1", "origin", f"refs/heads/{cfg.branch}")
        git("checkout", "-q", "-f", "-B", cfg.branch, "FETCH_HEAD")
        git("clean", "-q", "-f", "-d")
    else:
        # New branch or empty repository: never start from a failed push's commit.
        _reset_workdir(workdir)
        git("init", "-q")
        git("config", "remote.origin.url", public_url(cfg.repo_url))
        git("symbolic-ref", "HEAD", f"refs/heads/{cfg.branch}")


def _write_tree(root: Path, files: dict[str, bytes]) -> None:
    for name in MANAGED_DIRS:
        target = root / name
        if target.is_dir() and not target.is_symlink():
            shutil.rmtree(target)
        elif target.exists() or target.is_symlink():
            target.unlink()
    for rel, content in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    readme = root / README
    # `lexists`: writing through a dangling README symlink could escape the copy.
    if not os.path.lexists(readme):
        with open(readme, "x", encoding="utf-8") as handle:
            handle.write(README_TEXT)


def push(
    cfg: GitSyncConfig,
    workdir: Path,
    files: dict[str, bytes],
    message: str,
    known_hosts: Path,
) -> SyncResult:
    """Commit `files` under the sync path and push them. Blocking."""
    subdir = sync_subdir(cfg.path)
    git = _Git(cfg, workdir, git_env(cfg, known_hosts))
    workdir.mkdir(parents=True, exist_ok=True)
    _checkout_remote(git, cfg)

    root = workdir / subdir if subdir else workdir
    if root.is_symlink() or not root.resolve().is_relative_to(workdir.resolve()):
        raise GitSyncError(f"GIT_SYNC_PATH {cfg.path!r} must be a folder inside the repository")
    root.mkdir(parents=True, exist_ok=True)
    _write_tree(root, files)

    git("add", "-A", "--", subdir or ".")
    changed = [
        line for line in git("diff", "--cached", "--name-only").stdout.splitlines() if line.strip()
    ]
    if not changed:
        head = git("rev-parse", "--verify", "-q", "HEAD", check=False).stdout.strip()
        return SyncResult(status="unchanged", commit=head or None, files_changed=0)

    # Ignore the host's signing requirements and hooks.
    git(
        "-c", f"user.name={cfg.author_name}",
        "-c", f"user.email={cfg.author_email}",
        "-c", "commit.gpgsign=false",
        "commit", "-q", "--no-verify", "-m", message,
    )
    commit = git("rev-parse", "HEAD").stdout.strip()
    try:
        git("push", "-q", "origin", f"HEAD:refs/heads/{cfg.branch}")
    except GitSyncError as exc:
        if _REJECTED.search(str(exc)):
            raise GitSyncError(
                "The remote branch moved during the sync — sync again to push on top of it"
            ) from exc
        raise
    return SyncResult(status="pushed", commit=commit, files_changed=len(changed))
