import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.database import Base


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _uuid() -> str:
    return str(uuid.uuid4())


class Design(Base):
    __tablename__ = "designs"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String, nullable=False)
    design_type: Mapped[str] = mapped_column(String, nullable=False, default="network")
    icon: Mapped[str | None] = mapped_column(String, nullable=True, default="dashboard")
    # Place in the canvas list; NULL lists last, by creation date.
    position: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now)


class Node(Base):
    """How a device is drawn on one canvas: presentation only.

    The device facts belong to the `device_inventory` row named by `device_id`;
    the API reports both together (see `inventory_sync.hydrated_node`).
    """

    __tablename__ = "nodes"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    type: Mapped[str] = mapped_column(String, nullable=False)
    label: Mapped[str] = mapped_column(String, nullable=False)
    design_id: Mapped[str | None] = mapped_column(String, ForeignKey("designs.id", ondelete="SET NULL"), nullable=True)
    # NULL for canvas furniture. Deleting a node never deletes the device.
    device_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("device_inventory.id", ondelete="SET NULL"), index=True, nullable=True
    )
    # Which of the row's services/properties this canvas shows, and in what order:
    #   {"services": [{"key": "443|tcp", "visible": true}, …], "properties": […]}
    display_view: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    pos_x: Mapped[float] = mapped_column(Float, default=0)
    pos_y: Mapped[float] = mapped_column(Float, default=0)
    parent_id: Mapped[str | None] = mapped_column(String, ForeignKey("nodes.id", ondelete="CASCADE"))
    container_mode: Mapped[bool] = mapped_column(Boolean, default=False)
    custom_colors: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    custom_icon: Mapped[str | None] = mapped_column(String, nullable=True)
    # Furniture only: a device node's text is the inventory row's `notes`.
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    show_port_numbers: Mapped[bool] = mapped_column(Boolean, default=False)
    # Text printed instead of a connection point's number, keyed by handle id ('bottom-3').
    port_labels: Mapped[dict[str, str] | None] = mapped_column(JSON, nullable=True)
    # Legend furniture only: title, columns, and the user's edits over the rows
    # derived from the canvas (see frontend utils/legend.ts). NULL elsewhere.
    legend: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    width: Mapped[float | None] = mapped_column(Float, nullable=True)
    height: Mapped[float | None] = mapped_column(Float, nullable=True)
    bottom_handles: Mapped[int] = mapped_column(Integer, default=1)
    top_handles: Mapped[int] = mapped_column(Integer, default=1)
    left_handles: Mapped[int] = mapped_column(Integer, default=0)
    right_handles: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now)
    children: Mapped[list["Node"]] = relationship("Node", back_populates="parent")
    parent: Mapped["Node | None"] = relationship("Node", back_populates="children", remote_side=[id])


class Edge(Base):
    __tablename__ = "edges"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    source: Mapped[str] = mapped_column(String, ForeignKey("nodes.id", ondelete="CASCADE"))
    target: Mapped[str] = mapped_column(String, ForeignKey("nodes.id", ondelete="CASCADE"))
    design_id: Mapped[str | None] = mapped_column(String, ForeignKey("designs.id", ondelete="SET NULL"), nullable=True)
    type: Mapped[str] = mapped_column(String, default="ethernet")
    label: Mapped[str | None] = mapped_column(String)
    vlan_id: Mapped[int | None] = mapped_column(Integer)
    speed: Mapped[str | None] = mapped_column(String)
    # Zigbee link quality, written by the import only (not in `EdgeUpdate`).
    lqi: Mapped[int | None] = mapped_column(Integer, nullable=True)
    custom_color: Mapped[str | None] = mapped_column(String)
    path_style: Mapped[str | None] = mapped_column(String)
    line_style: Mapped[str | None] = mapped_column(String)
    width_mult: Mapped[float | None] = mapped_column(Float)
    animated: Mapped[str] = mapped_column(String, nullable=False, default='none')
    marker_start: Mapped[str] = mapped_column(String, nullable=False, default='none')
    marker_end: Mapped[str] = mapped_column(String, nullable=False, default='none')
    source_handle: Mapped[str | None] = mapped_column(String)
    target_handle: Mapped[str | None] = mapped_column(String)
    waypoints: Mapped[list[dict[str, float]] | None] = mapped_column(JSON, nullable=True)
    # The discovered link an edge was drawn from (``snmp_lldp``, ``unifi_uplink``…),
    # set by approve. None for a hand-drawn edge, which a link review never removes.
    discovery_source: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class CanvasState(Base):
    __tablename__ = "canvas_state"

    design_id: Mapped[str] = mapped_column(String, ForeignKey("designs.id", ondelete="CASCADE"), primary_key=True)
    viewport: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    custom_style: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    saved_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class Rack(Base):
    """A physical rack on a `design_type='rack'` canvas; `u_start` always counts from the bottom rail."""

    __tablename__ = "racks"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    design_id: Mapped[str] = mapped_column(String, ForeignKey("designs.id", ondelete="CASCADE"), nullable=False)
    name: Mapped[str] = mapped_column(String, nullable=False)
    u_height: Mapped[int] = mapped_column(Integer, default=42)
    # "19" or "10" (inches). Drives the drawn inner width.
    width_standard: Mapped[str] = mapped_column(String, default="19")
    # "bottom-up" or "top-down" — printed U labels only, never storage order.
    numbering: Mapped[str] = mapped_column(String, default="bottom-up")
    location: Mapped[str | None] = mapped_column(String, nullable=True)
    # Frame/rail/interior colours + showNumbers/enclosed flags.
    style: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    pos_x: Mapped[float] = mapped_column(Float, default=0)
    pos_y: Mapped[float] = mapped_column(Float, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now)


class RackDevice(Base):
    """A piece of gear mounted in a rack.

    `device_id` is the primary link (the inventory row); `node_id`, optional,
    only serves live status and cable import. Both are ``SET NULL`` and `label`
    is denormalized, so a rack renders after an inventory purge.
    """

    __tablename__ = "rack_devices"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    design_id: Mapped[str] = mapped_column(String, ForeignKey("designs.id", ondelete="CASCADE"), nullable=False)
    rack_id: Mapped[str] = mapped_column(String, ForeignKey("racks.id", ondelete="CASCADE"), nullable=False)
    device_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("device_inventory.id", ondelete="SET NULL"), nullable=True
    )
    node_id: Mapped[str | None] = mapped_column(String, ForeignKey("nodes.id", ondelete="SET NULL"), nullable=True)
    label: Mapped[str] = mapped_column(String, nullable=False)
    # 1-based, counted from the bottom rail.
    u_start: Mapped[int] = mapped_column(Integer, default=1)
    u_height: Mapped[int] = mapped_column(Integer, default=1)
    # 12-column horizontal grid: full = 12, half = 6, third = 4, quarter = 3.
    col_start: Mapped[int] = mapped_column(Integer, default=0)
    col_span: Mapped[int] = mapped_column(Integer, default=12)
    faceplate_id: Mapped[str] = mapped_column(String, nullable=False, default="blank-1u")
    color: Mapped[str | None] = mapped_column(String, nullable=True)
    # Colour overrides; NULL leaves the renderer's defaults.
    text_color: Mapped[str | None] = mapped_column(String, nullable=True)
    bay_color: Mapped[str | None] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String, default="unknown")
    # "auto" | "always" | "hover".
    port_visibility: Mapped[str] = mapped_column(String, default="auto")
    # [{id, label, type, x, y}] — positions are unit coordinates on the plate.
    ports: Mapped[list[Any]] = mapped_column(JSON, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now)


class RackCable(Base):
    """A port-to-port patch between rack devices, possibly across racks (not an `Edge`)."""

    __tablename__ = "rack_cables"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    design_id: Mapped[str] = mapped_column(String, ForeignKey("designs.id", ondelete="CASCADE"), nullable=False)
    from_device_id: Mapped[str] = mapped_column(
        String, ForeignKey("rack_devices.id", ondelete="CASCADE"), nullable=False
    )
    from_port_id: Mapped[str] = mapped_column(String, nullable=False)
    to_device_id: Mapped[str] = mapped_column(
        String, ForeignKey("rack_devices.id", ondelete="CASCADE"), nullable=False
    )
    to_port_id: Mapped[str] = mapped_column(String, nullable=False)
    type: Mapped[str] = mapped_column(String, default="ethernet")
    color: Mapped[str] = mapped_column(String, default="#39d353")
    label: Mapped[str | None] = mapped_column(String, nullable=True)
    # Print the label next to the run on the canvas.
    label_visible: Mapped[bool] = mapped_column(Boolean, default=False)
    # Label plate offset from the run's midpoint, in canvas units.
    label_offset_x: Mapped[float] = mapped_column(Float, default=0.0)
    label_offset_y: Mapped[float] = mapped_column(Float, default=0.0)
    # [{key, value, icon, visible}], as on nodes.
    properties: Mapped[list[Any]] = mapped_column(JSON, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class InventoryDevice(Base):
    __tablename__ = "device_inventory"
    # Lets the transient, unmapped attributes below be annotated.
    __allow_unmapped__ = True

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    ip: Mapped[str | None] = mapped_column(String, nullable=True)
    mac: Mapped[str | None] = mapped_column(String)
    hostname: Mapped[str | None] = mapped_column(String)
    os: Mapped[str | None] = mapped_column(String)
    services: Mapped[list[Any]] = mapped_column(JSON, default=list)
    suggested_type: Mapped[str | None] = mapped_column(String)
    status: Mapped[str] = mapped_column(String, default="pending")
    # First source; `discovery_sources` is the full set the UI reads.
    discovery_source: Mapped[str | None] = mapped_column(String)
    discovery_sources: Mapped[list[Any]] = mapped_column(JSON, default=list)
    ieee_address: Mapped[str | None] = mapped_column(String, index=True, nullable=True, unique=True)
    friendly_name: Mapped[str | None] = mapped_column(String, nullable=True)
    device_subtype: Mapped[str | None] = mapped_column(String, nullable=True)
    model: Mapped[str | None] = mapped_column(String, nullable=True)
    vendor: Mapped[str | None] = mapped_column(String, nullable=True)
    lqi: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # NodeProperty records ({key, value, icon, visible}).
    properties: Mapped[list[Any]] = mapped_column(JSON, default=list)
    discovered_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)

    # Curated facts. `label`/`type` supersede friendly_name/suggested_type once drawn.
    label: Mapped[str | None] = mapped_column(String, nullable=True)
    type: Mapped[str | None] = mapped_column(String, nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    cpu_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cpu_model: Mapped[str | None] = mapped_column(String, nullable=True)
    ram_gb: Mapped[float | None] = mapped_column(Float, nullable=True)
    disk_gb: Mapped[float | None] = mapped_column(Float, nullable=True)
    show_hardware: Mapped[bool] = mapped_column(Boolean, default=False)
    check_method: Mapped[str | None] = mapped_column(String, nullable=True)
    check_target: Mapped[str | None] = mapped_column(String, nullable=True)
    # Reachability; `status` is the lifecycle (pending/approved/hidden).
    status_live: Mapped[str] = mapped_column(String, default="unknown")
    last_seen: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_scan: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    response_time_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now
    )

    # Rack modelisation, the same in every rack; NULL = never modelled (the mount's copy stands).
    rack_faceplate_id: Mapped[str | None] = mapped_column(String, nullable=True)
    rack_u_height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    rack_col_span: Mapped[int | None] = mapped_column(Integer, nullable=True)
    rack_color: Mapped[str | None] = mapped_column(String, nullable=True)
    rack_text_color: Mapped[str | None] = mapped_column(String, nullable=True)
    rack_bay_color: Mapped[str | None] = mapped_column(String, nullable=True)
    # [{id, label, type, x, y}] — x/y are unit coordinates on the plate.
    rack_ports: Mapped[list[Any] | None] = mapped_column(JSON, nullable=True)

    # Transient, filled per request by `canvas_presence.with_canvas_counts`.
    canvas_count: int = 0
    node_created_at: datetime | None = None
    node_last_scan: datetime | None = None
    node_last_modified: datetime | None = None
    node_last_seen: datetime | None = None


class InventoryDeviceLink(Base):
    """A discovered link (mesh, Proxmox), addressed by IEEE; becomes an Edge once both ends are drawn."""

    __tablename__ = "device_inventory_links"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    source_ieee: Mapped[str] = mapped_column(String, nullable=False, index=True)
    target_ieee: Mapped[str] = mapped_column(String, nullable=False, index=True)
    lqi: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # What the importer knows of the wire (UniFi uplinks); copied onto the Edge it becomes.
    edge_type: Mapped[str | None] = mapped_column(String, nullable=True)
    label: Mapped[str | None] = mapped_column(String, nullable=True)
    speed: Mapped[str | None] = mapped_column(String, nullable=True)
    # A Proxmox guest NIC's VLAN tag, when every NIC on that bridge carries the same one.
    vlan_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    discovery_source: Mapped[str] = mapped_column(String, nullable=False, default="zigbee")
    discovered_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class ScanRun(Base):
    __tablename__ = "scan_runs"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    status: Mapped[str] = mapped_column(String, default="running")
    kind: Mapped[str] = mapped_column(String, default="ip", server_default="ip")
    ranges: Mapped[list[str]] = mapped_column(JSON, default=list)
    # The Proxmox endpoint's name, else its host.
    label: Mapped[str | None] = mapped_column(String)
    devices_found: Mapped[int] = mapped_column(Integer, default=0)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    error: Mapped[str | None] = mapped_column(Text)


class Document(Base):
    """One markdown document: a Library page/folder, or the doc of one device, node or design.

    At most one of `device_id`/`node_id`/`design_id` is set, each unique (partial
    index). Links are `SET NULL` and `title` is denormalized, so a document
    outlives what it described. `body` includes the frontmatter; `frontmatter`
    and `tags` are a parsed cache of it.
    """

    __tablename__ = "documents"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    kind: Mapped[str] = mapped_column(String, nullable=False, default="page")
    title: Mapped[str] = mapped_column(String, nullable=False)
    slug: Mapped[str] = mapped_column(String, nullable=False, index=True)
    icon: Mapped[str | None] = mapped_column(String, nullable=True)

    parent_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("documents.id", ondelete="CASCADE"), nullable=True, index=True
    )
    sort_order: Mapped[int] = mapped_column(Integer, default=0)

    device_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("device_inventory.id", ondelete="SET NULL"), nullable=True, index=True
    )
    node_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("nodes.id", ondelete="SET NULL"), nullable=True, index=True
    )
    design_id: Mapped[str | None] = mapped_column(
        String, ForeignKey("designs.id", ondelete="SET NULL"), nullable=True, index=True
    )

    body: Mapped[str] = mapped_column(Text, nullable=False, default="")
    frontmatter: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    tags: Mapped[list[str]] = mapped_column(JSON, default=list)
    starred: Mapped[bool] = mapped_column(Boolean, default=False)
    # At most one page (partial unique index).
    is_homepage: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    template_id: Mapped[str | None] = mapped_column(String, nullable=True)

    # Facts at scaffold/reconcile time: tells the UI the device has drifted.
    facts_snapshot: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    facts_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    # The generated (not merged) body: base of the three-way update-from-device.
    baseline_body: Mapped[str | None] = mapped_column(Text, nullable=True)
    # NULL = still only the template's output.
    edited_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now)


class DocumentRevision(Base):
    """A prior body, kept on each changing save; the last `REVISION_LIMIT` per document."""

    __tablename__ = "document_revisions"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    document_id: Mapped[str] = mapped_column(
        String, ForeignKey("documents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[str] = mapped_column(String, nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False, default="")
    reason: Mapped[str] = mapped_column(String, nullable=False, default="edit")
    saved_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
