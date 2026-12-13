"""Pydantic v2 schemas for Proxmox VE import.

Token fields are accepted on requests only and are optional — when omitted the
backend falls back to the server-configured token (env). No response schema ever
carries a token; secrets are kept out of responses by structural omission.
"""

from pydantic import BaseModel, Field

from app.schemas.sync import SyncConfigBase


class ProxmoxConnectionRequest(BaseModel):
    host: str = Field(..., description="Proxmox VE host or IP")
    port: int = Field(8006, ge=1, le=65535, description="Proxmox API port")
    token_id: str | None = Field(
        None, description="API token id 'user@realm!tokenname' (falls back to server env)"
    )
    token_secret: str | None = Field(
        None, description="API token secret (falls back to server env)"
    )
    verify_tls: bool = Field(True, description="Verify the Proxmox TLS certificate")
    include_network: bool = Field(
        False,
        description=(
            "Also import each host's bridges, wire guests to them (VLAN tag on "
            "the link) and list storage. Inventory imports only; off by default."
        ),
    )


class ProxmoxTestConnectionResponse(BaseModel):
    connected: bool
    message: str


class ProxmoxNodeOut(BaseModel):
    """A homelable-ready node representation of a Proxmox host / VM / LXC."""

    id: str
    label: str
    type: str  # proxmox | vm | lxc
    ieee_address: str
    hostname: str | None = None
    ip: str | None = None
    status: str
    cpu_count: int | None = None
    ram_gb: float | None = None
    disk_gb: float | None = None
    vendor: str | None = None
    model: str | None = None
    parent_ieee: str | None = None
    # The Device Inventory row this node draws, stamped by the import. The
    # canvas carries it back on save so the node links to that row rather
    # than minting a second one for the same device.
    device_id: str | None = None


class ProxmoxEdgeOut(BaseModel):
    source: str
    target: str


class ProxmoxImportResponse(BaseModel):
    nodes: list[ProxmoxNodeOut]
    edges: list[ProxmoxEdgeOut]
    device_count: int


class ProxmoxImportPendingResponse(BaseModel):
    """Result of importing a Proxmox inventory into the pending section."""

    pending_created: int
    pending_updated: int
    links_recorded: int
    device_count: int


class ProxmoxEndpointOut(BaseModel):
    """One env-configured endpoint, for display. Never carries its token."""

    name: str = ""
    host: str
    port: int
    verify_tls: bool = True


class ProxmoxConfig(BaseModel):
    """Non-secret Proxmox connection + auto-sync config (GET response).

    Connection fields (host/port/verify_tls) are env-only and read-only here —
    surfaced for display. ``host``/``port``/``verify_tls`` are the legacy
    ``PROXMOX_HOST`` endpoint; ``endpoints`` lists every endpoint auto-sync
    covers (that one included). ``token_configured`` reflects whether a
    server-side token is present. Never carries a token itself."""

    host: str = ""
    port: int = Field(8006, ge=1, le=65535)
    verify_tls: bool = True
    sync_enabled: bool = False
    sync_interval: int = Field(3600, ge=300)
    include_network: bool = False
    token_configured: bool = False
    endpoints: list[ProxmoxEndpointOut] = []


class ProxmoxSyncConfig(SyncConfigBase):
    """User-editable auto-sync config (POST body). The ONLY persisted Proxmox
    settings. Connection fields (host/port/token/verify_tls) are env-only and
    are deliberately not accepted here."""

    # Bridges, VLAN-tagged guest links and storage, like the import dialog's checkbox.
    include_network: bool = False
