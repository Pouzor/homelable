"""Pydantic v2 schemas for the OPNsense import."""

from pydantic import BaseModel, Field, field_validator, model_validator

from app.schemas.sync import SyncConfigBase
from app.services.opnsense_service import normalize_opnsense_url


class OpnsenseImportModes(BaseModel):
    """Which of the firewall's lists to import.

    ARP-only hosts are opt-in: the table also lists whatever passed by
    recently, and gives them no name.
    """

    infrastructure: bool = Field(True, description="The firewall itself, with its interfaces")
    dhcp_clients: bool = Field(True, description="Every MAC holding a DHCP lease")
    arp_clients: bool = Field(False, description="Hosts only the ARP table knows (fixed addresses)")

    @model_validator(mode="after")
    def _at_least_one(self) -> "OpnsenseImportModes":
        if not (self.infrastructure or self.dhcp_clients or self.arp_clients):
            raise ValueError("Select at least one OPNsense source to import.")
        return self


def _default_modes() -> OpnsenseImportModes:
    return OpnsenseImportModes(infrastructure=True, dhcp_clients=True, arp_clients=False)


class OpnsenseConnectionRequest(BaseModel):
    url: str = Field(..., description="The OPNsense web GUI address, e.g. https://192.168.1.1")
    api_key: str | None = Field(None, description="API key (falls back to the server env for OPNSENSE_URL)")
    api_secret: str | None = Field(None, description="API secret (falls back to the server env for OPNSENSE_URL)")
    verify_tls: bool = Field(False, description="Verify the TLS certificate (off for the default self-signed one)")
    modes: OpnsenseImportModes = Field(default_factory=_default_modes)

    @field_validator("url")
    @classmethod
    def _normalize_url(cls, value: str) -> str:
        return normalize_opnsense_url(value)


class OpnsenseCountsOut(BaseModel):
    infrastructure: int = 0
    clients: int = 0
    # The DHCP servers that hold leases (dnsmasq, kea, isc).
    dhcp_servers: list[str] = Field(default_factory=list)


class OpnsenseTestConnectionResponse(BaseModel):
    connected: bool
    message: str
    counts: OpnsenseCountsOut | None = None


class OpnsenseImportResponse(BaseModel):
    device_count: int
    pending_created: int
    pending_updated: int
    infra_count: int = 0
    client_count: int = 0


class OpnsenseConfig(BaseModel):
    url: str
    verify_tls: bool
    sync_enabled: bool
    sync_interval: int
    credentials_configured: bool
    modes: OpnsenseImportModes


class OpnsenseSyncConfig(SyncConfigBase):
    sync_enabled: bool  # required here, unlike the base
    modes: OpnsenseImportModes = Field(default_factory=_default_modes)
