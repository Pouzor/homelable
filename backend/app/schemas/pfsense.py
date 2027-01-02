"""Pydantic v2 schemas for the pfSense import."""

from pydantic import BaseModel, Field, field_validator, model_validator

from app.schemas.sync import SyncConfigBase
from app.services.pfsense_service import normalize_pfsense_url


class PfsenseImportModes(BaseModel):
    """Which of the firewall's lists to import.

    ARP-only hosts are opt-in: the table also lists whatever passed by
    recently, and gives them no name.
    """

    infrastructure: bool = Field(True, description="The firewall itself, with its interfaces")
    dhcp_clients: bool = Field(True, description="Every MAC holding a DHCP lease")
    arp_clients: bool = Field(False, description="Hosts only the ARP table knows (fixed addresses)")

    @model_validator(mode="after")
    def _at_least_one(self) -> "PfsenseImportModes":
        if not (self.infrastructure or self.dhcp_clients or self.arp_clients):
            raise ValueError("Select at least one pfSense source to import.")
        return self


def _default_modes() -> PfsenseImportModes:
    return PfsenseImportModes(infrastructure=True, dhcp_clients=True, arp_clients=False)


class PfsenseConnectionRequest(BaseModel):
    url: str = Field(..., description="The pfSense web GUI address, e.g. https://192.168.1.1")
    api_key: str | None = Field(None, description="REST API key (falls back to the server env for PFSENSE_URL)")
    verify_tls: bool = Field(False, description="Verify the TLS certificate (off for the default self-signed one)")
    modes: PfsenseImportModes = Field(default_factory=_default_modes)

    @field_validator("url")
    @classmethod
    def _normalize_url(cls, value: str) -> str:
        return normalize_pfsense_url(value)


class PfsenseCountsOut(BaseModel):
    infrastructure: int = 0
    clients: int = 0


class PfsenseTestConnectionResponse(BaseModel):
    connected: bool
    message: str
    counts: PfsenseCountsOut | None = None


class PfsenseImportResponse(BaseModel):
    device_count: int
    pending_created: int
    pending_updated: int
    infra_count: int = 0
    client_count: int = 0


class PfsenseConfig(BaseModel):
    url: str
    verify_tls: bool
    sync_enabled: bool
    sync_interval: int
    credentials_configured: bool
    modes: PfsenseImportModes


class PfsenseSyncConfig(SyncConfigBase):
    sync_enabled: bool  # required here, unlike the base
    modes: PfsenseImportModes = Field(default_factory=_default_modes)
