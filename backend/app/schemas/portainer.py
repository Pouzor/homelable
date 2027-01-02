"""Pydantic response schemas for the read-only Portainer importer."""

from pydantic import BaseModel, Field

from app.schemas.sync import SyncConfigBase


class PortainerInstanceInfo(BaseModel):
    name: str
    url: str
    verify_tls: bool


class PortainerCountsOut(BaseModel):
    instances: int = 0
    environments: int = 0
    stacks: int = 0
    containers: int = 0


class PortainerTestConnectionResponse(BaseModel):
    connected: bool
    message: str
    counts: PortainerCountsOut | None = None


class PortainerImportResponse(BaseModel):
    device_count: int
    pending_created: int
    pending_updated: int
    links_recorded: int
    environments: int
    stacks: int
    containers: int
    notice: str | None = None


class PortainerConfig(BaseModel):
    configured: bool
    instances: list[PortainerInstanceInfo] = Field(default_factory=list)
    api_keys_configured: bool
    sync_enabled: bool
    sync_interval: int = Field(3600, ge=300)


class PortainerSyncConfig(SyncConfigBase):
    sync_enabled: bool
