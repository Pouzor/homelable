"""Git restore: parsing a backup, comparing it with the instance, and writing it back.

The route tests push with the real sync to a bare repository on disk, then
restore from it, so they exercise the same files a user's repository holds.
"""

import json
import sqlite3
import uuid
from pathlib import Path

import pytest
from httpx import AsyncClient
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes import git_sync as git_sync_route
from app.core.config import settings
from app.db.database import Base
from app.db.models import Design, Document, DocumentRevision, InventoryDevice, Node
from app.services.git_restore import (
    DOCUMENTS,
    INVENTORY,
    MEDIA,
    Item,
    RestoreError,
    diff,
    link_warnings,
    parse_tree,
    resolve,
    unrelink,
)
from app.services.git_restore_apply import backup_database, merge_settings, write_media
from app.services.git_sync import MANIFEST, build_tree, media_refs
from tests.test_git_sync import _bare, _diagram, _doc, _extras, _push, configured  # noqa: F401

MEDIA_NAME = "ab" * 16 + ".png"


# ── Parse ─────────────────────────────────────────────────────────────────────


class TestParse:
    def test_media_links_come_back_as_upload_urls_at_any_depth(self):
        body = f"![a](/api/v1/media/{MEDIA_NAME}) and https://x/api/v1/media/{MEDIA_NAME}\n"
        files = build_tree(
            [
                _doc("f1", "Net", kind="folder", body=body),
                _doc("p1", "Top", body=body),
                _doc("p2", "Deep", parent_id="f1", body=body),
            ],
            [],
            {MEDIA_NAME: b"png"},
        )
        # The sync really did relink them…
        assert b"_media/" in files["Documentation/net/deep.md"]
        snap = parse_tree(files)
        # …and the restore turns every one back, leaving the foreign URL alone.
        for doc_id in ("f1", "p1", "p2"):
            assert snap.documents[doc_id].body == body
        assert snap.media == {MEDIA_NAME: b"png"}

    def test_unrelink_leaves_names_the_manifest_does_not_map(self):
        assert unrelink(f"![a](_media/{MEDIA_NAME})", "top.md", {}) == f"![a](_media/{MEDIA_NAME})"

    def test_a_backup_from_before_contents_holds_bodies_and_diagrams_only(self):
        snap = parse_tree(build_tree([_doc("p1", "Notes", body="# Notes\n")], [_diagram("g1", "Lan")]))
        assert snap.contents is None
        assert snap.documents["p1"].meta is None
        assert snap.documents["p1"].title == "Notes"
        assert "g1" in snap.designs
        assert not snap.has_category(INVENTORY)
        assert snap.has_category(DOCUMENTS)

    def test_a_full_backup_carries_every_section(self):
        extras = _extras(settings={"status_checker_interval": 90})
        snap = parse_tree(build_tree([_doc("p1", "Notes")], [_diagram("g1", "Lan")], extras=extras))
        assert snap.documents["p1"].meta["icon"] == "book"
        assert snap.designs["g1"].meta == {"position": 3, "created_at": "2026-01-02T00:00:00"}
        assert [r["id"] for r in snap.history["p1"]] == ["r1", "r2"]
        assert set(snap.inventory) == {"inv-1", "inv-2"}
        # Live values never reached the backup.
        assert "status_live" not in snap.inventory["inv-2"]
        assert snap.settings == {"status_checker_interval": 90}

    def test_no_manifest_is_refused(self):
        with pytest.raises(RestoreError, match="no Homelable backup"):
            parse_tree({"Documentation/x.md": b"x"})

    def test_an_unknown_format_is_refused(self):
        with pytest.raises(RestoreError, match="Unsupported"):
            parse_tree({MANIFEST: json.dumps({"format": 99}).encode()})

    def test_a_broken_diagram_is_skipped_with_a_warning(self):
        files = build_tree([], [_diagram("g1", "Lan")])
        del files["Diagrams/lan/canvas.json"]
        snap = parse_tree(files)
        assert snap.designs == {}
        assert any("canvas.json" in w for w in snap.warnings)


# ── Compare and choose ────────────────────────────────────────────────────────


def _snap(docs, **kw):
    return parse_tree(build_tree(docs, [], extras=_extras(documents={}, history={}, **kw)))


class TestDiff:
    def test_each_status(self):
        git = _snap([_doc("same", "Same"), _doc("edited", "E", body="v2\n"), _doc("new", "New")])
        local = _snap([_doc("same", "Same"), _doc("edited", "E", body="v1\n"), _doc("mine", "Mine")])
        statuses = {i.id: i.status for i in diff(git, local, set())[DOCUMENTS]}
        assert statuses == {"same": "unchanged", "edited": "changed", "new": "git_only", "mine": "local_only"}

    def test_a_category_the_backup_lacks_is_absent_not_empty(self):
        git = parse_tree(build_tree([_doc("p1", "Notes")], []))
        local = _snap([_doc("p1", "Notes")])
        items = diff(git, local, set())
        assert INVENTORY not in items
        # Without metadata in the backup, only the bodies are compared.
        assert [(i.id, i.status) for i in items[DOCUMENTS]] == [("p1", "unchanged")]

    def test_media_on_disk_is_unchanged_and_never_listed_as_local(self):
        git = parse_tree(build_tree([_doc("p1", "N", body=f"/api/v1/media/{MEDIA_NAME}")], [], {MEDIA_NAME: b"x"}))
        assert diff(git, _snap([]), set())[MEDIA] == [Item(MEDIA_NAME, MEDIA_NAME, "git_only")]
        assert diff(git, _snap([]), {MEDIA_NAME})[MEDIA][0].status == "unchanged"


class TestResolve:
    ITEMS = {
        DOCUMENTS: [
            Item("a", "A", "git_only"),
            Item("b", "B", "changed"),
            Item("c", "C", "local_only"),
            Item("d", "D", "unchanged"),
        ],
        MEDIA: [Item("m", "m", "git_only")],
    }

    def test_local_by_default(self):
        assert resolve(self.ITEMS, {}, {}, False) == {DOCUMENTS: {}, MEDIA: {}}

    def test_git_writes_new_and_changed_but_keeps_local_only(self):
        actions = resolve(self.ITEMS, {DOCUMENTS: "git"}, {}, False)
        assert actions[DOCUMENTS] == {"a": "write", "b": "write"}

    def test_prune_removes_local_only(self):
        actions = resolve(self.ITEMS, {DOCUMENTS: "git"}, {}, True)
        assert actions[DOCUMENTS] == {"a": "write", "b": "write", "c": "delete"}

    def test_an_override_beats_its_category(self):
        actions = resolve(self.ITEMS, {DOCUMENTS: "git"}, {DOCUMENTS: {"b": "local"}}, False)
        assert actions[DOCUMENTS] == {"a": "write"}
        actions = resolve(self.ITEMS, {}, {DOCUMENTS: {"b": "git"}}, False)
        assert actions[DOCUMENTS] == {"b": "write"}


class TestLinkWarnings:
    def test_an_ieee_clash_with_another_local_device_is_reported(self):
        git = _snap([], inventory=[{"id": "g", "ieee_address": "0xA", "label": "plug"}])
        local = _snap([], inventory=[{"id": "l", "ieee_address": "0xA", "label": "lamp"}])
        assert any("IEEE" in w and "skipped" in w for w in link_warnings(git, local))

    def test_a_second_document_for_the_same_device_is_reported(self):
        git = _snap([_doc("g", "NAS doc", kind="device", device_id="inv-1")])
        local = _snap([_doc("l", "Old NAS doc", kind="device", device_id="inv-1")])
        assert any("same device" in w for w in link_warnings(git, local))


# ── Files ─────────────────────────────────────────────────────────────────────


class TestFiles:
    def test_backup_database_copies_it(self, tmp_path):
        source = tmp_path / "homelab.db"
        with sqlite3.connect(source) as conn:
            conn.execute("CREATE TABLE t (x)")
            conn.execute("INSERT INTO t VALUES (42)")
        copy = backup_database(source, tmp_path / "backups")
        assert copy.parent == tmp_path / "backups"
        with sqlite3.connect(copy) as conn:
            assert conn.execute("SELECT x FROM t").fetchone() == (42,)

    def test_write_media_never_overwrites_and_refuses_odd_names(self, tmp_path):
        (tmp_path / MEDIA_NAME).write_bytes(b"local")
        other = "cd" * 16 + ".png"
        written = write_media(tmp_path, {MEDIA_NAME: b"git", other: b"new", "../evil.png": b"x"})
        assert written == 1
        assert (tmp_path / MEDIA_NAME).read_bytes() == b"local"
        assert (tmp_path / other).read_bytes() == b"new"
        assert not (tmp_path.parent / "evil.png").exists()

    def test_merge_settings_keeps_local_only_keys(self, tmp_path):
        path = tmp_path / "scan_config.json"
        path.write_text(json.dumps({"a": 1, "b": 2}))
        merge_settings(path, {"a": 9})
        assert json.loads(path.read_text()) == {"a": 9, "b": 2}


# ── Routes ────────────────────────────────────────────────────────────────────


@pytest.fixture
def instance(configured, tmp_path, monkeypatch):  # noqa: F811
    """A configured sync plus an on-disk database file to back up, and settings undone after."""
    data = Path(settings.sqlite_path).parent
    data.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(settings.sqlite_path) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS marker (x)")
    monkeypatch.setattr(settings, "upload_dir", "")
    monkeypatch.setattr(settings, "git_sync_mask_passwords", False)
    for name in ("status_checker_interval", "service_check_enabled", "service_check_interval", "scanner_ranges"):
        monkeypatch.setattr(settings, name, getattr(settings, name))
    return configured


async def _sync(client: AsyncClient, headers: dict) -> str:
    res = await client.post("/api/v1/git-sync", headers=headers)
    assert res.status_code == 200, res.text
    return res.json()["commit"]


async def _preview(client: AsyncClient, headers: dict) -> dict:
    res = await client.get("/api/v1/git-sync/restore/preview", headers=headers)
    assert res.status_code == 200, res.text
    return res.json()


async def _restore(client: AsyncClient, headers: dict, commit: str, **body) -> dict:
    res = await client.post("/api/v1/git-sync/restore", json={"commit": commit, **body}, headers=headers)
    assert res.status_code == 200, res.text
    return res.json()


ALL_GIT = {c: "git" for c in ("diagrams", "racks", "styles", "documents", "history", "inventory", "media", "settings")}


async def _wipe(db: AsyncSession) -> None:
    for table in reversed(Base.metadata.sorted_tables):
        await db.execute(table.delete())
    await db.execute(text("DELETE FROM documents_fts"))
    await db.commit()
    db.expire_all()


async def _tree(db: AsyncSession) -> dict[str, bytes]:
    """What a sync would push now, read fresh from the database."""
    db.expire_all()
    docs, diagrams, extras = await git_sync_route._collect(db)
    media = git_sync_route._read_media(media_refs(docs, diagrams, extras))
    return build_tree(docs, diagrams, media, extras)


async def _seed_full(client: AsyncClient, headers: dict, db: AsyncSession) -> dict[str, str]:
    """A network canvas with a device node and an edge, a rack, documents with history, settings."""
    lan = (await client.post("/api/v1/designs", json={"name": "Home LAN", "design_type": "network"},
                             headers=headers)).json()["id"]
    nas, router = str(uuid.uuid4()), str(uuid.uuid4())
    nodes = [
        {"id": nas, "type": "server", "label": "nas", "ip": "10.0.0.5", "pos_x": 10, "pos_y": 20,
         "services": [{"port": 22, "protocol": "tcp", "service_name": "ssh"}]},
        {"id": router, "type": "router", "label": "router", "ip": "10.0.0.1", "pos_x": 0, "pos_y": 0},
    ]
    edges = [{"id": "e1", "source": router, "target": nas, "type": "ethernet"}]
    res = await client.post("/api/v1/canvas/save", json={
        "design_id": lan, "nodes": nodes, "edges": edges,
        "viewport": {"x": 1, "y": 2, "zoom": 1, "theme_id": "nord"}, "custom_style": {"edges": "thin"},
    }, headers=headers)
    assert res.status_code == 200, res.text
    rack = (await client.post("/api/v1/designs", json={"name": "Rack Room", "design_type": "rack"},
                              headers=headers)).json()["id"]
    res = await client.post("/api/v1/racks/save", json={
        "design_id": rack, "racks": [{"id": "rack-1", "name": "Main", "u_height": 12}],
        "devices": [{"id": "m1", "rack_id": "rack-1", "label": "patch", "u_start": 2}],
        "cables": [], "viewport": {"x": 0, "y": 0, "zoom": 1},
    }, headers=headers)
    assert res.status_code == 200, res.text

    media_dir = settings.media_dir()
    media_dir.mkdir(parents=True, exist_ok=True)
    (media_dir / MEDIA_NAME).write_bytes(b"\x89PNG")
    doc = (await client.post("/api/v1/documents", json={"title": "VLAN plan", "body": "# VLANs\n"},
                             headers=headers)).json()
    res = await client.patch(f"/api/v1/documents/{doc['id']}",
                             json={"body": f"# VLANs\n![map](/api/v1/media/{MEDIA_NAME})\n"}, headers=headers)
    assert res.status_code == 200, res.text
    settings.override_path().write_text(json.dumps({"status_checker_interval": 90}))
    return {"lan": lan, "rack": rack, "nas": nas, "doc": doc["id"]}


class TestRestoreRoutes:
    async def test_preview_requires_auth(self, client: AsyncClient):
        assert (await client.get("/api/v1/git-sync/restore/preview")).status_code == 401
        assert (await client.post("/api/v1/git-sync/restore", json={"commit": "x"})).status_code == 401

    async def test_not_configured_is_a_400(self, client: AsyncClient, headers, monkeypatch):
        monkeypatch.setattr(settings, "git_sync_repo_url", "")
        assert (await client.get("/api/v1/git-sync/restore/preview", headers=headers)).status_code == 400

    async def test_an_empty_remote_has_nothing_to_restore(self, client: AsyncClient, headers, instance):
        res = await client.get("/api/v1/git-sync/restore/preview", headers=headers)
        assert res.status_code == 404
        assert "Nothing to restore" in res.json()["detail"]

    async def test_busy_while_a_sync_runs(self, client: AsyncClient, headers, instance):
        async with git_sync_route._lock:
            assert (await client.get("/api/v1/git-sync/restore/preview", headers=headers)).status_code == 409
            res = await client.post("/api/v1/git-sync/restore", json={"commit": "x"}, headers=headers)
            assert res.status_code == 409

    async def test_a_backup_that_moved_since_the_preview_is_refused(
        self, client: AsyncClient, headers, instance, db_session
    ):
        await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        res = await client.post("/api/v1/git-sync/restore", json={"commit": "0" * 40}, headers=headers)
        assert res.status_code == 409
        assert "preview it again" in res.json()["detail"]

    async def test_right_after_a_sync_everything_is_unchanged(
        self, client: AsyncClient, headers, instance, db_session
    ):
        await _seed_full(client, headers, db_session)
        commit = await _sync(client, headers)
        preview = await _preview(client, headers)
        assert preview["commit"] == commit
        assert preview["mode"] == "merge"
        assert preview["missing"] == []
        for category, data in preview["categories"].items():
            assert set(data["counts"]) == {"git_only", "local_only", "changed", "unchanged"}
            assert all(item["status"] == "unchanged" for item in data["items"]), category

    async def test_round_trip_into_an_empty_instance(self, client: AsyncClient, headers, instance, db_session):
        await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        before = await _tree(db_session)

        await _wipe(db_session)
        (settings.media_dir() / MEDIA_NAME).unlink()
        settings.override_path().unlink()
        preview = await _preview(client, headers)
        assert preview["mode"] == "empty"

        result = await _restore(client, headers, preview["commit"], decisions=ALL_GIT)
        assert Path(result["backup_path"]).is_file()
        assert result["skipped"] == []
        assert result["applied"][MEDIA] == 1
        assert (settings.media_dir() / MEDIA_NAME).read_bytes() == b"\x89PNG"
        assert json.loads(settings.override_path().read_text()) == {"status_checker_interval": 90}
        assert settings.status_checker_interval == 90
        after = await _tree(db_session)
        assert [p for p in before if after.get(p) != before[p]] == []
        assert after.keys() == before.keys()
        # And the instance now matches its backup.
        preview = await _preview(client, headers)
        assert all(i["status"] == "unchanged" for c in preview["categories"].values() for i in c["items"])

    async def test_a_failed_restore_writes_no_media(
        self, client: AsyncClient, headers, instance, db_session, monkeypatch
    ):
        await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        (settings.media_dir() / MEDIA_NAME).unlink()
        preview = await _preview(client, headers)

        async def boom(*_args, **_kwargs):
            raise RuntimeError("disk on fire")

        monkeypatch.setattr(git_sync_route, "apply", boom)
        res = await client.post("/api/v1/git-sync/restore", json={"commit": preview["commit"], "decisions": ALL_GIT},
                                headers=headers)
        assert res.status_code == 500
        assert "rolled back" in res.json()["detail"]
        assert not (settings.media_dir() / MEDIA_NAME).exists()

    async def test_media_count_is_what_was_written(
        self, client: AsyncClient, headers, instance, db_session, monkeypatch
    ):
        await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        media = settings.media_dir() / MEDIA_NAME
        media.unlink()
        preview = await _preview(client, headers)
        assert preview["categories"][MEDIA]["counts"]["git_only"] == 1

        # The file comes back after the restore compared, before it writes: nothing to write.
        backup = git_sync_route.backup_database

        def backup_then_upload(*args):
            media.write_bytes(b"local")
            return backup(*args)

        monkeypatch.setattr(git_sync_route, "backup_database", backup_then_upload)

        result = await _restore(client, headers, preview["commit"], decisions={MEDIA: "git"})
        assert MEDIA not in result["applied"]
        assert media.read_bytes() == b"local"

    async def test_a_restored_canvas_keeps_its_device_links_and_view(
        self, client: AsyncClient, headers, instance, db_session
    ):
        ids = await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        await _wipe(db_session)
        await _restore(client, headers, (await _preview(client, headers))["commit"], decisions=ALL_GIT)
        node = await db_session.get(Node, ids["nas"])
        assert node.device_id
        device = await db_session.get(InventoryDevice, node.device_id)
        assert device.ip == "10.0.0.5"
        assert node.display_view["services"]

    async def test_keep_local_leaves_a_changed_document_alone(
        self, client: AsyncClient, headers, instance, db_session
    ):
        ids = await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        await client.patch(f"/api/v1/documents/{ids['doc']}", json={"body": "local edit\n"}, headers=headers)
        preview = await _preview(client, headers)
        assert {i["id"]: i["status"] for i in preview["categories"]["documents"]["items"]}[ids["doc"]] == "changed"
        await _restore(client, headers, preview["commit"], decisions={"documents": "local"})
        db_session.expire_all()
        assert (await db_session.get(Document, ids["doc"])).body == "local edit\n"

    async def test_use_git_restores_a_document_and_keeps_the_replaced_body(
        self, client: AsyncClient, headers, instance, db_session
    ):
        ids = await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        await client.patch(f"/api/v1/documents/{ids['doc']}", json={"body": "local edit\n"}, headers=headers)
        preview = await _preview(client, headers)
        result = await _restore(client, headers, preview["commit"], decisions={"documents": "git"})
        assert result["applied"]["documents"] == 1
        db_session.expire_all()
        assert (await db_session.get(Document, ids["doc"])).body.startswith("# VLANs\n")
        revisions = (await db_session.execute(
            select(DocumentRevision).where(DocumentRevision.document_id == ids["doc"],
                                           DocumentRevision.reason == "restore")
        )).scalars().all()
        assert [r.body for r in revisions] == ["local edit\n"]

    async def test_an_override_keeps_one_item_local(self, client: AsyncClient, headers, instance, db_session):
        ids = await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        await client.patch(f"/api/v1/documents/{ids['doc']}", json={"body": "local edit\n"}, headers=headers)
        preview = await _preview(client, headers)
        await _restore(client, headers, preview["commit"], decisions={"documents": "git"},
                       overrides={"documents": {ids["doc"]: "local"}})
        db_session.expire_all()
        assert (await db_session.get(Document, ids["doc"])).body == "local edit\n"

    async def test_local_only_items_are_kept_unless_pruned(
        self, client: AsyncClient, headers, instance, db_session
    ):
        await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        extra = (await client.post("/api/v1/documents", json={"title": "Scratch", "body": "x\n"},
                                   headers=headers)).json()["id"]
        preview = await _preview(client, headers)
        await _restore(client, headers, preview["commit"], decisions={"documents": "git"})
        db_session.expire_all()
        assert await db_session.get(Document, extra) is not None

        result = await _restore(client, headers, preview["commit"], decisions={"documents": "git"},
                                prune_local_only=True)
        assert result["removed"]["documents"] == 1
        db_session.expire_all()
        assert await db_session.get(Document, extra) is None

    async def test_a_pruned_diagram_takes_its_rows_and_orphans_its_documents(
        self, client: AsyncClient, headers, instance, db_session
    ):
        await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        extra = (await client.post("/api/v1/designs", json={"name": "Scratch", "design_type": "network"},
                                   headers=headers)).json()["id"]
        node = {"id": str(uuid.uuid4()), "type": "text", "label": "note", "pos_x": 0, "pos_y": 0}
        await client.post("/api/v1/canvas/save", json={"design_id": extra, "nodes": [node], "edges": [],
                                                       "viewport": {}}, headers=headers)
        db_session.add(Document(id="dd", kind="design", title="About", slug="about", design_id=extra, body=""))
        await db_session.commit()
        preview = await _preview(client, headers)
        await _restore(client, headers, preview["commit"], decisions={"diagrams": "git"}, prune_local_only=True)
        db_session.expire_all()
        assert await db_session.get(Design, extra) is None
        assert await db_session.get(Node, node["id"]) is None
        assert (await db_session.get(Document, "dd")).design_id is None

    async def test_dangling_references_are_cleared(self, client: AsyncClient, headers, instance, db_session):
        ids = await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        node = await db_session.get(Node, ids["nas"])
        node.device_id = "ghost"
        await db_session.commit()
        preview = await _preview(client, headers)
        result = await _restore(client, headers, preview["commit"], decisions={})
        assert result["relinked"] >= 1
        db_session.expire_all()
        assert (await db_session.get(Node, ids["nas"])).device_id is None

    async def test_a_masked_password_keeps_the_local_one(
        self, client: AsyncClient, headers, instance, db_session, monkeypatch
    ):
        monkeypatch.setattr(settings, "git_sync_mask_passwords", True)
        db_session.add(InventoryDevice(id="cam", label="cam", status="approved",
                                       check_target="http://admin:hunter2@10.0.0.9/", notes="v1"))  # trufflehog:ignore
        await db_session.commit()
        await _sync(client, headers)
        preview = await _preview(client, headers)
        assert preview["redactions"] == ["url-passwords"]
        assert any("masked" in w for w in preview["warnings"])
        # Masked on both sides: an untouched device compares equal.
        assert {i["id"]: i["status"] for i in preview["categories"]["inventory"]["items"]}["cam"] == "unchanged"

        device = await db_session.get(InventoryDevice, "cam")
        device.notes = "v2"
        await db_session.commit()
        await _restore(client, headers, (await _preview(client, headers))["commit"], decisions={"inventory": "git"})
        db_session.expire_all()
        device = await db_session.get(InventoryDevice, "cam")
        assert device.notes == "v1"
        assert device.check_target == "http://admin:hunter2@10.0.0.9/"  # trufflehog:ignore

    async def test_an_ieee_clash_is_skipped_with_a_warning(
        self, client: AsyncClient, headers, instance, db_session
    ):
        db_session.add(InventoryDevice(id="plug", label="plug", ieee_address="0xA", status="approved"))
        await db_session.commit()
        await _sync(client, headers)
        await _wipe(db_session)
        db_session.add(InventoryDevice(id="other", label="other", ieee_address="0xA", status="approved"))
        await db_session.commit()
        preview = await _preview(client, headers)
        assert any("IEEE" in w for w in preview["warnings"])
        result = await _restore(client, headers, preview["commit"], decisions={"inventory": "git"})
        assert any("IEEE" in s for s in result["skipped"])
        db_session.expire_all()
        assert await db_session.get(InventoryDevice, "plug") is None

    async def test_settings_merge_over_the_local_file(self, client: AsyncClient, headers, instance, db_session):
        await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        settings.override_path().write_text(json.dumps({"status_checker_interval": 30, "scanner_ranges": ["x"]}))
        preview = await _preview(client, headers)
        await _restore(client, headers, preview["commit"], decisions={"settings": "git"})
        assert json.loads(settings.override_path().read_text()) == {
            "status_checker_interval": 90, "scanner_ranges": ["x"],
        }

    async def test_history_is_restored(self, client: AsyncClient, headers, instance, db_session):
        ids = await _seed_full(client, headers, db_session)
        await _sync(client, headers)
        await db_session.execute(text("DELETE FROM document_revisions"))
        await db_session.commit()
        preview = await _preview(client, headers)
        assert {i["id"]: i["status"] for i in preview["categories"]["history"]["items"]}[ids["doc"]] == "git_only"
        await _restore(client, headers, preview["commit"], decisions={"history": "git"})
        rows = (await db_session.execute(
            select(DocumentRevision).where(DocumentRevision.document_id == ids["doc"])
        )).scalars().all()
        assert [r.body for r in rows] == ["# VLANs\n"]

    async def test_an_old_backup_rebuilds_the_devices_from_the_canvas(
        self, client: AsyncClient, headers, instance, db_session, tmp_path
    ):
        node = {"id": "n1", "type": "server", "label": "nas", "device_id": "inv-9", "ip": "10.0.0.7",
                "hostname": "nas.lan", "services": [], "properties": [], "pos_x": 0, "pos_y": 0}
        diagram = _diagram("g1", "Lan", state={"nodes": [node], "edges": [], "viewport": {"x": 0, "y": 0, "zoom": 1}})
        # No extras: what a sync made before the inventory was backed up.
        _push(tmp_path, instance, build_tree([_doc("p1", "Notes", body="# Notes\n")], [diagram]))
        preview = await _preview(client, headers)
        assert set(preview["missing"]) == {"history", "inventory", "settings"}
        assert any("older version" in w for w in preview["warnings"])
        result = await _restore(client, headers, preview["commit"], decisions=ALL_GIT)
        assert result["skipped"] == []
        device = await db_session.get(InventoryDevice, "inv-9")
        assert (device.ip, device.hostname, device.status) == ("10.0.0.7", "nas.lan", "approved")
        doc = await db_session.get(Document, "p1")
        assert (doc.title, doc.slug, doc.body) == ("Notes", "notes", "# Notes\n")


# ── Legend ────────────────────────────────────────────────────────────────────

LEGEND = {
    "title": "Key",
    "auto": True,
    "columns": 3,
    "entries": [
        {"kind": "node", "type": "server", "label": "Hypervisors"},
        {"kind": "edge", "type": "wifi", "hidden": True},
        {"kind": "edge", "type": "fibre", "pinned": True},
    ],
    "layout": [["node:server", "edge:fibre"], [], ["node:router"]],
}


async def _seed_legend(client: AsyncClient, headers: dict, legend: dict = LEGEND) -> tuple[str, str]:
    """A network canvas with a device node and a configured, resized legend."""
    design = (await client.post("/api/v1/designs", json={"name": "Keyed LAN", "design_type": "network"},
                                headers=headers)).json()["id"]
    legend_id = str(uuid.uuid4())
    nodes = [
        {"id": str(uuid.uuid4()), "type": "server", "label": "srv", "ip": "10.0.0.9", "pos_x": 0, "pos_y": 0},
        {"id": legend_id, "type": "legend", "label": "Key", "pos_x": 400, "pos_y": 50,
         "width": 520, "height": 180, "legend": legend},
    ]
    res = await client.post("/api/v1/canvas/save", json={
        "design_id": design, "nodes": nodes, "edges": [], "viewport": {"x": 0, "y": 0, "zoom": 1},
    }, headers=headers)
    assert res.status_code == 200, res.text
    return design, legend_id


def _stored_legend(node: dict) -> dict:
    """The legend settings as the API reports them, defaults included."""
    return {k: node["legend"][k] for k in ("title", "auto", "columns", "layout")} | {
        "entries": [{k: v for k, v in e.items() if v not in (None, False)} for e in node["legend"]["entries"]],
    }


class TestLegendBackup:
    async def test_the_backup_carries_a_legend_and_its_settings(
        self, client: AsyncClient, headers, instance, db_session
    ):
        _, legend_id = await _seed_legend(client, headers)
        await _sync(client, headers)

        tree = await _tree(db_session)
        canvas = next(json.loads(body) for path, body in tree.items()
                      if path.endswith("canvas.json") and legend_id.encode() in body)
        node = next(n for n in canvas["nodes"] if n["id"] == legend_id)
        assert node["type"] == "legend"
        assert (node["width"], node["height"], node["pos_x"], node["pos_y"]) == (520, 180, 400, 50)
        assert _stored_legend(node) == LEGEND
        # A legend is furniture: the backup links it to no inventory row.
        assert node["device_id"] is None

    async def test_a_wiped_instance_gets_its_legend_back(
        self, client: AsyncClient, headers, instance, db_session
    ):
        design, legend_id = await _seed_legend(client, headers)
        await _sync(client, headers)

        await _wipe(db_session)
        result = await _restore(client, headers, (await _preview(client, headers))["commit"], decisions=ALL_GIT)
        assert result["skipped"] == []

        nodes = (await client.get(f"/api/v1/canvas?design_id={design}", headers=headers)).json()["nodes"]
        node = next(n for n in nodes if n["id"] == legend_id)
        assert node["type"] == "legend"
        assert (node["width"], node["height"]) == (520, 180)
        assert _stored_legend(node) == LEGEND
        assert node["device_id"] is None
        # Restored furniture mints no inventory row of its own.
        labels = (await db_session.execute(select(InventoryDevice.label))).scalars().all()
        assert "Key" not in labels
        # And the instance matches its backup again.
        preview = await _preview(client, headers)
        assert all(i["status"] == "unchanged" for c in preview["categories"].values() for i in c["items"])

    async def test_a_legend_edited_since_the_backup_is_put_back_from_git(
        self, client: AsyncClient, headers, instance, db_session
    ):
        design, legend_id = await _seed_legend(client, headers)
        await _sync(client, headers)

        edited = {"title": "Edited", "columns": 1}
        nodes = (await client.get(f"/api/v1/canvas?design_id={design}", headers=headers)).json()["nodes"]
        for n in nodes:
            if n["id"] == legend_id:
                n["legend"] = edited
        res = await client.post("/api/v1/canvas/save", json={
            "design_id": design, "nodes": nodes, "edges": [], "viewport": {"x": 0, "y": 0, "zoom": 1},
        }, headers=headers)
        assert res.status_code == 200, res.text

        preview = await _preview(client, headers)
        statuses = {i["id"]: i["status"] for i in preview["categories"]["diagrams"]["items"]}
        assert statuses[design] == "changed"

        await _restore(client, headers, preview["commit"], decisions={"diagrams": "git"})
        nodes = (await client.get(f"/api/v1/canvas?design_id={design}", headers=headers)).json()["nodes"]
        assert _stored_legend(next(n for n in nodes if n["id"] == legend_id)) == LEGEND
