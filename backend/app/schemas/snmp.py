"""Pydantic v2 schemas for the SNMP / LLDP import."""

import re
from typing import Literal

from pydantic import BaseModel, Field, field_validator

# A host is an IPv4/IPv6 address or a DNS name: nothing else reaches the socket.
_HOST = re.compile(r"^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.?)+$|^[0-9A-Fa-f:.]+$")
MAX_TARGETS = 32


class SnmpCredentials(BaseModel):
    """A v2c community, or a v3 USM user. Blank fields fall back to nothing:
    a request either brings a complete credential or leans on the server's."""

    version: Literal["2c", "3"] = "2c"
    community: str | None = None
    v3_user: str | None = None
    v3_auth_protocol: Literal["MD5", "SHA", "SHA224", "SHA256", "SHA384", "SHA512"] = "SHA256"
    v3_auth_key: str | None = None
    v3_priv_protocol: Literal["none", "DES", "3DES", "AES", "AES192", "AES256"] = "AES"
    v3_priv_key: str | None = None


class SnmpConnectionRequest(BaseModel):
    targets: list[str] = Field(
        ..., min_length=1, description="Switches / routers to walk, one host or IP each"
    )
    port: int = Field(161, ge=1, le=65535)
    credentials: SnmpCredentials | None = Field(
        None, description="Omit to use the server's SNMP credential (only for its SNMP_HOSTS)"
    )

    @field_validator("targets")
    @classmethod
    def _clean_targets(cls, value: list[str]) -> list[str]:
        hosts = list(dict.fromkeys(h.strip() for h in value if h and h.strip()))
        if not hosts:
            raise ValueError("Enter at least one SNMP target.")
        if len(hosts) > MAX_TARGETS:
            raise ValueError(f"At most {MAX_TARGETS} SNMP targets per import.")
        for host in hosts:
            if len(host) > 253 or not _HOST.match(host):
                raise ValueError(f"Not a host name or IP address: {host!r}")
        return hosts


class SnmpTargetResult(BaseModel):
    host: str
    ok: bool
    error: str | None = None
    name: str | None = None
    neighbours: int = 0


class SnmpTestConnectionResponse(BaseModel):
    connected: bool
    message: str
    targets: list[SnmpTargetResult] = Field(default_factory=list)


class SnmpImportResponse(BaseModel):
    device_count: int
    pending_created: int
    pending_updated: int
    link_count: int
    targets: list[SnmpTargetResult] = Field(default_factory=list)


class SnmpConfig(BaseModel):
    """What the server env holds, for the import form. Never a secret."""

    hosts: list[str]
    port: int
    version: Literal["2c", "3"]
    credentials_configured: bool
