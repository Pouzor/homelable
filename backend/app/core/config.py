import json
import logging
import re
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import AliasChoices, BaseModel, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger(__name__)


class PortainerInstance(BaseModel):
    """One Portainer server. Credentials are environment-only."""

    name: str
    url: str
    api_key: str
    verify_tls: bool = True

    @field_validator("name", "api_key")
    @classmethod
    def _strip_required(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Portainer instance name and API key must not be blank")
        return value

    @field_validator("name")
    @classmethod
    def _safe_name(cls, value: str) -> str:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", value):
            raise ValueError("Portainer instance names may contain only letters, numbers, dot, underscore and hyphen")
        return value

    @field_validator("url")
    @classmethod
    def _https_origin_only(cls, value: str) -> str:
        value = value.strip()
        try:
            parts = urlsplit(value)
            # Accessing .port also validates malformed port strings.
            _ = parts.port
        except ValueError as exc:
            raise ValueError("PORTAINER_INSTANCES URLs must be valid HTTPS origins") from exc
        if (
            parts.scheme.lower() != "https"
            or not parts.hostname
            or parts.username
            or parts.password
            or parts.query
            or parts.fragment
            or parts.path not in ("", "/")
        ):
            raise ValueError(
                "Portainer URL must be an HTTPS origin without credentials, path, query or fragment"
            )
        return f"https://{parts.netloc}"


class ProxmoxEndpoint(BaseModel):
    """One Proxmox VE endpoint: a standalone server or one node of a cluster.

    ``name`` scopes the synthetic ids, so two servers both called ``pve`` do not
    overwrite each other's rows.
    """

    name: str = ""
    host: str
    port: int = Field(8006, ge=1, le=65535)
    token_id: str
    token_secret: str
    verify_tls: bool = True

    @field_validator("name", "host")
    @classmethod
    def _strip(cls, value: str) -> str:
        return value.strip()


def origin_of(url: str) -> str:
    """`scheme://host[:port]` of an absolute URL, or "" when it has none."""
    parts = urlsplit(url)
    if not parts.scheme or not parts.netloc:
        return ""
    return f"{parts.scheme}://{parts.netloc}"


OIDC_CALLBACK_PATH = "/api/v1/auth/oidc/callback"


def app_base_path_of(redirect_uri: str) -> str:
    """
    Path the SPA is served under (`VITE_BASE_PATH`), read back from OIDC_REDIRECT_URI.

    Always ends with `/`; `/` when the URI is unset, relative, or not a callback URL.
    """
    path = urlsplit(redirect_uri).path
    if not path.endswith(OIDC_CALLBACK_PATH):
        return "/"
    base = path[: -len(OIDC_CALLBACK_PATH)]
    return f"{base}/" if base else "/"

def unquote_env(value: str) -> str:
    """
    Drop one matched pair of surrounding quotes from an env value.

    `$`-carrying secrets are single-quoted in `.env`; podman-compose passes the
    quotes through where Docker Compose strips them.
    """
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    return value


def _read_version() -> str:
    for candidate in [
        Path(__file__).parent.parent.parent.parent / "VERSION",  # repo root (dev)
        Path("/app/VERSION"),                                      # Docker image
    ]:
        if candidate.exists():
            return candidate.read_text().strip()
    return "unknown"

APP_VERSION = _read_version()


# Importers with an auto-sync (`<kind>_sync_enabled` / `<kind>_sync_interval`).
# Must match core.scheduler.SYNC_IMPORTERS.
SYNC_KINDS: tuple[str, ...] = (
    "proxmox", "unraid", "zigbee", "zwave", "unifi", "omada", "tailscale", "snmp", "opnsense", "portainer",
)


class Settings(BaseSettings):
    # Connection config and credentials are env-only: never persisted to
    # scan_config.json nor returned by the API. Only auto-sync activation and
    # import options are persisted (see load_overrides / save_overrides).
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")

    secret_key: str  # Required — set SECRET_KEY in .env
    # Not read by the app: declared so a BACKEND_PORT line in .env is a known key.
    # A string, because Kubernetes may inject BACKEND_PORT=tcp://<ip>:<port>.
    backend_port: str = "8000"
    sqlite_path: str = "./data/homelab.db"
    # Defaults to `uploads/` beside the SQLite DB (see media_dir).
    upload_dir: str = ""
    cors_origins: list[str] = ["http://localhost:5173", "http://localhost:3000"]

    algorithm: str = "HS256"
    access_token_expire_minutes: int = 1440  # 24h

    auth_mode: Literal["local", "oidc"] = "local"
    auth_username: str = "admin"
    auth_password_hash: str = ""

    # OpenID Connect — required only when AUTH_MODE=oidc.
    oidc_discovery_url: str = ""
    oidc_client_id: str = ""
    oidc_client_secret: str = ""
    oidc_redirect_uri: str = ""
    oidc_scopes: str = "openid profile email"
    oidc_cookie_secure: bool = True
    oidc_session_expire_minutes: int = Field(default=480, ge=5, le=1440)
    oidc_transaction_expire_seconds: int = Field(default=600, ge=60, le=3600)

    @model_validator(mode="after")
    def validate_auth_settings(self) -> "Settings":
        # The values that routinely contain a `$`.
        self.secret_key = unquote_env(self.secret_key)
        self.auth_password_hash = unquote_env(self.auth_password_hash)
        self.oidc_client_secret = unquote_env(self.oidc_client_secret)

        h = self.auth_password_hash
        if h and not h.startswith("$2"):
            logger.error(
                "AUTH_PASSWORD_HASH looks invalid (does not start with '$2b$'). "
                "bcrypt hashes contain '$' signs — wrap the value in single quotes "
                "in your .env file: AUTH_PASSWORD_HASH='$2b$12$...'"
            )
        if self.auth_mode == "oidc":
            required = {
                "OIDC_DISCOVERY_URL": self.oidc_discovery_url,
                "OIDC_CLIENT_ID": self.oidc_client_id,
                "OIDC_CLIENT_SECRET": self.oidc_client_secret,
                "OIDC_REDIRECT_URI": self.oidc_redirect_uri,
            }
            missing = [name for name, value in required.items() if not value]
            if missing:
                raise ValueError(f"AUTH_MODE=oidc requires: {', '.join(missing)}")
            if len(self.secret_key.encode("utf-8")) < 32:
                raise ValueError("SECRET_KEY must be at least 32 bytes when AUTH_MODE=oidc")
            if "openid" not in self.oidc_scopes.split():
                raise ValueError("OIDC_SCOPES must contain 'openid'")
            for name, value in {
                "OIDC_DISCOVERY_URL": self.oidc_discovery_url,
                "OIDC_REDIRECT_URI": self.oidc_redirect_uri,
            }.items():
                if not value.startswith(("https://", "http://")):
                    raise ValueError(f"{name} must be an HTTP(S) URL")
            if self.oidc_cookie_secure:
                for name, value in {
                    "OIDC_DISCOVERY_URL": self.oidc_discovery_url,
                    "OIDC_REDIRECT_URI": self.oidc_redirect_uri,
                }.items():
                    if not value.startswith("https://"):
                        raise ValueError(f"{name} must use HTTPS when OIDC_COOKIE_SECURE=true")
            if "*" in self.cors_origins:
                raise ValueError("CORS_ORIGINS cannot contain '*' when AUTH_MODE=oidc")
            app_origin = origin_of(self.oidc_redirect_uri)
            allowed = {value.rstrip("/") for value in self.cors_origins}
            if app_origin and app_origin not in allowed:
                logger.warning(
                    "CORS_ORIGINS does not list %s (the origin of OIDC_REDIRECT_URI). "
                    "The CSRF check accepts that origin anyway, but add it to CORS_ORIGINS "
                    "so browser requests are not rejected: CORS_ORIGINS=[\"%s\"]",
                    app_origin,
                    app_origin,
                )
        return self

    # Scanner
    scanner_ranges: list[str] = ["192.168.1.0/24"]

    # -sV host timeout (s); discovered ports survive it.
    scanner_version_host_timeout: int = 60

    # Deep rescan budget (s), checked between port slices; what was found is kept.
    scanner_deep_host_timeout: int = 2700

    # Deep scan defaults, overridable per scan.
    scanner_http_ranges: list[str] = []
    scanner_http_probe_enabled: bool = False
    scanner_http_verify_tls: bool = False

    status_checker_interval: int = 60
    # Master switch: off sends no probes at all. Env-only, so the UI cannot re-enable it.
    status_checker_enabled: bool = True

    service_check_enabled: bool = False
    service_check_interval: int = 300

    # MCP server → backend auth; empty disables it.
    mcp_service_key: str = ""

    # Public read-only endpoints, each disabled while its key is empty.
    liveview_key: str | None = None

    # Not liveview_key: sharing a canvas must not start serving every document.
    docs_view_key: str | None = None

    homepage_api_key: str = ""

    # Git sync; off while GIT_SYNC_REPO_URL is empty.
    git_sync_repo_url: str = ""
    git_sync_branch: str = "main"
    git_sync_path: str = ""
    git_sync_token: str = ""
    git_sync_username: str = "git"
    git_sync_ssh_key: str = ""
    git_sync_author_name: str = "Homelable"
    git_sync_author_email: str = "homelable@localhost"
    # Mask the password of `scheme://user:password@` URLs in the pushed diagrams,
    # inventory and document settings. Off: everything is pushed as stored.
    git_sync_mask_passwords: bool = False

    # Proxmox VE. token_id is 'user@realm!tokenname' (a PVEAuditor role suffices).
    proxmox_token_id: str = ""
    proxmox_token_secret: str = ""
    proxmox_host: str = ""
    proxmox_port: int = 8006
    proxmox_verify_tls: bool = True
    # Extra endpoints (JSON list), synced alongside PROXMOX_HOST.
    proxmox_endpoints: list[ProxmoxEndpoint] = []
    # Auto-sync imports bridges, guest NIC/VLAN links and storage too (persisted).
    proxmox_sync_include_network: bool = False
    proxmox_sync_enabled: bool = False
    proxmox_sync_interval: int = 3600  # seconds (floor 300 enforced on write)

    # Portainer (read-only Docker inventory). Keys remain in .env only.
    portainer_instances: list[PortainerInstance] = []
    portainer_sync_enabled: bool = False
    portainer_sync_interval: int = 3600

    @field_validator("portainer_instances")
    @classmethod
    def _unique_portainer_names(cls, value: list[PortainerInstance]) -> list[PortainerInstance]:
        names = [instance.name.casefold() for instance in value]
        if len(names) != len(set(names)):
            raise ValueError("PORTAINER_INSTANCES must use unique instance names")
        return value

    # Unraid (Docker containers).
    unraid_api_key: str = ""
    unraid_host: str = ""
    unraid_use_https: bool = False
    unraid_port: int | None = None  # None = 443 for HTTPS, 80 for HTTP
    unraid_verify_tls: bool = False  # Unraid's own certificate is self-signed
    unraid_sync_enabled: bool = False
    unraid_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    unraid_sync_include_offline: bool = True

    # Zigbee2MQTT.
    zigbee_mqtt_host: str = ""
    zigbee_mqtt_port: int = 1883
    zigbee_mqtt_username: str = ""
    zigbee_mqtt_password: str = ""
    zigbee_base_topic: str = "zigbee2mqtt"
    zigbee_mqtt_tls: bool = False
    zigbee_mqtt_tls_insecure: bool = False
    zigbee_sync_enabled: bool = False
    zigbee_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    # Mesh links roughly triple the edge count, hence off by default.
    zigbee_sync_include_mesh_links: bool = False
    # A 200+ device mesh can take minutes to build its networkmap.
    zigbee_networkmap_timeout: int = 300

    # Z-Wave JS UI.
    zwave_mqtt_host: str = ""
    zwave_mqtt_port: int = 1883
    zwave_mqtt_username: str = ""
    zwave_mqtt_password: str = ""
    zwave_prefix: str = "zwave"
    zwave_gateway_name: str = "zwavejs2mqtt"
    zwave_mqtt_tls: bool = False
    zwave_mqtt_tls_insecure: bool = False
    zwave_sync_enabled: bool = False
    zwave_sync_interval: int = 3600  # seconds (floor 300 enforced on write)

    mqtt_response_timeout: int = 300

    # UniFi Network.
    unifi_username: str = Field("", alias="unifi_user", validation_alias=AliasChoices("unifi_username", "unifi_user"))
    unifi_password: str = Field("", alias="unifi_pass", validation_alias=AliasChoices("unifi_password", "unifi_pass"))
    # Wins over username/password; the only option on a Fabric console.
    unifi_api_key: str = ""
    # 443 is UniFi OS; a self-hosted Network application needs 8443.
    unifi_url: str = ""
    unifi_host: str = ""
    unifi_port: int = 443
    unifi_site: str = "default"
    unifi_verify_tls: bool = False
    unifi_sync_enabled: bool = False
    unifi_sync_interval: int = 3600
    # Clients are opt-in: the known list holds every client ever seen, without IP.
    unifi_import_infrastructure: bool = True
    unifi_import_known_clients: bool = False
    unifi_import_active_clients: bool = False

    # TP-Link Omada (Open API). OMADA_ID is required only for a cloud controller.
    omada_url: str = ""
    omada_id: str = ""
    omada_client_id: str = ""
    omada_client_secret: str = ""
    omada_site: str = ""  # blank = every site
    omada_verify_tls: bool = False
    omada_sync_enabled: bool = False
    omada_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    omada_import_infrastructure: bool = True
    omada_import_clients: bool = False

    # OPNsense (its own API: a key pair from System > Access > Users). Read-only.
    opnsense_url: str = ""
    opnsense_api_key: str = ""
    opnsense_api_secret: str = ""
    opnsense_verify_tls: bool = False
    opnsense_sync_enabled: bool = False
    opnsense_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    opnsense_import_infrastructure: bool = True
    opnsense_import_dhcp_clients: bool = True
    opnsense_import_arp_clients: bool = False

    # SNMP / LLDP import. Read-only (GET/GETBULK). The env credential is only
    # ever sent to the hosts listed here.
    snmp_hosts: list[str] = []
    snmp_port: int = 161
    snmp_version: Literal["2c", "3"] = "2c"
    snmp_community: str = ""
    snmp_v3_user: str = ""
    snmp_v3_auth_proto: str = "SHA256"
    snmp_v3_auth_key: str = ""
    snmp_v3_priv_proto: str = "AES"
    snmp_v3_priv_key: str = ""
    snmp_timeout: float = 3.0
    snmp_retries: int = 1
    snmp_sync_enabled: bool = False
    snmp_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    # What the auto-sync and Re-sync now read beyond LLDP (the modal asks each time).
    snmp_import_endpoint_links: bool = True
    snmp_import_unknown_endpoints: bool = False
    snmp_import_edge_port_max_macs: int = 1

    @property
    def snmp_credentials_configured(self) -> bool:
        return bool(self.snmp_v3_user if self.snmp_version == "3" else self.snmp_community)

    # Tailscale: an API token or, preferred, an OAuth client (`devices:core:read`).
    tailscale_api_key: str = ""
    tailscale_oauth_client_id: str = ""
    tailscale_oauth_client_secret: str = ""
    # "-" is the tailnet the credential belongs to.
    tailscale_tailnet: str = "-"
    tailscale_sync_enabled: bool = False
    tailscale_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    tailscale_include_shared: bool = False
    # Empty imports every device.
    tailscale_tag_filter: list[str] = []

    @property
    def tailscale_credentials_configured(self) -> bool:
        return bool(
            self.tailscale_api_key
            or (self.tailscale_oauth_client_id and self.tailscale_oauth_client_secret)
        )

    def _unifi_target(self) -> tuple[str, int | None]:
        """(host, port) from UNIFI_URL, else UNIFI_HOST (which may carry a port or be a URL).

        A bare IPv6 address is left whole; port is None when unset.
        """
        raw = (self.unifi_url or self.unifi_host).strip()
        if self.unifi_url or "://" in raw:
            parsed = urlsplit(raw)
            try:
                port = parsed.port
            except ValueError:
                port = None
            return parsed.hostname or raw, port
        host, sep, port_str = raw.rpartition(":")
        if sep and ":" not in host and port_str.isdigit():
            return host, int(port_str)
        return raw, None

    @property
    def unifi_effective_host(self) -> str:
        """Bare host from UNIFI_URL or UNIFI_HOST, without any port."""
        return self._unifi_target()[0]

    @property
    def omada_effective_url(self) -> str:
        """OMADA_URL normalized like a request URL, or '' when unset or invalid."""
        from app.services.omada_service import normalize_omada_url

        try:
            return normalize_omada_url(self.omada_url) if self.omada_url.strip() else ""
        except ValueError:
            return ""

    @property
    def opnsense_effective_url(self) -> str:
        """OPNSENSE_URL normalized like a request URL, or '' when unset or invalid."""
        from app.services.opnsense_service import normalize_opnsense_url

        try:
            return normalize_opnsense_url(self.opnsense_url) if self.opnsense_url.strip() else ""
        except ValueError:
            return ""

    @property
    def unraid_effective_port(self) -> int:
        """UNRAID_PORT if set, else the default port of the configured scheme."""
        return self.unraid_port or (443 if self.unraid_use_https else 80)

    @property
    def unifi_effective_port(self) -> int:
        """Port written in UNIFI_URL / UNIFI_HOST if any, else UNIFI_PORT."""
        return self._unifi_target()[1] or self.unifi_port

    @property
    def unifi_credentials_configured(self) -> bool:
        """An API key, or a username and a password, is set in the env."""
        return bool(self.unifi_api_key or (self.unifi_username and self.unifi_password))

    def override_path(self) -> Path:
        """The settings saved from the UI (scan ranges, intervals, import toggles)."""
        return self._override_path()

    def _override_path(self) -> Path:
        return Path(self.sqlite_path).parent / "scan_config.json"

    def media_dir(self) -> Path:
        """On-disk folder for uploaded media: UPLOAD_DIR, else beside the SQLite DB."""
        if self.upload_dir:
            return Path(self.upload_dir)
        return Path(self.sqlite_path).parent / "uploads"

    def git_sync_dir(self) -> Path:
        """Working copy of the git sync, on the same volume as the SQLite DB."""
        return Path(self.sqlite_path).parent / "git-sync"

    def load_overrides(self) -> None:
        """Load runtime scan config overrides written by the API."""
        try:
            data = json.loads(self._override_path().read_text())
            if "scanner_ranges" in data:
                self.scanner_ranges = data["scanner_ranges"]
            if "status_checker_interval" in data:
                self.status_checker_interval = int(data["status_checker_interval"])
            if "service_check_enabled" in data:
                self.service_check_enabled = bool(data["service_check_enabled"])
            if "service_check_interval" in data:
                self.service_check_interval = int(data["service_check_interval"])
            if "scanner_http_ranges" in data:
                self.scanner_http_ranges = list(data["scanner_http_ranges"])
            if "scanner_http_probe_enabled" in data:
                self.scanner_http_probe_enabled = bool(data["scanner_http_probe_enabled"])
            if "scanner_http_verify_tls" in data:
                self.scanner_http_verify_tls = bool(data["scanner_http_verify_tls"])
            # Never connection config: it would silently override the env.
            for kind in SYNC_KINDS:
                if f"{kind}_sync_enabled" in data:
                    setattr(self, f"{kind}_sync_enabled", bool(data[f"{kind}_sync_enabled"]))
                if f"{kind}_sync_interval" in data:
                    setattr(self, f"{kind}_sync_interval", int(data[f"{kind}_sync_interval"]))
            if "proxmox_sync_include_network" in data:
                self.proxmox_sync_include_network = bool(data["proxmox_sync_include_network"])
            if "unraid_sync_include_offline" in data:
                self.unraid_sync_include_offline = bool(data["unraid_sync_include_offline"])
            if "zigbee_sync_include_mesh_links" in data:
                self.zigbee_sync_include_mesh_links = bool(data["zigbee_sync_include_mesh_links"])
            for mode in ("infrastructure", "known_clients", "active_clients"):
                key = f"unifi_import_{mode}"
                if key in data:
                    setattr(self, key, bool(data[key]))
            for mode in ("infrastructure", "clients"):
                key = f"omada_import_{mode}"
                if key in data:
                    setattr(self, key, bool(data[key]))
            for mode in ("infrastructure", "dhcp_clients", "arp_clients"):
                key = f"opnsense_import_{mode}"
                if key in data:
                    setattr(self, key, bool(data[key]))
            for mode in ("endpoint_links", "unknown_endpoints"):
                key = f"snmp_import_{mode}"
                if key in data:
                    setattr(self, key, bool(data[key]))
            if "snmp_import_edge_port_max_macs" in data:
                self.snmp_import_edge_port_max_macs = int(data["snmp_import_edge_port_max_macs"])
            if "tailscale_include_shared" in data:
                self.tailscale_include_shared = bool(data["tailscale_include_shared"])
            if "tailscale_tag_filter" in data:
                self.tailscale_tag_filter = [str(t) for t in data["tailscale_tag_filter"] or []]
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError) as exc:
            logger.warning("Ignoring unreadable %s: %s", self._override_path(), exc)

    def save_overrides(self) -> None:
        """Persist scan config so it survives container restarts."""
        self._override_path().parent.mkdir(parents=True, exist_ok=True)
        self._override_path().write_text(json.dumps({
            **{
                f"{kind}_sync_{field}": getattr(self, f"{kind}_sync_{field}")
                for kind in SYNC_KINDS
                for field in ("enabled", "interval")
            },
            "scanner_ranges": self.scanner_ranges,
            "status_checker_interval": self.status_checker_interval,
            "service_check_enabled": self.service_check_enabled,
            "service_check_interval": self.service_check_interval,
            "scanner_http_ranges": self.scanner_http_ranges,
            "scanner_http_probe_enabled": self.scanner_http_probe_enabled,
            "scanner_http_verify_tls": self.scanner_http_verify_tls,
            "proxmox_sync_include_network": self.proxmox_sync_include_network,
            "unraid_sync_include_offline": self.unraid_sync_include_offline,
            "zigbee_sync_include_mesh_links": self.zigbee_sync_include_mesh_links,
            "unifi_import_infrastructure": self.unifi_import_infrastructure,
            "unifi_import_known_clients": self.unifi_import_known_clients,
            "unifi_import_active_clients": self.unifi_import_active_clients,
            "omada_import_infrastructure": self.omada_import_infrastructure,
            "omada_import_clients": self.omada_import_clients,
            "opnsense_import_infrastructure": self.opnsense_import_infrastructure,
            "opnsense_import_dhcp_clients": self.opnsense_import_dhcp_clients,
            "opnsense_import_arp_clients": self.opnsense_import_arp_clients,
            "tailscale_include_shared": self.tailscale_include_shared,
            "tailscale_tag_filter": self.tailscale_tag_filter,
            "snmp_import_endpoint_links": self.snmp_import_endpoint_links,
            "snmp_import_unknown_endpoints": self.snmp_import_unknown_endpoints,
            "snmp_import_edge_port_max_macs": self.snmp_import_edge_port_max_macs,
        }))


def proxmox_sync_endpoints(s: Settings) -> list[ProxmoxEndpoint]:
    """Every fully configured Proxmox endpoint, PROXMOX_HOST first, without host+port repeats."""
    endpoints: list[ProxmoxEndpoint] = []
    if s.proxmox_host and s.proxmox_token_id and s.proxmox_token_secret:
        endpoints.append(ProxmoxEndpoint(
            host=s.proxmox_host,
            port=s.proxmox_port,
            token_id=s.proxmox_token_id,
            token_secret=s.proxmox_token_secret,
            verify_tls=s.proxmox_verify_tls,
        ))
    seen = {(normalize_host(e.host), e.port) for e in endpoints}
    for endpoint in s.proxmox_endpoints:
        key = (normalize_host(endpoint.host), endpoint.port)
        if key in seen:
            continue
        seen.add(key)
        endpoints.append(endpoint)
    return endpoints


def normalize_host(host: str) -> str:
    """Compare-ready host: trimmed, no trailing dot, lowercase."""
    return host.strip().rstrip(".").lower()


settings = Settings()  # type: ignore[call-arg]
