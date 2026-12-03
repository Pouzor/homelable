import pytest
from unittest.mock import AsyncMock, patch

from app.documents import DOC_TOOL_NAMES, DOC_TOOLS, dispatch_document


@pytest.fixture
def mock_backend():
    with patch("app.documents.backend") as m:
        m.get = AsyncMock(return_value={})
        m.post = AsyncMock(return_value={"id": "doc-1"})
        m.patch = AsyncMock(return_value={"id": "doc-1"})
        m.delete = AsyncMock(return_value={})
        yield m


def _path(mock) -> str:
    return mock.get.call_args[0][0]


# ── search / list ───────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_search_sends_the_query(mock_backend):
    mock_backend.get.return_value = {"engine": "fts5", "hits": []}
    result = await dispatch_document("search_documentation", {"q": "nas backup"})
    assert _path(mock_backend) == "/api/v1/documents/search?q=nas+backup"
    assert result == {"engine": "fts5", "hits": []}


@pytest.mark.anyio
async def test_search_carries_the_limit(mock_backend):
    await dispatch_document("search_documentation", {"q": "vlan", "limit": 5})
    assert _path(mock_backend) == "/api/v1/documents/search?q=vlan&limit=5"


@pytest.mark.anyio
async def test_list_without_a_filter_asks_for_everything(mock_backend):
    await dispatch_document("list_documentation", {})
    assert _path(mock_backend) == "/api/v1/documents"


@pytest.mark.anyio
async def test_list_forwards_only_the_filters_the_backend_knows(mock_backend):
    await dispatch_document(
        "list_documentation", {"kind": "page", "device_id": "d1", "limit": 10}
    )
    assert _path(mock_backend) == "/api/v1/documents?kind=page&device_id=d1"


@pytest.mark.anyio
async def test_list_forwards_the_orphaned_filter(mock_backend):
    await dispatch_document("list_documentation", {"orphaned": True})
    assert _path(mock_backend) == "/api/v1/documents?orphaned=true"


@pytest.mark.anyio
async def test_list_drops_orphaned_false(mock_backend):
    await dispatch_document("list_documentation", {"orphaned": False})
    assert _path(mock_backend) == "/api/v1/documents"


# ── read ────────────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_read_document(mock_backend):
    await dispatch_document("read_document", {"id": "doc-1"})
    assert _path(mock_backend) == "/api/v1/documents/doc-1"


@pytest.mark.anyio
async def test_read_document_drops_the_parsed_frontmatter_and_tags(mock_backend):
    """The body already carries the frontmatter block; one copy is enough (#653)."""
    mock_backend.get.return_value = {
        "id": "doc-1",
        "body": "---\ntags: [nas]\n---\n# NAS\n",
        "frontmatter": {"tags": ["nas"]},
        "tags": ["nas"],
        "facts_snapshot": {"ip": "10.0.0.5"},
    }
    result = await dispatch_document("read_document", {"id": "doc-1"})
    assert result == {
        "id": "doc-1",
        "body": "---\ntags: [nas]\n---\n# NAS\n",
        "facts_snapshot": {"ip": "10.0.0.5"},
    }


@pytest.mark.anyio
async def test_read_document_include_meta_keeps_everything(mock_backend):
    doc = {"id": "doc-1", "body": "# NAS", "frontmatter": {}, "tags": []}
    mock_backend.get.return_value = dict(doc)
    result = await dispatch_document("read_document", {"id": "doc-1", "include_meta": True})
    assert result == doc


@pytest.mark.anyio
async def test_list_revisions(mock_backend):
    await dispatch_document("list_document_revisions", {"document_id": "doc-1"})
    assert _path(mock_backend) == "/api/v1/documents/doc-1/revisions"


@pytest.mark.anyio
async def test_read_revision_is_addressed_by_revision_id_alone(mock_backend):
    """The revision route hangs off /documents/revisions, not off the document."""
    await dispatch_document("read_document_revision", {"revision_id": "rev-1"})
    assert _path(mock_backend) == "/api/v1/documents/revisions/rev-1"


@pytest.mark.anyio
async def test_backlinks(mock_backend):
    await dispatch_document("document_backlinks", {"document_id": "doc-1"})
    assert _path(mock_backend) == "/api/v1/documents/doc-1/backlinks"


# ── write ───────────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_create_document_forwards_the_arguments(mock_backend):
    args = {"title": "VLAN plan", "kind": "page", "body": "# VLANs", "template_id": "network"}
    result = await dispatch_document("create_document", dict(args))
    mock_backend.post.assert_called_once_with("/api/v1/documents", args)
    assert result == {"id": "doc-1"}


@pytest.mark.anyio
async def test_update_document_sends_everything_but_the_id(mock_backend):
    await dispatch_document("update_document", {"id": "doc-1", "body": "new", "starred": True})
    path, body = mock_backend.patch.call_args[0]
    assert path == "/api/v1/documents/doc-1"
    assert body["body"] == "new"
    assert body["starred"] is True
    assert "id" not in body


@pytest.mark.anyio
async def test_an_edit_is_recorded_as_an_ai_edit(mock_backend):
    await dispatch_document("update_document", {"id": "doc-1", "body": "new"})
    _, body = mock_backend.patch.call_args[0]
    assert body["revision_reason"] == "mcp"


@pytest.mark.anyio
async def test_a_client_cannot_sign_its_edit_as_a_human(mock_backend):
    """The history has to be able to say an AI wrote this, whatever was asked."""
    await dispatch_document(
        "update_document", {"id": "doc-1", "body": "new", "revision_reason": "edit"}
    )
    _, body = mock_backend.patch.call_args[0]
    assert body["revision_reason"] == "mcp"


@pytest.mark.anyio
async def test_restore_posts_to_the_document_that_owns_the_revision(mock_backend):
    await dispatch_document(
        "restore_document_revision", {"document_id": "doc-1", "revision_id": "rev-1"}
    )
    mock_backend.post.assert_called_once_with(
        "/api/v1/documents/doc-1/revisions/rev-1/restore", {}
    )


# ── compact write replies (#653) ────────────────────────────────────────────

_FULL_DOC = {
    "id": "doc-1",
    "slug": "nas",
    "title": "NAS",
    "kind": "device",
    "edited_at": "2026-12-03T12:00:00Z",
    "drifted": False,
    "body": "x" * 10_000,
    "frontmatter": {"tags": ["storage"]},
    "tags": ["storage"],
    "facts_snapshot": {"ip": "10.0.0.5"},
}


@pytest.mark.anyio
async def test_update_document_answers_with_a_short_ack(mock_backend):
    mock_backend.patch.return_value = dict(_FULL_DOC)
    result = await dispatch_document("update_document", {"id": "doc-1", "body": "new"})
    assert result == {
        "id": "doc-1", "slug": "nas", "title": "NAS", "kind": "device",
        "edited_at": "2026-12-03T12:00:00Z", "drifted": False,
    }


@pytest.mark.anyio
async def test_update_document_return_body_gives_the_whole_document(mock_backend):
    mock_backend.patch.return_value = dict(_FULL_DOC)
    result = await dispatch_document(
        "update_document", {"id": "doc-1", "body": "new", "return_body": True}
    )
    assert result == _FULL_DOC
    _, body = mock_backend.patch.call_args[0]
    assert "return_body" not in body


@pytest.mark.anyio
async def test_create_document_answers_with_a_short_ack(mock_backend):
    mock_backend.post.return_value = dict(_FULL_DOC)
    result = await dispatch_document("create_document", {"title": "NAS", "return_body": False})
    assert "body" not in result and "facts_snapshot" not in result
    assert result["id"] == "doc-1"
    mock_backend.post.assert_called_once_with("/api/v1/documents", {"title": "NAS"})


@pytest.mark.anyio
async def test_create_document_return_body_gives_the_whole_document(mock_backend):
    mock_backend.post.return_value = dict(_FULL_DOC)
    result = await dispatch_document("create_document", {"title": "NAS", "return_body": True})
    assert result == _FULL_DOC


@pytest.mark.anyio
async def test_return_body_must_be_a_real_boolean(mock_backend):
    mock_backend.patch.return_value = dict(_FULL_DOC)
    result = await dispatch_document(
        "update_document", {"id": "doc-1", "starred": True, "return_body": "yes"}
    )
    assert "body" not in result


# ── edit_document (#654) ────────────────────────────────────────────────────

_BODY = "# NAS\n\nDisks: 4\n\n| date | change |\n|---|---|\n| 2026-11-30 | swap |\n"


def _doc(body: str = _BODY) -> dict:
    return {**_FULL_DOC, "body": body}


@pytest.mark.anyio
async def test_edit_document_applies_edits_and_patches_the_body(mock_backend):
    mock_backend.get.return_value = _doc()
    mock_backend.patch.return_value = dict(_FULL_DOC)
    result = await dispatch_document("edit_document", {
        "id": "doc-1",
        "edits": [
            {"old": "Disks: 4", "new": "Disks: 6"},
            {"old": "| 2026-11-30 | swap |", "new": "| 2026-11-30 | swap |\n| 2026-12-03 | add 2 |"},
        ],
    })
    assert _path(mock_backend) == "/api/v1/documents/doc-1"
    path, body = mock_backend.patch.call_args[0]
    assert path == "/api/v1/documents/doc-1"
    assert body == {
        "body": "# NAS\n\nDisks: 6\n\n| date | change |\n|---|---|\n"
                "| 2026-11-30 | swap |\n| 2026-12-03 | add 2 |\n",
        "revision_reason": "mcp",
    }
    assert result == {
        "id": "doc-1", "slug": "nas", "title": "NAS", "kind": "device",
        "edited_at": "2026-12-03T12:00:00Z", "drifted": False, "edits_applied": 2,
    }


@pytest.mark.anyio
async def test_edit_document_applies_edits_in_order(mock_backend):
    """A later edit sees what an earlier one wrote."""
    mock_backend.get.return_value = _doc("a")
    await dispatch_document("edit_document", {
        "id": "doc-1", "edits": [{"old": "a", "new": "b"}, {"old": "b", "new": "c"}],
    })
    _, body = mock_backend.patch.call_args[0]
    assert body["body"] == "c"


@pytest.mark.anyio
async def test_edit_document_empty_new_deletes(mock_backend):
    mock_backend.get.return_value = _doc()
    await dispatch_document("edit_document", {
        "id": "doc-1", "edits": [{"old": "Disks: 4\n\n", "new": ""}],
    })
    _, body = mock_backend.patch.call_args[0]
    assert "Disks" not in body["body"]


@pytest.mark.anyio
async def test_edit_document_refuses_a_missing_anchor_and_applies_nothing(mock_backend):
    mock_backend.get.return_value = _doc()
    with pytest.raises(ValueError, match=r"edits\[1\]\.old not found") as err:
        await dispatch_document("edit_document", {
            "id": "doc-1",
            "edits": [{"old": "Disks: 4", "new": "Disks: 6"}, {"old": "Fans: 2", "new": "Fans: 3"}],
        })
    assert "Nothing was applied" in str(err.value)
    mock_backend.patch.assert_not_called()


@pytest.mark.anyio
async def test_edit_document_refuses_an_ambiguous_anchor(mock_backend):
    mock_backend.get.return_value = _doc()
    with pytest.raises(ValueError, match=r"edits\[0\]\.old found 2 times"):
        await dispatch_document("edit_document", {
            "id": "doc-1", "edits": [{"old": "|---", "new": "|==="}],
        })
    mock_backend.patch.assert_not_called()


@pytest.mark.anyio
async def test_edit_document_counts_against_the_body_as_edited_so_far(mock_backend):
    """An earlier edit can make a later anchor ambiguous; that is refused too."""
    mock_backend.get.return_value = _doc("one two")
    with pytest.raises(ValueError, match=r"edits\[1\]\.old found 2 times"):
        await dispatch_document("edit_document", {
            "id": "doc-1",
            "edits": [{"old": "one", "new": "two"}, {"old": "two", "new": "three"}],
        })
    mock_backend.patch.assert_not_called()


@pytest.mark.anyio
async def test_edit_document_truncates_a_long_anchor_in_the_error(mock_backend):
    mock_backend.get.return_value = _doc()
    with pytest.raises(ValueError) as err:
        await dispatch_document("edit_document", {
            "id": "doc-1", "edits": [{"old": "z" * 500, "new": "y"}],
        })
    assert "z" * 61 not in str(err.value)


@pytest.mark.anyio
@pytest.mark.parametrize("edits, message", [
    ([], "non-empty list"),
    (None, "non-empty list"),
    ("Disks: 4", "non-empty list"),
    (["Disks: 4"], r"edits\[0\] must be an object"),
    ([{"old": "", "new": "x"}], r"edits\[0\]\.old must be a non-empty string"),
    ([{"new": "x"}], r"edits\[0\]\.old must be a non-empty string"),
    ([{"old": "Disks: 4"}], r"edits\[0\]\.new must be a string"),
    ([{"old": "Disks: 4", "new": "Disks: 4"}], r"edits\[0\] changes nothing"),
])
async def test_edit_document_refuses_malformed_edits(mock_backend, edits, message):
    mock_backend.get.return_value = _doc()
    with pytest.raises(ValueError, match=message):
        await dispatch_document("edit_document", {"id": "doc-1", "edits": edits})
    mock_backend.patch.assert_not_called()


@pytest.mark.anyio
async def test_edit_document_return_body_gives_the_whole_document(mock_backend):
    mock_backend.get.return_value = _doc()
    mock_backend.patch.return_value = dict(_FULL_DOC)
    result = await dispatch_document("edit_document", {
        "id": "doc-1", "edits": [{"old": "Disks: 4", "new": "Disks: 6"}], "return_body": True,
    })
    assert result["body"] == _FULL_DOC["body"]
    assert result["edits_applied"] == 1


@pytest.mark.anyio
async def test_edit_document_rejects_an_unsafe_id(mock_backend):
    with pytest.raises(ValueError):
        await dispatch_document("edit_document", {
            "id": "../settings", "edits": [{"old": "a", "new": "b"}],
        })
    mock_backend.get.assert_not_called()


def test_edit_document_is_a_plain_write():
    from app.annotations import annotation_for

    hints = annotation_for("edit_document")
    assert hints.readOnlyHint is False
    assert hints.destructiveHint is False


# ── delete ──────────────────────────────────────────────────────────────────


def test_delete_document_is_the_only_delete_tool_and_is_destructive():
    """Clients must ask before an agent destroys documentation."""
    from app.annotations import annotation_for

    assert [name for name in DOC_TOOL_NAMES if "delete" in name] == ["delete_document"]
    hints = annotation_for("delete_document")
    assert hints.destructiveHint is True
    assert hints.readOnlyHint is False


def test_delete_document_says_it_cannot_be_undone():
    tool = next(t for t in DOC_TOOLS if t.name == "delete_document")
    assert "cannot be undone" in tool.description


@pytest.mark.anyio
async def test_delete_a_leaf_document(mock_backend):
    mock_backend.get.return_value = []
    result = await dispatch_document("delete_document", {"id": "doc-1"})
    assert _path(mock_backend) == "/api/v1/documents?parent_id=doc-1"
    mock_backend.delete.assert_called_once_with("/api/v1/documents/doc-1")
    assert result == {"deleted": "doc-1", "recursive": False, "revisions_deleted": True}


@pytest.mark.anyio
async def test_delete_refuses_a_document_with_children(mock_backend):
    mock_backend.get.return_value = [{"id": f"c{i}", "title": f"Child {i}"} for i in range(7)]
    with pytest.raises(ValueError, match="7 child document") as err:
        await dispatch_document("delete_document", {"id": "folder-1"})
    assert "Child 0" in str(err.value)
    assert "and 2 more" in str(err.value)
    assert "recursive: true" in str(err.value)
    mock_backend.delete.assert_not_called()


@pytest.mark.anyio
async def test_delete_recursive_skips_the_child_check(mock_backend):
    result = await dispatch_document("delete_document", {"id": "folder-1", "recursive": True})
    mock_backend.get.assert_not_called()
    mock_backend.delete.assert_called_once_with("/api/v1/documents/folder-1")
    assert result["recursive"] is True


@pytest.mark.anyio
async def test_delete_recursive_must_be_a_real_boolean(mock_backend):
    """A truthy string from a sloppy client does not unlock the subtree delete."""
    mock_backend.get.return_value = [{"id": "c1", "title": "Child"}]
    with pytest.raises(ValueError, match="child document"):
        await dispatch_document("delete_document", {"id": "folder-1", "recursive": "yes"})
    mock_backend.delete.assert_not_called()


# ── wiring ──────────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_an_unknown_tool_is_refused():
    with pytest.raises(ValueError, match="Unknown documentation tool"):
        await dispatch_document("delete_everything", {})


def test_every_advertised_tool_dispatches():
    """A tool the server lists but cannot route is a dead entry in the client."""
    import inspect

    from app import documents

    source = inspect.getsource(documents.dispatch_document)
    for name in DOC_TOOL_NAMES:
        assert f'"{name}"' in source


def test_tool_names_are_unique():
    assert len({tool.name for tool in DOC_TOOLS}) == len(DOC_TOOLS)
