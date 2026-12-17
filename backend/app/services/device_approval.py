"""Placing Device Inventory rows onto a logical canvas (single and bulk approve)."""

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.models import Design, Edge, InventoryDevice, InventoryDeviceLink, Node
from app.schemas.nodes import NodeCreate
from app.services.inventory_sync import merge_services
from app.services.node_dedupe import dedupe_nodes_by_device
from app.services.zigbee_service import build_zigbee_properties, merge_zigbee_properties
from app.services.zwave_service import build_zwave_properties

_ZIGBEE_TYPES = {"zigbee_coordinator", "zigbee_router", "zigbee_enddevice"}
_ZWAVE_TYPES = {"zwave_coordinator", "zwave_router", "zwave_enddevice"}


def is_rack_only(device: InventoryDevice) -> bool:
    """Gear created from a rack canvas describes a mount, never a logical-canvas host."""
    return device.discovery_source == "rack" or "rack" in (device.discovery_sources or [])


def is_wireless(node_type: str | None) -> bool:
    return node_type in _ZIGBEE_TYPES or node_type in _ZWAVE_TYPES


def wireless_properties(
    node_type: str | None,
    ieee: str | None,
    vendor: str | None,
    model: str | None,
    lqi: int | None,
) -> list[dict[str, Any]]:
    """Property rows for a mesh device (Z-Wave has no LQI)."""
    if node_type in _ZWAVE_TYPES:
        return build_zwave_properties(ieee, vendor, model)
    return build_zigbee_properties(ieee, vendor, model, lqi)


def build_mac_property(mac: str | None) -> list[dict[str, Any]]:
    """A hidden ``MAC`` NodeProperty row, or nothing when no MAC is known."""
    if not mac:
        return []
    return [{"key": "MAC", "value": mac, "icon": None, "visible": False}]


def merge_mac_property(props: list[dict[str, Any]] | None, mac: str | None) -> list[dict[str, Any]]:
    """Append a MAC row unless one is already there (its visibility is kept)."""
    out = [dict(p) for p in (props or [])]
    if not mac or any(p.get("key") == "MAC" for p in out):
        return out
    return out + build_mac_property(mac)


async def default_design_id(db: AsyncSession, design_id: str | None) -> str | None:
    """``design_id``, or the oldest design when the caller named none."""
    if design_id is not None:
        return design_id
    first = (await db.execute(select(Design).order_by(Design.created_at).limit(1))).scalar()
    return first.id if first else None


async def is_proxmox_cluster_member(db: AsyncSession, ieee: str | None) -> bool:
    """True when ``ieee`` sits on a host↔host cluster link, so its node needs side handles."""
    if not ieee:
        return False
    found = (
        await db.execute(
            select(InventoryDeviceLink.id)
            .where(
                InventoryDeviceLink.discovery_source == "proxmox_cluster",
                (InventoryDeviceLink.source_ieee == ieee) | (InventoryDeviceLink.target_ieee == ieee),
            )
            .limit(1)
        )
    ).scalar()
    return found is not None


def _edge_shape(discovery_source: str | None) -> tuple[str, str, str]:
    """Edge type and handles for a discovered link.

    Handles are the bare slot-0 side names: React Flow cannot resolve a ``-t``
    target id here and would fall back to the top handle.
    """
    if discovery_source in ("proxmox", "proxmox_bridge", "unraid"):
        return "virtual", "bottom", "top"
    if discovery_source == "proxmox_cluster":
        return "cluster", "right", "left"
    if discovery_source in ("unifi_uplink", "snmp_lldp", "snmp_fdb"):
        # A switch-port cable; the link's own edge_type (ethernet / fibre /
        # wifi) overrides this.
        return "ethernet", "bottom", "top"
    if discovery_source == "zigbee_mesh":
        # A neighbour link, drawn sideways so it reads apart from the tree.
        return "zigbee_mesh", "right", "left"
    return "iot", "bottom", "top"


async def resolve_pending_links_for_ieee(
    db: AsyncSession,
    ieee: str | None,
    design_id: str | None,
    self_node: Node | None = None,
) -> list[dict[str, Any]]:
    """Create the edges of every discovered link of ``ieee`` whose other end is on ``design_id``.

    Links are never consumed: they are rewritten wholesale by the next import,
    and keeping them lets the same devices be approved onto another canvas with
    their edges. Pass ``self_node`` when known — a device drawn twice on one
    design has two nodes, and a lookup could pick the older, already-linked one.
    """
    if not ieee:
        return []

    links = list(
        (
            await db.execute(
                select(InventoryDeviceLink).where(
                    (InventoryDeviceLink.source_ieee == ieee) | (InventoryDeviceLink.target_ieee == ieee)
                )
            )
        ).scalars().all()
    )
    if not links:
        return []

    other_ieees = {link.target_ieee if link.source_ieee == ieee else link.source_ieee for link in links}
    other_ieees.add(ieee)
    nodes_q = await db.execute(
        select(InventoryDevice.ieee_address, Node)
        .join(Node, Node.device_id == InventoryDevice.id)
        .where(InventoryDevice.ieee_address.in_(other_ieees), Node.design_id == design_id)
    )
    by_ieee = {row_ieee: node for row_ieee, node in nodes_q.all() if row_ieee}
    if self_node is not None:
        by_ieee[ieee] = self_node
    self_node = by_ieee.get(ieee)
    if self_node is None:
        return []

    # Re-approving, or a link the user drew by hand, must not double an edge.
    candidate_node_ids = [n.id for n in by_ieee.values()]
    existing_q = await db.execute(
        select(Edge).where(Edge.source.in_(candidate_node_ids), Edge.target.in_(candidate_node_ids))
    )
    existing_pairs = {(e.source, e.target) for e in existing_q.scalars().all()}

    created: list[dict[str, Any]] = []
    for link in links:
        other_node = by_ieee.get(link.target_ieee if link.source_ieee == ieee else link.source_ieee)
        if other_node is None:
            continue
        if link.source_ieee == ieee:
            src_id, tgt_id = self_node.id, other_node.id
        else:
            src_id, tgt_id = other_node.id, self_node.id
        if (src_id, tgt_id) in existing_pairs or (tgt_id, src_id) in existing_pairs:
            continue
        edge_type, src_handle, tgt_handle = _edge_shape(link.discovery_source)
        # An importer that knows the wire (UniFi: copper, fibre, mesh) says so.
        edge_type = link.edge_type or edge_type
        edge = Edge(
            source=src_id,
            target=tgt_id,
            type=edge_type,
            label=link.label,
            speed=link.speed,
            vlan_id=link.vlan_id,
            source_handle=src_handle,
            target_handle=tgt_handle,
            design_id=design_id or self_node.design_id,
            # A mesh link has no other source for its quality: drop it here and it is gone.
            lqi=link.lqi,
            discovery_source=link.discovery_source,
        )
        db.add(edge)
        await db.flush()
        existing_pairs.add((src_id, tgt_id))
        created.append({
            "id": edge.id,
            "source": src_id,
            "target": tgt_id,
            "type": edge_type,
            "source_handle": src_handle,
            "target_handle": tgt_handle,
            "lqi": link.lqi,
            "label": link.label,
            "speed": link.speed,
            "vlan_id": link.vlan_id,
            "discovery_source": link.discovery_source,
        })
    return created


def _placed_node(device: InventoryDevice, design_id: str | None, cluster_host: bool) -> Node:
    return Node(
        label=device.label,
        type=device.type,
        # A cluster host needs side handles for its host↔host edge.
        left_handles=1 if cluster_host else 0,
        right_handles=1 if cluster_host else 0,
        design_id=design_id,
        device_id=device.id,
    )


def _default_check_method(device: InventoryDevice) -> str | None:
    # With the checker off, store nothing rather than a probe that starts the
    # moment it is switched back on.
    return "ping" if device.ip and settings.status_checker_enabled else None


def _mark_mesh_live(device: InventoryDevice) -> None:
    # A mesh device answers no ICMP; being in the mesh is its liveness.
    device.check_method = "none"
    device.status_live = "online"


async def approve_device(
    db: AsyncSession, device: InventoryDevice, node_data: NodeCreate, design_id: str | None
) -> dict[str, Any]:
    """Apply the approve dialog to ``device`` and draw it on ``design_id``.

    The dialog edits the device row; the node only says where it is drawn. A
    blank field never clears what discovery found. The caller has already
    refused hidden, rack-only and same-design duplicates.
    """
    wireless = is_wireless(node_data.type)
    mac = device.mac or node_data.mac
    cluster_host = await is_proxmox_cluster_member(db, device.ieee_address)

    device.status = "approved"
    device.label = node_data.label or device.label
    device.type = node_data.type or device.type
    device.ip = node_data.ip or device.ip
    device.mac = mac
    device.hostname = node_data.hostname or device.hostname
    device.services = merge_services(device.services, node_data.services)
    # Row, then dialog edits, then (mesh only) radio facts last so they win.
    merged = merge_zigbee_properties(list(device.properties or []), node_data.properties or [])
    if wireless:
        device.properties = merge_zigbee_properties(
            merged,
            wireless_properties(node_data.type, device.ieee_address, device.vendor, device.model, device.lqi),
        )
        _mark_mesh_live(device)
        device.check_target = None
    else:
        device.properties = merge_mac_property(merged, mac)
        device.check_method = node_data.check_method or device.check_method or _default_check_method(device)
        device.check_target = node_data.check_target or device.check_target
        if node_data.status:
            device.status_live = node_data.status

    node = _placed_node(device, design_id, cluster_host)
    node.label = device.label or node_data.label
    node.type = device.type or node_data.type
    db.add(node)
    await db.flush()
    edges = await resolve_pending_links_for_ieee(db, device.ieee_address, design_id, self_node=node)
    await db.commit()
    return {"approved": True, "node_id": node.id, "edges_created": len(edges), "edges": edges}


def _skip(device: InventoryDevice, match: str, value: str | None, ref: Any, label: str | None) -> dict[str, Any]:
    return {
        "device_id": device.id,
        "label": device.hostname or device.friendly_name or label or "device",
        "match": match,
        "value": value,
        "_ref": ref,
    }


async def bulk_approve(db: AsyncSession, device_ids: list[str], design_id: str | None) -> dict[str, Any]:
    """Draw every selected, non-hidden device on ``design_id``, skipping those already on it.

    Status is not filtered on ``pending``: status is global but canvas
    membership is per design, so a device approved elsewhere is still placeable here.
    """
    await dedupe_nodes_by_device(db)
    design_id = await default_design_id(db, design_id)

    devices = (
        await db.execute(
            select(InventoryDevice).where(
                InventoryDevice.id.in_(device_ids), InventoryDevice.status != "hidden"
            )
        )
    ).scalars().all()
    existing = (
        await db.execute(
            select(Node.id, Node.device_id).where(Node.design_id == design_id, Node.device_id.isnot(None))
        )
    ).all()
    # device id → node id, or the Node itself when placed earlier in this batch.
    placed: dict[str, Any] = {device_id: nid for nid, device_id in existing}

    created_nodes: list[Node] = []
    approved: list[InventoryDevice] = []
    skipped: list[dict[str, Any]] = []
    for device in devices:
        if is_rack_only(device):
            skipped.append(_skip(device, "rack", "rack device", None, label=None))
            continue
        if device.id in placed:
            match, value = (
                ("ip", device.ip) if device.ip
                else ("ieee", device.ieee_address) if device.ieee_address
                else ("mac", device.mac)
            )
            skipped.append(_skip(device, match, value, placed[device.id], label=value))
            continue

        device.status = "approved"
        node_type = device.suggested_type or "generic"
        cluster_host = await is_proxmox_cluster_member(db, device.ieee_address)
        device.type = device.type or node_type
        device.label = device.label or device.hostname or device.friendly_name or device.ip or "device"
        if is_wireless(node_type):
            device.properties = merge_zigbee_properties(
                list(device.properties or []),
                wireless_properties(node_type, device.ieee_address, device.vendor, device.model, device.lqi),
            )
            _mark_mesh_live(device)
        else:
            device.properties = merge_mac_property(list(device.properties or []), device.mac)
            if not device.check_method:
                device.check_method = _default_check_method(device)

        node = _placed_node(device, design_id, cluster_host)
        db.add(node)
        created_nodes.append(node)
        approved.append(device)
        placed[device.id] = node
    await db.flush()

    for entry in skipped:
        ref = entry.pop("_ref")
        entry["existing_node_id"] = ref.id if isinstance(ref, Node) else ref

    edges: list[dict[str, Any]] = []
    for device, node in zip(approved, created_nodes, strict=True):
        edges.extend(await resolve_pending_links_for_ieee(db, device.ieee_address, design_id, self_node=node))

    await db.commit()
    node_ids = [n.id for n in created_nodes]
    return {
        "approved": len(node_ids),
        # Index-aligned with device_ids for the client's mapping.
        "node_ids": node_ids,
        "device_ids": [d.id for d in approved],
        "edges_created": len(edges),
        "edges": edges,
        "skipped": len(device_ids) - len(node_ids),
        "skipped_devices": skipped,
    }
