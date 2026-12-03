"""Documentation tools.

The documentation space (`documents`) is the homelab written down: one markdown
document per Device Inventory row, per canvas, per piece of canvas furniture,
plus a Library tree of free pages and folders. The body is the source of truth —
frontmatter and tags are derived from it — so every write here sends a body and
lets the backend re-derive the rest.

Reading is meant to be cheap: `search_documentation` is the entry point,
`list_documentation` returns summaries with no bodies, and only `read_document`
pays for a full body.
"""

from typing import Any
from urllib.parse import urlencode

from mcp.types import Tool

from .backend_client import backend, safe_id

# Kept in sync with DOCUMENT_KINDS (backend/app/services/doc_tree.py), which is
# itself the DocKind union in frontend/src/documentation/types.ts.
DOC_KINDS = ["device", "node", "design", "page", "folder"]

# Filters `GET /api/v1/documents` understands. Anything else in the args is a
# tool argument the backend has no query parameter for, and is dropped.
_LIST_FILTERS = ("kind", "parent_id", "device_id", "tag")

# Kept in sync with TEMPLATE_IDS (backend/app/services/doc_template.py).
# "device" is the only one that reads the live inventory facts; the rest are
# empty skeletons of headings.
DOC_TEMPLATES = [
    "device",
    "blank",
    "runbook",
    "service",
    "network",
    "incident",
    "procedure",
    "decision",
    "zone",
    "homepage",
]

# What the history records for anything written through this server. Not a tool
# argument: an AI client cannot sign its edits as a human's.
_MCP_REASON = "mcp"

# What a write answers with unless the caller sends return_body: enough to name
# and link the document, never the body the caller already holds.
_ACK_FIELDS = ("id", "slug", "title", "kind", "edited_at", "drifted")

# Derived from the body's `---` block; read_document drops them unless asked.
_DERIVED_META = ("frontmatter", "tags")

_RETURN_BODY = {
    "type": "boolean",
    "default": False,
    "description": "Answer with the whole document, body included, instead of the short acknowledgement.",
}


def _ack(doc: dict, return_body: Any) -> dict:
    if return_body is True:
        return doc
    return {k: doc[k] for k in _ACK_FIELDS if k in doc}


def _preview(text: str, limit: int = 60) -> str:
    return text if len(text) <= limit else text[:limit] + "…"


def _apply_edits(body: str, edits: Any) -> str:
    """Apply exact find/replace edits in order, or raise without applying any.

    Each `old` is matched against the body as the edits before it left it, and
    must occur exactly once: an ambiguous anchor would edit a line the caller
    never looked at.
    """
    if not isinstance(edits, list) or not edits:
        raise ValueError("edits must be a non-empty list of {old, new} objects")
    for i, edit in enumerate(edits):
        if not isinstance(edit, dict):
            raise ValueError(f"edits[{i}] must be an object with 'old' and 'new'")
        old, new = edit.get("old"), edit.get("new")
        if not isinstance(old, str) or not old:
            raise ValueError(f"edits[{i}].old must be a non-empty string")
        if not isinstance(new, str):
            raise ValueError(f"edits[{i}].new must be a string (empty to delete)")
        if old == new:
            raise ValueError(f"edits[{i}] changes nothing: old and new are identical")
        count = body.count(old)
        if count != 1:
            found = "not found" if count == 0 else f"found {count} times"
            raise ValueError(
                f"edits[{i}].old {found} in the document: {_preview(old)!r}. "
                "It must match exactly once — include more surrounding text. Nothing was applied."
            )
        body = body.replace(old, new, 1)
    return body

DOC_TOOLS = [
    Tool(name="search_documentation", description="Full-text search across every document, returning a snippet per hit. The first thing to call when the question is 'what do we know about X' — cheaper than listing and reading documents. `engine` is 'fts5', or 'like' on a SQLite build without FTS5, where snippets are unhighlighted.", inputSchema={
        "type": "object",
        "required": ["q"],
        "properties": {
            "q": {"type": "string", "description": "Query text. With engine fts5: words are prefix-matched (`back` finds `backup`) and ANDed; uppercase OR / AND / NOT combine them; \"quoted phrase\" matches exact word order. Parentheses and NEAR are not supported. With engine like, the whole query is one literal substring, so search one term at a time there."},
            "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 25},
        },
    }),
    Tool(name="list_documentation", description="List documents as summaries — id, kind, title, tags, frontmatter, drift and review dates, never a body. Use it to find what exists; call read_document for the text.", inputSchema={
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": DOC_KINDS, "description": "'device'/'node'/'design' describe one thing elsewhere in the app; 'page'/'folder' live in the Library tree."},
            "parent_id": {"type": "string", "description": "Library children of this folder."},
            "device_id": {"type": "string", "description": "The document describing this inventory device."},
            "tag": {"type": "string", "description": "Documents carrying this frontmatter tag."},
            "orphaned": {"type": "boolean", "description": "Only device/node/design documents whose subject was deleted. Such documents keep their body but nothing links to them any more; review them, then delete_document the ones that are stale."},
        },
    }),
    Tool(name="read_document", description="One document in full: its markdown body and the facts snapshot it was written against. The frontmatter is the `---` block at the top of the body; the parsed copy and the tags derived from it are left out unless include_meta is true.", inputSchema={
        "type": "object",
        "required": ["id"],
        "properties": {
            "id": {"type": "string", "description": "Document id. Call search_documentation or list_documentation to discover ids."},
            "include_meta": {"type": "boolean", "default": False, "description": "Also return the parsed `frontmatter` object and `tags`, which repeat what the body's `---` block already says."},
        },
    }),
    Tool(name="list_document_revisions", description="The edit history of one document, newest first: who caused each revision ('edit' a human in the editor, 'mcp' an AI client, 'restore', 'regenerate', 'scaffold', 'migrate') and how big the body was. Bodies are not included — read_document_revision fetches one.", inputSchema={
        "type": "object",
        "required": ["document_id"],
        "properties": {"document_id": {"type": "string"}},
    }),
    Tool(name="read_document_revision", description="The body a document had at one point in its history. Pair it with read_document to see what an edit changed.", inputSchema={
        "type": "object",
        "required": ["revision_id"],
        "properties": {"revision_id": {"type": "string", "description": "Revision id, from list_document_revisions."}},
    }),
    Tool(name="document_backlinks", description="The documents linking to this one with [[wiki links]], and the line each link sits on. Inverted server-side, so it finds links a document does not know it has received.", inputSchema={
        "type": "object",
        "required": ["document_id"],
        "properties": {"document_id": {"type": "string"}},
    }),
    Tool(name="create_document", description="Write a new document. Send a body to write it outright, or a template_id to scaffold one from headings. A device/node/design document must name the thing it describes; a page or folder may name a parent folder.", inputSchema={
        "type": "object",
        "required": ["title"],
        "properties": {
            "title": {"type": "string"},
            "kind": {"type": "string", "enum": DOC_KINDS, "default": "page"},
            "body": {"type": "string", "description": "Markdown, optionally opening with a `---` frontmatter block. Wins over template_id."},
            "icon": {"type": "string"},
            "parent_id": {"type": "string", "description": "Library folder this page or folder is filed under."},
            "device_id": {"type": "string", "description": "Inventory device this document describes (kind 'device')."},
            "node_id": {"type": "string", "description": "Canvas node this document describes (kind 'node')."},
            "design_id": {"type": "string", "description": "Canvas this document describes (kind 'design')."},
            "template_id": {"type": "string", "enum": DOC_TEMPLATES, "description": "Scaffold the body from this template when no body is sent. 'device' is implied for a device document and is the only one that reads the live facts."},
            "return_body": _RETURN_BODY,
        },
    }),
    Tool(name="edit_document", description="Change part of a document's body with exact find/replace edits, without sending the whole body. Each `old` must occur exactly once in the body as the edits before it left it; if any edit fails, none is applied. The previous body is snapshotted into the history as an AI edit, as with update_document. Prefer this to update_document for any change smaller than a rewrite.", inputSchema={
        "type": "object",
        "required": ["id", "edits"],
        "properties": {
            "id": {"type": "string"},
            "edits": {
                "type": "array",
                "minItems": 1,
                "description": "Applied in order.",
                "items": {
                    "type": "object",
                    "required": ["old", "new"],
                    "properties": {
                        "old": {"type": "string", "description": "Exact text to replace, unique in the body. Include surrounding text to make it unique."},
                        "new": {"type": "string", "description": "Replacement text; empty deletes `old`."},
                    },
                },
            },
            "return_body": _RETURN_BODY,
        },
    }),
    Tool(name="update_document", description="Edit a document's fields, or replace its whole body. Only the fields sent are applied. For a change to part of the body, use edit_document instead. Changing the body snapshots the previous one into the history first, tagged as an AI edit, so nothing written here is lost and a human can restore what was there before.", inputSchema={
        "type": "object",
        "required": ["id"],
        "properties": {
            "id": {"type": "string"},
            "body": {"type": "string", "description": "The full replacement body — not a patch. Read the document first and send it back edited, or the rest of it is dropped. To change a few lines, edit_document is cheaper."},
            "title": {"type": "string", "description": "Renames the document. A `title:` in the body's frontmatter does the same and is the way the UI does it."},
            "icon": {"type": "string"},
            "parent_id": {"type": "string", "description": "Refile a page or folder under another folder."},
            "sort_order": {"type": "integer"},
            "starred": {"type": "boolean"},
            "reviewed": {"type": "boolean", "description": "Records 'I have re-read this and it is still true' at the server's clock."},
            "resync_facts": {"type": "boolean", "description": "Accept the device's current facts as documented, clearing the drift banner without touching the body."},
            "return_body": _RETURN_BODY,
        },
    }),
    Tool(name="restore_document_revision", description="Put an earlier body back. The body being replaced becomes history too, so a restore is itself undoable.", inputSchema={
        "type": "object",
        "required": ["document_id", "revision_id"],
        "properties": {
            "document_id": {"type": "string"},
            "revision_id": {"type": "string", "description": "From list_document_revisions."},
        },
    }),
    Tool(name="delete_document", description="Delete a document for good. Its whole revision history goes with it, so this cannot be undone — not by restore_document_revision, not from the UI. A document with Library children is refused unless recursive is true, and then every descendant is deleted too. Read it first, and prefer update_document when the text is only out of date.", inputSchema={
        "type": "object",
        "required": ["id"],
        "properties": {
            "id": {"type": "string", "description": "Document id. Call search_documentation or list_documentation to discover ids."},
            "recursive": {"type": "boolean", "default": False, "description": "Also delete every page and folder filed under this one. Without it, a document with children is refused."},
        },
    }),
]

DOC_TOOL_NAMES = {tool.name for tool in DOC_TOOLS}


async def dispatch_document(name: str, args: dict) -> Any:
    if name == "search_documentation":
        query: dict[str, Any] = {"q": args["q"]}
        if args.get("limit"):
            query["limit"] = args["limit"]
        return await backend.get(f"/api/v1/documents/search?{urlencode(query)}")

    if name == "list_documentation":
        filters = {k: args[k] for k in _LIST_FILTERS if args.get(k)}
        if args.get("orphaned") is True:
            filters["orphaned"] = "true"
        path = "/api/v1/documents"
        if filters:
            path += f"?{urlencode(filters)}"
        return await backend.get(path)

    if name == "read_document":
        doc = await backend.get(f"/api/v1/documents/{safe_id(args['id'], field='document id')}")
        if args.get("include_meta") is True:
            return doc
        # Both are parsed from the body's frontmatter block, which the body
        # already carries verbatim: one copy is enough.
        return {k: v for k, v in doc.items() if k not in _DERIVED_META}

    if name == "list_document_revisions":
        return await backend.get(f"/api/v1/documents/{safe_id(args['document_id'], field='document id')}/revisions")

    if name == "read_document_revision":
        return await backend.get(f"/api/v1/documents/revisions/{safe_id(args['revision_id'], field='revision id')}")

    if name == "document_backlinks":
        return await backend.get(f"/api/v1/documents/{safe_id(args['document_id'], field='document id')}/backlinks")

    if name == "create_document":
        payload = {k: v for k, v in args.items() if k != "return_body"}
        return _ack(await backend.post("/api/v1/documents", payload), args.get("return_body"))

    if name == "edit_document":
        doc_id = safe_id(args["id"], field="document id")
        current = await backend.get(f"/api/v1/documents/{doc_id}")
        edited = _apply_edits(current.get("body") or "", args.get("edits"))
        result = await backend.patch(
            f"/api/v1/documents/{doc_id}", {"body": edited, "revision_reason": _MCP_REASON}
        )
        ack = _ack(result, args.get("return_body"))
        ack["edits_applied"] = len(args["edits"])
        return ack

    if name == "update_document":
        body = {k: v for k, v in args.items() if k not in ("id", "revision_reason", "return_body")}
        # Every body this server writes is attributed to it, whatever the
        # client asked for. The backend ignores the reason when the body is
        # unchanged, so a starred flag still snapshots nothing.
        body["revision_reason"] = _MCP_REASON
        result = await backend.patch(f"/api/v1/documents/{safe_id(args['id'], field='document id')}", body)
        return _ack(result, args.get("return_body"))

    if name == "restore_document_revision":
        path = f"/api/v1/documents/{safe_id(args['document_id'], field='document id')}/revisions/{safe_id(args['revision_id'], field='revision id')}/restore"
        return await backend.post(path, {})

    if name == "delete_document":
        doc_id = safe_id(args["id"], field="document id")
        recursive = args.get("recursive") is True
        # The route deletes the whole subtree; an AI caller has to ask for that
        # by name rather than get it as the side effect of deleting one page.
        if not recursive:
            children = await backend.get(f"/api/v1/documents?{urlencode({'parent_id': doc_id})}")
            if children:
                titles = ", ".join(str(c.get("title")) for c in children[:5])
                more = f" and {len(children) - 5} more" if len(children) > 5 else ""
                raise ValueError(
                    f"Document {doc_id} has {len(children)} child document(s) ({titles}{more}). "
                    "Move or delete them first, or pass recursive: true to delete the whole subtree."
                )
        await backend.delete(f"/api/v1/documents/{doc_id}")
        return {"deleted": doc_id, "recursive": recursive, "revisions_deleted": True}

    raise ValueError(f"Unknown documentation tool: {name}")
