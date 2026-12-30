"""Keep a canvas :class:`Node` and its Device Inventory row in step.

The row owns what a device *is* (addresses, services, properties, notes,
hardware, check method); a node owns only how it is drawn on one canvas.
Nothing here commits — the caller owns the transaction.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Mapping
from datetime import datetime
from typing import Any

from sqlalchemy import func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import InventoryDevice, Node
from app.services.discovery_sources import add_source

logger = logging.getLogger(__name__)

# Canvas furniture: annotations, not hardware. These never get an inventory row.
FURNITURE_TYPES = frozenset({"group", "groupRect", "text", "legend"})

CANVAS_SOURCE = "canvas"

DEVICE_SCALARS = (
    "hostname",
    "ip",
    "mac",
    "os",
    "notes",
    "cpu_count",
    "cpu_model",
    "ram_gb",
    "disk_gb",
    "check_method",
    "check_target",
)


def is_furniture(node_type: str | None) -> bool:
    return (node_type or "") in FURNITURE_TYPES


def ip_tokens(ip: str | None) -> list[str]:
    """Split a comma-separated ``ip`` field; identity matching compares per address."""
    return [t.strip() for t in ip.split(",") if t.strip()] if ip else []


def _blank(value: Any) -> bool:
    return value is None or value == ""


def _same_ieee(left: str | None, right: str | None) -> bool:
    """IEEE addresses compare case-insensitively — the same radio either way."""
    if _blank(left) or _blank(right):
        return False
    return str(left).lower() == str(right).lower()


async def _ieee_owner(db: AsyncSession, ieee: str, *, other_than: str | None) -> InventoryDevice | None:
    """The row already holding ``ieee`` (a UNIQUE column), if it is not ``other_than``."""
    stmt = select(InventoryDevice).where(func.lower(InventoryDevice.ieee_address) == ieee.lower())
    if other_than is not None:
        # `id != NULL` matches nothing in SQL.
        stmt = stmt.where(InventoryDevice.id != other_than)
    return (await db.execute(stmt)).scalars().first()


async def _drop_taken_ieee(
    db: AsyncSession, facts: Mapping[str, Any], device: InventoryDevice | None
) -> Mapping[str, Any]:
    """``facts`` without an ``ieee_address`` another row already owns (writing it would raise)."""
    ieee = facts.get("ieee_address")
    if _blank(ieee) or (device is not None and _same_ieee(device.ieee_address, ieee)):
        return facts
    owner = await _ieee_owner(db, str(ieee), other_than=device.id if device else None)
    if owner is None:
        return facts
    logger.warning(
        "IEEE %s is already held by device %s — leaving it off %s",
        ieee, owner.id, device.id if device else "the new row",
    )
    return {k: v for k, v in facts.items() if k != "ieee_address"}


async def find_device_for(
    db: AsyncSession,
    *,
    ip: str | None,
    mac: str | None,
    ieee: str | None,
    skip_ieee_prefix: str | None = None,
) -> InventoryDevice | None:
    """Find the inventory row describing this host, or ``None``.

    Precedence is ieee > ip > mac, as everywhere a device is identified. Hidden
    rows are eligible: minting a second row would resurrect the duplicate the
    user hid. ``skip_ieee_prefix`` keeps an ip/mac match off rows another device
    of that platform owns (Tailscale recycles a deleted node's address).
    """
    ip_toks = ip_tokens(ip)
    conds = []
    if ieee:
        # Case-insensitive: `0x00124B00…` and `0x00124b00…` are the same radio.
        conds.append(func.lower(InventoryDevice.ieee_address) == ieee.lower())
    for tok in ip_toks:
        # Substring narrows rows holding several addresses; tokens confirm below.
        conds.append(InventoryDevice.ip.contains(tok))
    if mac:
        conds.append(InventoryDevice.mac == mac)
    if not conds:
        return None

    candidates = (
        await db.execute(select(InventoryDevice).where(or_(*conds)).order_by(InventoryDevice.discovered_at))
    ).scalars().all()

    for device in candidates:
        if ieee and _same_ieee(device.ieee_address, ieee):
            return device
    if skip_ieee_prefix:
        prefix = skip_ieee_prefix.lower()
        candidates = [
            d for d in candidates if not (d.ieee_address or "").lower().startswith(prefix)
        ]
    for device in candidates:
        # "1.2.3.4" must not match "1.2.3.40".
        if ip_toks and set(ip_tokens(device.ip)) & set(ip_toks):
            return device
    for device in candidates:
        if mac and device.mac == mac:
            return device
    return None


def merge_properties(base: list[Any] | None, incoming: list[Any] | None) -> list[Any]:
    """Union two property lists on ``key`` (case-insensitive); incoming wins, order is kept."""
    out: list[Any] = [dict(p) if isinstance(p, dict) else p for p in (base or [])]
    index: dict[str, int] = {}
    for i, prop in enumerate(out):
        if isinstance(prop, dict) and prop.get("key") is not None:
            index[str(prop["key"]).lower()] = i

    for prop in incoming or []:
        if not isinstance(prop, dict) or prop.get("key") is None:
            if prop not in out:
                out.append(prop)
            continue
        key = str(prop["key"]).lower()
        pos = index.get(key)
        if pos is None:
            out.append(dict(prop))
            index[key] = len(out) - 1
            continue
        current = out[pos]
        if not isinstance(current, dict):
            out[pos] = dict(prop)
            continue
        merged = {**current, **{k: v for k, v in prop.items() if not _blank(v)}}
        # The user's spelling of the key wins ("rack" must not rewrite "Rack").
        merged["key"] = current.get("key", prop["key"])
        # `visible=False` is a value, not a blank.
        if "visible" in prop:
            merged["visible"] = prop["visible"]
        out[pos] = merged
    return out


def _service_slot(svc: Any) -> tuple[str, str]:
    """Host and path: what tells two sites on one port apart (a reverse proxy on 443).

    Normalized like the frontend's ``getServiceUrl``, so two entries opening the
    same URL are one service.
    """
    if not isinstance(svc, dict):
        return ("", "")
    host = str(svc.get("host") or "").strip().lower()
    path = str(svc.get("path") or "").strip()
    if path and path != "/" and not path.startswith("/"):
        path = f"/{path}"
    return (host, path)


def _service_identity_key(svc: Any) -> Any:
    """What makes two entries *the same service*: port + protocol + host + path.

    Never the name: it is a label the user corrects, so keying on it made a
    rename look like a new service. Only a port-less service falls back to it.
    """
    if not isinstance(svc, dict):
        return repr(svc)
    host, path = _service_slot(svc)
    port = svc.get("port")
    if port in (None, ""):
        return (None, svc.get("protocol"), (svc.get("service_name") or "").lower(), host, path)
    return (port, svc.get("protocol"), host, path)


# Per-node view: the row owns services and properties, a node owns which of them
# it shows and in what order, keyed by a stable string.

VIEW_LISTS = ("services", "properties")


def _esc(part: str) -> str:
    """``|`` separates a view key's parts, so a value carrying one is spelled out."""
    return part.replace("|", "%7C")


def _service_view_key(svc: Any) -> str:
    """This service's key in a node's view — the merge identity, rendered as a string."""
    if not isinstance(svc, dict):
        return f"None|None|{repr(svc)}"
    return "|".join(
        "None" if part is None else _esc(str(part)) for part in _service_identity_key(svc)
    )


def _legacy_service_key(svc: Any) -> str:
    """The older key form, without host and path; :func:`apply_view` still matches it."""
    if not isinstance(svc, dict):
        return f"None|None|{repr(svc)}"
    port = svc.get("port")
    if port in (None, ""):
        return f"None|{svc.get('protocol')}|{(svc.get('service_name') or '').lower()}"
    return f"{port}|{svc.get('protocol')}"


def view_key_port(key: str) -> str:
    """``key`` reduced to its port, the fallback match once a host or path was edited."""
    parts = key.split("|")
    if len(parts) < 2 or parts[0] in ("", "None"):
        return key
    return f"{parts[0]}|{parts[1]}"


def _is_current_service_key(key: str) -> bool:
    """Whether ``key`` is in today's form: it ends with a path (``/…`` or empty), not a name."""
    parts = key.split("|")
    return len(parts) in (4, 5) and (parts[-1] == "" or parts[-1].startswith("/"))


def normalize_view_key(key: str, kind: str) -> str:
    """A stored view key narrowed to today's form, applied on read.

    An old ``port|protocol|name`` key is cut to ``port|protocol`` (the name was a
    snapshot); an empty port segment becomes ``None``. :func:`apply_view` picks
    the actual service against the row.
    """
    if kind != "services" or _is_current_service_key(key):
        return key
    parts = key.split("|", 2)
    if len(parts) != 3:
        return key
    if parts[0] == "":
        return f"None|{parts[1]}|{parts[2]}"
    if parts[0] == "None":
        return key
    return f"{parts[0]}|{parts[1]}"


def _property_view_key(prop: Any) -> str:
    if not isinstance(prop, dict):
        return repr(prop)
    return str(prop.get("key") or "").lower()


_VIEW_KEY = {"services": _service_view_key, "properties": _property_view_key}


def view_entries(items: list[Any] | None, kind: str) -> list[dict[str, Any]]:
    """One list of device facts as a view: order plus visibility (absent ``visible`` = shown)."""
    key_of = _VIEW_KEY[kind]
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in items or []:
        key = key_of(item)
        if key in seen:
            continue
        seen.add(key)
        visible = bool(item.get("visible", True)) if isinstance(item, dict) else True
        out.append({"key": key, "visible": visible})
    return out


def view_from_facts(facts: Mapping[str, Any]) -> dict[str, list[dict[str, Any]]]:
    """The view a payload implies: its lists in display order with their ``visible`` flags."""
    return {kind: view_entries(facts[kind], kind) for kind in VIEW_LISTS if kind in facts}


def view_of_device(device: InventoryDevice) -> dict[str, list[dict[str, Any]]]:
    """A view showing everything the row currently holds — the seed for a new node."""
    return {
        "services": view_entries(device.services, "services"),
        "properties": view_entries(device.properties, "properties"),
    }


def next_view(
    current: Mapping[str, Any] | None,
    incoming: Mapping[str, Any],
    device: InventoryDevice | None,
    *,
    strict: bool = False,
) -> dict[str, Any] | None:
    """This node's view after a write: what it sent, then the row for the rest.

    Both lists always end up present, so "not in the view" means "hidden here" —
    which keeps a newly scanned service off every canvas. On a *first* view an
    empty list means "nothing to say" and seeds from the row, unless ``strict``.
    """
    if device is None:
        return dict(current) if current else None
    out: dict[str, Any] = dict(current or {})
    first_view = current is None
    seed = view_of_device(device)
    for kind in VIEW_LISTS:
        entries = incoming.get(kind)
        if entries or (entries is not None and (strict or not first_view)):
            out[kind] = entries
        elif kind not in out:
            out[kind] = seed[kind]
    return out


def apply_view(items: list[Any] | None, entries: Any, kind: str) -> list[Any]:
    """The row's facts as one node draws them: its order, its visibility.

    No view: everything shows. Items the view does not list are appended hidden.
    Entries are claimed one at a time because a port-only key can match several
    services. A non-empty view matching nothing means the row was replaced
    wholesale, so it is ignored; an empty view really hides everything.
    """
    key_of = _VIEW_KEY[kind]
    facts = list(items or [])
    if not isinstance(entries, list):
        return facts

    # Each item answers to its key and, for a service, to the older port-only key.
    pools: dict[str, list[int]] = {}
    for at, item in enumerate(facts):
        key = key_of(item)
        pools.setdefault(key, []).append(at)
        if kind == "services":
            legacy = _legacy_service_key(item)
            if legacy != key:
                pools.setdefault(legacy, []).append(at)

    out: list[Any] = []
    claimed: set[int] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        key = normalize_view_key(str(entry.get("key")), kind)
        pos: int | None = next((p for p in pools.get(key, ()) if p not in claimed), None)
        if pos is None and kind == "services":
            pos = next(
                (p for p in pools.get(view_key_port(key), ()) if p not in claimed), None
            )
        if pos is None:
            continue  # Deleted from the row since — the view catches up on write.
        claimed.add(pos)
        out.append(_stamped(facts[pos], bool(entry.get("visible", True))))
    if entries and not claimed:
        return facts
    for at, item in enumerate(facts):
        if at not in claimed:
            out.append(_stamped(item, False))
    return out


def _stamped(item: Any, visible: bool) -> Any:
    """``item`` with this node's visibility; a shown item without ``visible`` gains none."""
    if not isinstance(item, dict):
        return item
    if visible and "visible" not in item:
        return dict(item)
    return {**item, "visible": visible}


# The user's call, never a fingerprint's guess: a rescan must not undo them.
_CURATED_SERVICE_FIELDS = ("icon", "category", "service_name")


def _port_key(svc: Any) -> Any:
    """The port alone — all a scan knows, so what matches its finding to a documented service."""
    if not isinstance(svc, dict):
        return None
    port = svc.get("port")
    return None if port in (None, "") else (port, svc.get("protocol"))


def merge_services(
    base: list[Any] | None,
    incoming: list[Any] | None,
    *,
    discovered: bool = False,
) -> list[Any]:
    """Union two service lists on (port, protocol, host, path); incoming wins.

    ``discovered`` marks scanner output: it adds and refreshes, but never repaints
    curated fields, and falls back to matching on the port (a scan never reports
    the site). A user edit gets no such fallback — it cannot be told from a second
    site on the same port. A blank incoming value never clears a set one.
    ``base`` is deduplicated as it is copied, first entry winning.
    """
    out: list[Any] = []
    index: dict[Any, int] = {}
    by_port: dict[Any, list[int]] = {}
    used: set[int] = set()

    def _record(pos: int, svc: Any, key: Any) -> None:
        index[key] = pos
        port_key = _port_key(svc)
        if port_key is not None:
            by_port.setdefault(port_key, []).append(pos)

    for svc in base or []:
        key = _service_identity_key(svc)
        if key in index:
            continue
        out.append(dict(svc) if isinstance(svc, dict) else svc)
        _record(len(out) - 1, svc, key)

    for svc in incoming or []:
        key = _service_identity_key(svc)
        pos = index.get(key)
        if pos is None and discovered:
            pos = next((p for p in by_port.get(_port_key(svc), ()) if p not in used), None)
        if pos is None:
            out.append(dict(svc) if isinstance(svc, dict) else svc)
            pos = len(out) - 1
            _record(pos, svc, key)
            used.add(pos)
            continue
        used.add(pos)
        if isinstance(svc, dict) and isinstance(out[pos], dict):
            merged = {**out[pos], **svc}
            for field_name in _CURATED_SERVICE_FIELDS:
                established = out[pos].get(field_name)
                if established and (discovered or not svc.get(field_name)):
                    merged[field_name] = established
            out[pos] = merged
        else:
            out[pos] = svc
        index[_service_identity_key(out[pos])] = pos
    return out


# Observations, not edits: they survive a `changed_fields` filter.
_LIVE_FACT_FIELDS = frozenset({"status", "last_seen", "last_scan", "response_time_ms"})


def changed_facts(device: InventoryDevice, facts: Mapping[str, Any]) -> dict[str, Any]:
    """The subset of ``facts`` that differs from the row.

    A canvas save sends a full, possibly stale snapshot of the device; writing
    only what differs keeps a mere drag from reverting edits made elsewhere.
    Mirrors :func:`merge_facts_into_device` (a blank is no change) and errs
    toward reporting a change.
    """
    out: dict[str, Any] = {}
    for field in (*DEVICE_SCALARS, "label", "type"):
        incoming = facts.get(field)
        if _blank(incoming) or incoming == getattr(device, field, None):
            continue
        out[field] = incoming

    if not _blank(facts.get("ieee_address")) and _blank(device.ieee_address):
        out["ieee_address"] = facts["ieee_address"]
    if facts.get("show_hardware") and not device.show_hardware:
        out["show_hardware"] = facts["show_hardware"]

    if "properties" in facts and list(facts["properties"] or []) != list(device.properties or []):
        out["properties"] = facts["properties"]
    if "services" in facts and list(facts["services"] or []) != list(device.services or []):
        out["services"] = facts["services"]

    # Live observations: carried only where the merge would use them.
    if facts.get("status") and device.status_live in (None, "", "unknown"):
        out["status"] = facts["status"]
    for field in ("last_seen", "last_scan", "response_time_ms"):
        if facts.get(field) is not None:
            out[field] = facts[field]
    return out


def merge_facts_into_device(
    device: InventoryDevice,
    facts: Mapping[str, Any],
    *,
    overwrite_scalars: bool,
    replace_lists: bool,
) -> None:
    """Fold one view of a device into its inventory row, in place.

    * ``overwrite_scalars`` — a non-blank incoming value replaces the row's
      (backfill, user save); otherwise it only fills blanks (approve). A blank
      never clears a value.
    * ``replace_lists`` — a sent list replaces the row's instead of being unioned
      (user save, so a deleted property stays deleted). A list not sent is untouched.
    """
    for field in (*DEVICE_SCALARS, "label", "type"):
        incoming = facts.get(field)
        if _blank(incoming):
            continue
        if overwrite_scalars or _blank(getattr(device, field, None)):
            setattr(device, field, incoming)

    if not _blank(facts.get("ieee_address")) and _blank(device.ieee_address):
        # Identity, never overwritten — two IEEEs mean two devices.
        device.ieee_address = facts["ieee_address"]
    if facts.get("show_hardware") and not device.show_hardware:
        device.show_hardware = True

    if replace_lists and "properties" in facts:
        device.properties = list(facts["properties"] or [])
    else:
        device.properties = merge_properties(device.properties, facts.get("properties"))
    if replace_lists and "services" in facts:
        device.services = list(facts["services"] or [])
    else:
        device.services = merge_services(device.services, facts.get("services"))

    # Checker-owned status belongs to the checker / freshest observation.
    # A "none" device has no checker, so an explicit update is its only writer.
    # Canvas snapshots cannot overwrite a known status: changed_facts filters it out.
    last_seen, status, last_scan = facts.get("last_seen"), facts.get("status"), facts.get("last_scan")
    if last_seen and (device.last_seen is None or last_seen > device.last_seen):
        device.last_seen = last_seen
        device.status_live = status or device.status_live
        device.response_time_ms = facts.get("response_time_ms")
    elif status and (
        device.status_live in (None, "", "unknown")
        or (overwrite_scalars and device.check_method == "none")
    ):
        device.status_live = status
    if last_scan and (device.last_scan is None or last_scan > device.last_scan):
        device.last_scan = last_scan


def device_from_facts(facts: Mapping[str, Any]) -> InventoryDevice:
    """Mint the inventory row for a device that has none, tagged ``canvas``."""
    return InventoryDevice(
        label=facts.get("label"),
        type=facts.get("type"),
        hostname=facts.get("hostname"),
        ip=facts.get("ip"),
        mac=facts.get("mac"),
        os=facts.get("os"),
        ieee_address=facts.get("ieee_address"),
        services=list(facts.get("services") or []),
        properties=list(facts.get("properties") or []),
        notes=facts.get("notes"),
        cpu_count=facts.get("cpu_count"),
        cpu_model=facts.get("cpu_model"),
        ram_gb=facts.get("ram_gb"),
        disk_gb=facts.get("disk_gb"),
        show_hardware=bool(facts.get("show_hardware")),
        check_method=facts.get("check_method"),
        check_target=facts.get("check_target"),
        suggested_type=facts.get("type"),
        friendly_name=facts.get("label"),
        # On a canvas already, so it is past the pending queue.
        status="approved",
        status_live=facts.get("status") or "unknown",
        last_seen=facts.get("last_seen"),
        last_scan=facts.get("last_scan"),
        response_time_ms=facts.get("response_time_ms"),
        discovery_source=CANVAS_SOURCE,
        discovery_sources=[CANVAS_SOURCE],
    )


async def link_facts(
    db: AsyncSession,
    node: Node,
    facts: Mapping[str, Any],
    *,
    overwrite_scalars: bool = False,
    replace_lists: bool = False,
    only_changed: bool = False,
    changed_fields: list[str] | None = None,
    cleared_fields: list[str] | None = None,
    strict_view: bool = False,
) -> InventoryDevice | None:
    """Point one node at its inventory row, creating or merging as needed.

    Returns the row, or ``None`` for furniture. Flushes, never commits. Identity
    always uses the full ``facts``; the write can then be narrowed:

    * ``changed_fields`` — what the sender says it edited; authoritative, since
      any other difference means the row moved on, not the sender.
    * ``only_changed`` — drop facts already equal to the row.
    * ``cleared_fields`` — scalars the sender emptied on purpose. The merge never
      lets a blank overwrite a value, so these are cleared here, and only on the
      row the node was already linked to: an identity match is a different
      device as far as the sender's baseline knows.
    """
    if is_furniture(node.type):
        node.device_id = None
        return None

    # A device node's description lives on the row, as `notes`.
    node.description = None

    device = None
    if node.device_id:
        device = await db.get(InventoryDevice, node.device_id)
    linked = device is not None
    if device is None:
        device = await find_device_for(
            db, ip=facts.get("ip"), mac=facts.get("mac"), ieee=facts.get("ieee_address")
        )

    facts = await _drop_taken_ieee(db, facts, device)

    if device is None:
        device = device_from_facts(facts)
        db.add(device)
        await db.flush()
    else:
        merged = dict(facts)
        if changed_fields is not None:
            keep = set(changed_fields) | _LIVE_FACT_FIELDS
            merged = {k: v for k, v in merged.items() if k in keep}
        if only_changed:
            merged = changed_facts(device, merged)
        merge_facts_into_device(
            device,
            merged,
            overwrite_scalars=overwrite_scalars,
            replace_lists=replace_lists,
        )
        if linked:
            for field in set(cleared_fields or ()) & set(DEVICE_SCALARS):
                if _blank(facts.get(field)):
                    setattr(device, field, None)
        # Origin first: mesh imports leave the list empty, and `["canvas"]` alone
        # would file the device under Canvas only.
        device.discovery_sources = add_source(
            add_source(device.discovery_sources, device.discovery_source), CANVAS_SOURCE
        )

    # A drawn row is past the pending queue; a hidden one stays hidden.
    if device.status == "pending":
        device.status = "approved"

    node.device_id = device.id
    # The view is this node's alone, so it comes from the full payload, unnarrowed.
    node.display_view = next_view(
        node.display_view, view_from_facts(facts), device, strict=strict_view
    )
    return device


def node_columns(payload: Mapping[str, Any]) -> dict[str, Any]:
    """The subset of a node payload that is a `nodes` column; facts go through :func:`link_facts`."""
    allowed = {c.name for c in Node.__table__.columns} - _NODE_DERIVED_COLUMNS
    return {k: v for k, v in payload.items() if k in allowed}


# Derived by the server (see :func:`view_from_facts`), never accepted from a client.
_NODE_DERIVED_COLUMNS = frozenset({"display_view"})


# Both a node column and a device fact; the row is the truth.
_SHARED_FIELDS = ("label", "type")

# Everything the inventory row owns, as it appears in a node payload.
DEVICE_FACT_FIELDS = (
    *DEVICE_SCALARS, "services", "properties", "show_hardware", "status", *_SHARED_FIELDS,
)


def facts_from_update(sent: Mapping[str, Any]) -> dict[str, Any]:
    """The device facts inside a partial node update; unsent keys stay absent."""
    return {k: v for k, v in sent.items() if k in DEVICE_FACT_FIELDS}


def facts_from_payload(payload: Mapping[str, Any], *, label: str, node_type: str) -> dict[str, Any]:
    """The device facts inside a node save/create payload, where they travel flat."""
    facts: dict[str, Any] = {
        field: payload.get(field)
        for field in (*DEVICE_SCALARS, "services", "properties", "show_hardware", "status")
    }
    facts["label"] = label
    facts["type"] = node_type
    return facts


async def load_devices_for(db: AsyncSession, nodes: list[Node]) -> dict[str, InventoryDevice]:
    """Fetch the inventory rows a batch of nodes points at, keyed by device id."""
    ids = {n.device_id for n in nodes if n.device_id}
    if not ids:
        return {}
    rows = (
        await db.execute(select(InventoryDevice).where(InventoryDevice.id.in_(ids)))
    ).scalars().all()
    return {d.id: d for d in rows}


def hydrated_node(node: Node, device: InventoryDevice | None) -> dict[str, Any]:
    """A node as the API reports it: presentation from the node, facts flat from the row."""
    payload: dict[str, Any] = {
        c.name: getattr(node, c.name) for c in node.__table__.columns
    }
    # Not on the wire: the view is reported through the lists it orders.
    view = payload.pop("display_view", None) or {}
    if device is None:
        return payload

    for field in DEVICE_SCALARS:
        payload[field] = getattr(device, field, None)
    payload["label"] = device.label or node.label
    payload["type"] = device.type or node.type
    payload["services"] = apply_view(device.services, view.get("services"), "services")
    payload["properties"] = apply_view(device.properties, view.get("properties"), "properties")
    payload["show_hardware"] = bool(device.show_hardware)
    payload["ieee_address"] = device.ieee_address
    payload["status"] = device.status_live or "unknown"
    payload["last_seen"] = device.last_seen
    payload["last_scan"] = device.last_scan
    payload["response_time_ms"] = device.response_time_ms
    return payload


# Device columns `nodes` carried before 3.3.0, read once by the backfill via raw SQL.
_LEGACY_NODE_COLUMNS = (
    "hostname", "ip", "mac", "os", "status", "check_method", "check_target",
    "services", "notes", "cpu_count", "cpu_model", "ram_gb", "disk_gb",
    "show_hardware", "properties", "ieee_address", "last_seen", "last_scan",
    "response_time_ms",
)


async def _legacy_columns_present(db: AsyncSession) -> list[str]:
    """Which pre-3.3.0 device columns still exist on `nodes`."""
    rows = (await db.execute(text("PRAGMA table_info(nodes)"))).all()
    present = {r[1] for r in rows}
    return [c for c in _LEGACY_NODE_COLUMNS if c in present]


def _decode_json(value: Any) -> Any:
    """Raw SQL hands back JSON columns as text; the ORM would have decoded them."""
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return []
    return value


# Raw SQL returns these DATETIME columns as text, which a DateTime column refuses.
_LEGACY_DATETIME_COLUMNS = ("last_seen", "last_scan")


def _decode_dt(value: Any) -> datetime | None:
    """Parse a raw-SQL DATETIME; an unparseable stamp is dropped (the checker refreshes it)."""
    if value is None or isinstance(value, datetime):
        return value
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return datetime.fromisoformat(value.strip())
    except ValueError:
        logger.debug("Ignoring an unparseable legacy timestamp: %r", value)
        return None


async def _row_is_missing_facts(db: AsyncSession, device_id: str, facts: Mapping[str, Any]) -> bool:
    """Does the linked row lack a fact the node's legacy columns still hold?"""
    device = await db.get(InventoryDevice, device_id)
    if device is None:
        return True  # The row is gone; the node needs a new one.
    for field in (*DEVICE_SCALARS, "label", "type", "ieee_address"):
        if not _blank(facts.get(field)) and _blank(getattr(device, field, None)):
            return True
    return any(
        facts.get(field) and not getattr(device, field, None)
        for field in ("services", "properties")
    )


def _with_later_properties(
    view: dict[str, Any] | None, device: InventoryDevice
) -> dict[str, Any] | None:
    """``view`` plus, shown, the row's properties the pre-3.3.0 backup never saw."""
    if view is None:
        return None
    entries = view.get("properties")
    if not isinstance(entries, list):
        return view
    listed = {str(e.get("key")) for e in entries if isinstance(e, dict)}
    later = [e for e in view_entries(device.properties, "properties") if e["key"] not in listed]
    if not later:
        return view
    return {**view, "properties": [*entries, *later]}


async def seed_node_views(
    db: AsyncSession, *, drawn: Callable[[], Mapping[str, Mapping[str, Any]]] | None = None
) -> int:
    """Give every linked node with no view one, so a later scan cannot show new services everywhere.

    ``drawn`` (read lazily from the pre-upgrade backup) maps node id to what that
    node itself drew; it wins where it answers, else the row seeds the view.
    Properties added since the backup stay visible; services do not. Does not commit.
    """
    nodes = list(
        (
            await db.execute(
                select(Node).where(
                    # Dangling device_ids (foreign keys are off) would match on every boot.
                    Node.device_id.in_(select(InventoryDevice.id)),
                    Node.display_view.is_(None),
                )
            )
        )
        .scalars()
        .all()
    )
    if not nodes:
        return 0
    devices = await load_devices_for(db, nodes)
    was_drawn = drawn() if drawn is not None else {}
    seeded = 0
    for node in nodes:
        device = devices.get(node.device_id or "")
        if device is None:  # pragma: no cover - the query already excluded these
            continue
        was = was_drawn.get(node.id)
        # `strict`: an empty list in the backup really means "drew none".
        if was:
            view = next_view(None, view_from_facts(was), device, strict=True)
            node.display_view = _with_later_properties(view, device)
        else:
            node.display_view = view_of_device(device)
        seeded += 1
    await db.flush()
    return seeded


async def backfill_node_devices(db: AsyncSession) -> dict[str, int]:
    """Link every pre-3.3.0 canvas node to a Device Inventory row. Non-destructive.

    Oldest edit first, so the latest edit wins a scalar; lists are unioned. A
    node whose merge fails is skipped (and retried next boot) rather than aborting
    the run. Returns counts for the boot log. Does not commit.
    """
    legacy = await _legacy_columns_present(db)
    if not legacy:
        return {"linked": 0, "created": 0, "merged": 0, "skipped": 0}

    placeholders = ", ".join(legacy)
    furniture = ", ".join(f"'{t}'" for t in sorted(FURNITURE_TYPES))
    # Linked nodes too: an earlier stuck migration could link one to a blank row.
    rows = (
        await db.execute(
            text(
                f"SELECT id, label, type, design_id, device_id, {placeholders} FROM nodes "
                f"WHERE type NOT IN ({furniture}) "
                "ORDER BY updated_at, created_at, id"
            )
        )
    ).mappings().all()
    if not rows:
        return {"linked": 0, "created": 0, "merged": 0, "skipped": 0}

    linked = created = merged = skipped = 0
    for row in rows:
        facts: dict[str, Any] = {c: row[c] for c in legacy}
        facts["services"] = _decode_json(facts.get("services")) or []
        facts["properties"] = _decode_json(facts.get("properties")) or []
        for field in _LEGACY_DATETIME_COLUMNS:
            if field in facts:
                facts[field] = _decode_dt(facts[field])
        facts["label"] = row["label"]
        facts["type"] = row["type"]

        # One savepoint per node; broad catch so one bad node cannot block the rest.
        try:
            async with db.begin_nested():
                node = await db.get(Node, row["id"])
                if node is None:  # pragma: no cover - the row was just read
                    continue
                if node.device_id and not await _row_is_missing_facts(db, node.device_id, facts):
                    continue  # Already migrated, and its row holds the facts.
                existing = await find_device_for(
                    db, ip=facts.get("ip"), mac=facts.get("mac"), ieee=facts.get("ieee_address")
                )
                # An already linked node only fills gaps: the row is newer.
                device = await link_facts(
                    db,
                    node,
                    facts,
                    overwrite_scalars=node.device_id is None,
                    # The node's own columns are exactly what this canvas drew.
                    strict_view=True,
                )
                if device is None:
                    continue
                await db.flush()
        except Exception as exc:
            skipped += 1
            logger.warning(
                "Inventory backfill: node %s (%s) skipped — %s", row["id"], row["label"], exc
            )
            continue

        linked += 1
        if existing is None:
            created += 1
            logger.info(
                "Inventory backfill: node %s (%s) created device %s", node.id, row["label"], device.id
            )
        else:
            merged += 1
            logger.info(
                "Inventory backfill: node %s (%s, design %s) merged into device %s",
                node.id, row["label"], row["design_id"], device.id,
            )

    await db.flush()
    return {"linked": linked, "created": created, "merged": merged, "skipped": skipped}


async def attach_device_ids(
    db: AsyncSession, nodes_raw: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Copies of ``nodes_raw`` stamped with the inventory row each already matches."""
    stamped: list[dict[str, Any]] = []
    for node in nodes_raw:
        device = await find_device_for(
            db,
            ip=node.get("ip"),
            mac=node.get("mac"),
            ieee=node.get("ieee_address"),
        )
        stamped.append({**node, "device_id": device.id} if device else dict(node))
    return stamped
