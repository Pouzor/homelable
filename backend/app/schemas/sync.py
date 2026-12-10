"""Shared auto-sync fields for every importer's POST /<importer>/config body."""

from pydantic import BaseModel, Field

# Same bounds as the Settings UI's clampSyncInterval (frontend/src/settings).
SYNC_INTERVAL_MIN = 300
SYNC_INTERVAL_MAX = 86400


class SyncConfigBase(BaseModel):
    """`sync_enabled` + `sync_interval`, bounded to 5 min – 24 h for every importer."""

    sync_enabled: bool = False
    sync_interval: int = Field(3600, ge=SYNC_INTERVAL_MIN, le=SYNC_INTERVAL_MAX)
