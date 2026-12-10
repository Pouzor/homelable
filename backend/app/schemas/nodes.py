from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, ValidationInfo, field_validator, model_validator

from app.schemas.utils import SIDES, clamp_handles, normalize_port_labels, prune_port_labels

# `description` is advertised on every node schema, so OpenAPI has to say what
# the code does with it — #669 read the bare field as writable on any node.
DESCRIPTION_FIELD_DOC = (
    "Canvas furniture only (group, groupRect, text): what the zone or group is for. "
    "Rejected with 422 on a node that draws a device — use `notes`, a visible "
    "property, or the node's documentation page. Dropped on a device node by "
    "`POST /canvas/save`."
)


class NodeBase(BaseModel):
    type: str
    label: str
    hostname: str | None = None
    ip: str | None = None
    mac: str | None = None
    os: str | None = None
    status: str = "unknown"
    check_method: str | None = None
    check_target: str | None = None
    services: list[Any] = []
    notes: str | None = None
    # Canvas furniture only (group / groupRect / text): what the zone or group is
    # for. A node that draws a device keeps its text on the inventory row instead.
    description: str | None = Field(default=None, description=DESCRIPTION_FIELD_DOC)
    pos_x: float = 0
    pos_y: float = 0
    parent_id: str | None = None
    container_mode: bool = False
    custom_colors: dict[str, Any] | None = None
    custom_icon: str | None = None
    cpu_count: int | None = None
    cpu_model: str | None = None
    ram_gb: float | None = None
    disk_gb: float | None = None
    show_hardware: bool = False
    show_port_numbers: bool = False
    # Text shown in place of a connection point's number, keyed by handle ID.
    port_labels: dict[str, str] | None = None
    properties: list[dict[str, Any]] = []
    width: float | None = None
    height: float | None = None
    bottom_handles: int = 1
    top_handles: int = 1
    left_handles: int = 0
    right_handles: int = 0

    # Connection-point counts are clamped to 0..64 here rather than in the route:
    # the frontend clamps them again at render (handleUtils.clampHandles), so an
    # unclamped row would draw a different node than it stores. See #435 — the MCP
    # write tools reach these fields without the canvas UI's own bounds.
    @field_validator('bottom_handles', 'top_handles', 'left_handles', 'right_handles', mode='before')
    @classmethod
    def clamp_handle_count(cls, v: object, info: ValidationInfo) -> object:
        if v is None:
            return None
        side = (info.field_name or '').removesuffix('_handles')
        return clamp_handles(side, v)

    @field_validator('port_labels', mode='before')
    @classmethod
    def clean_port_labels(cls, v: object) -> object:
        return normalize_port_labels(v)

    @model_validator(mode="after")
    def drop_unreachable_port_labels(self) -> "NodeBase":
        """A label for a connection point the counts no longer draw is dead weight."""
        counts = {side: getattr(self, f"{side}_handles") for side in SIDES}
        self.port_labels = prune_port_labels(self.port_labels, counts)
        return self


class NodeCreate(NodeBase):
    # Override pos_x/pos_y so callers can omit them; None signals "auto-place".
    # The create_node route resolves None to a free grid slot before persisting.
    pos_x: float | None = None  # type: ignore[assignment]
    pos_y: float | None = None  # type: ignore[assignment]
    design_id: str | None = None
    # When a node with the same ip/mac already exists on the target design, the
    # create/approve endpoints reject with 409 so the UI can ask the user. Set
    # force=True to bypass that guard and create the duplicate deliberately.
    force: bool = False


class NodeUpdate(BaseModel):
    type: str | None = None
    label: str | None = None
    hostname: str | None = None
    ip: str | None = None
    mac: str | None = None
    os: str | None = None
    status: str | None = None
    check_method: str | None = None
    check_target: str | None = None
    services: list[Any] | None = None
    notes: str | None = None
    description: str | None = Field(default=None, description=DESCRIPTION_FIELD_DOC)
    pos_x: float | None = None
    pos_y: float | None = None
    parent_id: str | None = None
    container_mode: bool | None = None
    custom_colors: dict[str, Any] | None = None
    custom_icon: str | None = None
    cpu_count: int | None = None
    cpu_model: str | None = None
    ram_gb: float | None = None
    disk_gb: float | None = None
    show_hardware: bool | None = None
    show_port_numbers: bool | None = None
    port_labels: dict[str, str] | None = None
    properties: list[dict[str, Any]] | None = None
    width: float | None = None
    height: float | None = None
    bottom_handles: int | None = None
    top_handles: int | None = None
    left_handles: int | None = None
    right_handles: int | None = None

    # Connection-point counts are clamped to 0..64 here rather than in the route:
    # the frontend clamps them again at render (handleUtils.clampHandles), so an
    # unclamped row would draw a different node than it stores. See #435 — the MCP
    # write tools reach these fields without the canvas UI's own bounds.
    @field_validator('bottom_handles', 'top_handles', 'left_handles', 'right_handles', mode='before')
    @classmethod
    def clamp_handle_count(cls, v: object, info: ValidationInfo) -> object:
        if v is None:
            return None
        side = (info.field_name or '').removesuffix('_handles')
        return clamp_handles(side, v)

    # Pruning against the counts needs the stored ones too, so a partial update
    # leaves it to the route (`update_node`).
    @field_validator('port_labels', mode='before')
    @classmethod
    def clean_port_labels(cls, v: object) -> object:
        return normalize_port_labels(v)


class NodeResponse(NodeBase):
    id: str
    design_id: str | None = None
    # The Device Inventory row this node draws; None for canvas furniture. The
    # device fields above are hydrated from that row on read, so the wire shape
    # is unchanged even though the row, not the node, owns them.
    device_id: str | None = None
    ieee_address: str | None = None
    last_seen: datetime | None = None
    last_scan: datetime | None = None
    response_time_ms: int | None = None
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}
