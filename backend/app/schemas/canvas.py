from typing import Any

from pydantic import BaseModel, Field, ValidationInfo, field_validator, model_validator

from app.schemas.edges import EdgeResponse
from app.schemas.nodes import DESCRIPTION_FIELD_DOC, LEGEND_TYPE, LegendConfig, NodeResponse
from app.schemas.utils import (
    SIDES,
    clamp_handles,
    normalize_animated,
    normalize_marker,
    normalize_port_labels,
    prune_port_labels,
)


class NodeSave(BaseModel):
    id: str
    type: str
    label: str
    # Round-tripped so a save keeps the node pointed at its inventory row. The
    # device fields below are still accepted at their canvas values and routed
    # to that row server-side.
    device_id: str | None = None
    # Which device facts this canvas edited since it loaded them, if the client
    # tracked that. The payload always carries a *full* copy of the device — it
    # was hydrated from the inventory row on load — so without this a save made
    # for nothing but a moved node would rewrite the row from a snapshot that may
    # be hours old. `None` (an older client, an import, the MCP server) keeps the
    # previous behaviour: every fact is a candidate write.
    changed_facts: list[str] | None = None
    # Which plain-value facts this canvas emptied since it loaded them. A blank
    # never overwrites the row on its own (the node may just not carry the fact),
    # so a deliberate clear has to be named. Honoured only on the row the node
    # is already linked to.
    cleared_facts: list[str] = Field(default_factory=list)
    hostname: str | None = None
    ip: str | None = None
    mac: str | None = None
    os: str | None = None
    status: str = "unknown"
    check_method: str | None = None
    check_target: str | None = None
    services: list[Any] = []
    notes: str | None = None
    # Canvas furniture only: the zone or group's own description. Furniture has no
    # inventory row, so this is the one place the text can live.
    description: str | None = Field(default=None, description=DESCRIPTION_FIELD_DOC)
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
    port_labels: dict[str, str] | None = None
    properties: list[Any] = []
    # Legend furniture only; dropped on every other type.
    legend: LegendConfig | None = None
    width: float | None = None
    height: float | None = None
    bottom_handles: int = 1
    top_handles: int = 1
    left_handles: int = 0
    right_handles: int = 0
    pos_x: float = 0
    pos_y: float = 0

    # Same 0..64 clamp the create/update schemas apply, so a full-canvas save
    # cannot store a count the renderer would silently narrow.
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
    def drop_unreachable_port_labels(self) -> "NodeSave":
        """Same pruning as `NodeBase`: no label outlives its connection point."""
        counts = {side: getattr(self, f"{side}_handles") for side in SIDES}
        self.port_labels = prune_port_labels(self.port_labels, counts)
        return self

    @model_validator(mode="after")
    def legend_only_on_legend(self) -> "NodeSave":
        if self.type != LEGEND_TYPE:
            self.legend = None
        return self

    @model_validator(mode="after")
    def drop_self_parent(self) -> "NodeSave":
        """A node can never be its own parent (the canvas assumes an acyclic tree).

        Dropped rather than rejected, so a canvas already carrying one still saves.
        """
        if self.parent_id is not None and self.parent_id == self.id:
            self.parent_id = None
        return self


class EdgeSave(BaseModel):
    id: str
    source: str
    target: str
    type: str = "ethernet"
    label: str | None = None
    vlan_id: int | None = None
    speed: str | None = None
    # Must be listed here too, or a canvas save would null the stored LQI.
    lqi: int | None = None
    # Same: a save would otherwise turn every discovered edge into a hand-drawn one.
    discovery_source: str | None = None
    custom_color: str | None = None
    path_style: str | None = None
    line_style: str | None = None
    width_mult: float | None = None
    animated: str = 'none'
    marker_start: str = 'none'
    marker_end: str = 'none'
    source_handle: str | None = None
    target_handle: str | None = None
    waypoints: list[dict[str, float]] | None = None

    @field_validator('animated', mode='before')
    @classmethod
    def validate_animated(cls, v: object) -> str:
        return normalize_animated(v)

    @field_validator('marker_start', 'marker_end', mode='before')
    @classmethod
    def validate_marker(cls, v: object) -> str:
        return normalize_marker(v)


class CanvasSaveRequest(BaseModel):
    nodes: list[NodeSave] = []
    edges: list[EdgeSave] = []
    viewport: dict[str, Any] = {}
    custom_style: dict[str, Any] | None = None
    design_id: str | None = None


class CanvasStateResponse(BaseModel):
    nodes: list[NodeResponse]
    edges: list[EdgeResponse]
    viewport: dict[str, Any]
    custom_style: dict[str, Any] | None = None
    # True once this design's canvas has ever been persisted (a CanvasState row
    # exists). Lets the frontend tell a brand-new user (show demo) apart from one
    # who intentionally cleared their canvas (keep it empty). False also for a
    # missing/uninitialized design.
    initialized: bool = False
