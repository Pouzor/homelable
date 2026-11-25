import json
import logging
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import AliasChoices, BaseModel, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger(__name__)


class ProxmoxEndpoint(BaseModel):
    """One Proxmox VE endpoint: a standalone server or one node of a cluster.

    ``name`` is optional. When set it scopes the synthetic ids of everything
    the endpoint returns (host ``pve-node-{name}-{node}``, guest
    ``pve-{name}-{vmid}``). Without it the ids are built from the Proxmox node
    name alone, so two standalone servers sharing a node name (the installer
    default is ``pve``) and a VMID overwrite each other's inventory rows.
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
    Path the SPA is served under, read back from OIDC_REDIRECT_URI.

    The frontend can be mounted under a prefix (`VITE_BASE_PATH=/homelab/`), and the
    backend only ever learns about it through the callback URL the operator
    configured — `https://home.example/homelab/api/v1/auth/oidc/callback` means the
    app lives at `/homelab/`. Always returns a path with a trailing slash; `/` when
    the URI is unset, relative, or not a callback URL.
    """
    path = urlsplit(redirect_uri).path
    if not path.endswith(OIDC_CALLBACK_PATH):
        return "/"
    base = path[: -len(OIDC_CALLBACK_PATH)]
    return f"{base}/" if base else "/"

def unquote_env(value: str) -> str:
    """
    Drop one matched pair of surrounding quotes from an env value.

    Secrets that contain `$` (bcrypt hashes, most OIDC client secrets) have to be
    single-quoted in `.env`, or Docker Compose eats the `$`. Compose then strips
    those quotes itself when it reads `env_file`, and so does python-dotenv on the
    `env_file=` path — but `podman-compose` (1.0.6) passes them through verbatim,
    so the container receives `'$2b$12$…'`, quotes included, and every bcrypt
    verify fails. Unwrap here rather than asking operators to quote differently
    per container runtime.

    Only a *matched* pair is removed, so a genuinely malformed value still reaches
    the validation below instead of being silently patched up.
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


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")

    secret_key: str  # Required — set SECRET_KEY in .env
    sqlite_path: str = "./data/homelab.db"
    # Uploaded media (floor plans, and future raw image uploads) live on disk,
    # not in the DB. Defaults to a `uploads/` folder next to the SQLite DB so it
    # sits on the same persistent Docker volume. Override with UPLOAD_DIR.
    upload_dir: str = ""
    cors_origins: list[str] = ["http://localhost:5173", "http://localhost:3000"]

    # JWT
    algorithm: str = "HS256"
    access_token_expire_minutes: int = 1440  # 24h

    # Auth — set AUTH_USERNAME and AUTH_PASSWORD_HASH in .env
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
        # Runtime-dependent quoting: see unquote_env. Applied to the three values
        # that routinely contain a `$` and so get quoted in .env.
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

    # Phase-2 version-detection (-sV) host timeout, seconds. Bounds the version
    # pass so a stalling TLS port (e.g. Proxmox 8006) can't hang it. Discovered
    # ports survive a timeout regardless; raise this on slow/overlay networks.
    scanner_version_host_timeout: int = 60

    # Per-device deep rescan: total time budget in seconds, checked between port
    # slices. Unprivileged nmap falls back to a connect scan (-sT), and a host
    # that drops packets makes every filtered port wait out its RTT — the whole
    # range against such a host runs ~20-45 min. When the budget is spent the
    # run keeps what it found and says how much it did not reach. This is NOT an
    # nmap --host-timeout: that one discards a host's results wholesale.
    scanner_deep_host_timeout: int = 2700

    # Deep scan — persisted defaults (overridable per-scan from the scan dialog).
    # http_ranges: extra nmap port ranges, opt-in, no default. Probe + TLS off by default.
    scanner_http_ranges: list[str] = []
    scanner_http_probe_enabled: bool = False
    scanner_http_verify_tls: bool = False

    # Status checker
    status_checker_interval: int = 60
    # Master switch for node and service status checks. False = the checker
    # jobs are never registered and approvals stop defaulting a device to
    # `ping`, so the backend sends no reachability probes at all (for installs
    # where another system owns monitoring). Env-only (STATUS_CHECKER_ENABLED):
    # deliberately not in load_overrides/save_overrides, so the UI cannot
    # switch it back on through scan_config.json.
    status_checker_enabled: bool = True

    # Per-service status checker (independent of node checks). Off by default.
    service_check_enabled: bool = False
    service_check_interval: int = 300

    # MCP service key — set MCP_SERVICE_KEY in .env
    # Used by the MCP server to authenticate against the backend without a user password.
    # Leave empty to disable MCP service key auth.
    mcp_service_key: str = ""

    # Live view — optional read-only public canvas endpoint.
    # Set to a random secret string to enable /api/v1/liveview?key=<value>.
    # Leave unset (or empty) to keep the feature disabled (default).
    liveview_key: str | None = None

    # Documentation view — optional read-only public documentation space.
    # Set to a random secret string to enable /api/v1/docsview?key=<value>.
    # Leave unset (or empty) to keep the feature disabled (default).
    # Its own key, deliberately not liveview_key's: an install already sharing a
    # canvas must not start serving every document because it upgraded.
    docs_view_key: str | None = None

    # Homepage widget — optional read-only stats endpoint for gethomepage.
    # Set to a random secret to enable /api/v1/stats/summary (X-API-Key header).
    # Leave empty to keep the feature disabled (default).
    homepage_api_key: str = ""

    # Git sync — push the documentation and every diagram to a git repository,
    # on an explicit Sync. Env-only, like every connection config: the token is a
    # credential, never persisted by the app nor returned by the API.
    # GIT_SYNC_REPO_URL empty = the feature is off.
    git_sync_repo_url: str = ""
    git_sync_branch: str = "main"
    # Folder inside the repository the sync writes to; empty = repository root.
    git_sync_path: str = ""
    # HTTPS auth: a personal access token, sent as basic auth with this username.
    git_sync_token: str = ""
    git_sync_username: str = "git"
    # SSH auth: path to a private key readable by the backend (a deploy key).
    git_sync_ssh_key: str = ""
    git_sync_author_name: str = "Homelable"
    git_sync_author_email: str = "homelable@localhost"

    # Proxmox VE import.
    # Token = a real credential → env/.env ONLY, never persisted by the app to
    # scan_config.json and never returned by the API. token_id is
    # 'user@realm!tokenname'; use a read-only PVEAuditor role.
    proxmox_token_id: str = ""
    proxmox_token_secret: str = ""
    # Connection config is env-only; only the auto-sync activation is persisted.
    proxmox_host: str = ""
    proxmox_port: int = 8006
    proxmox_verify_tls: bool = True
    # More endpoints, as a JSON list of ProxmoxEndpoint (PROXMOX_ENDPOINTS).
    # Synced alongside the single PROXMOX_HOST endpoint above, which stays
    # supported as-is.
    proxmox_endpoints: list[ProxmoxEndpoint] = []
    proxmox_sync_enabled: bool = False
    proxmox_sync_interval: int = 3600  # seconds (floor 300 enforced on write)

    # Unraid import (Docker containers). Same rules as Proxmox: the API key is a
    # credential -> env/.env ONLY, never persisted by the app and never returned
    # by the API. Connection config is env-only; only the auto-sync activation
    # is persisted.
    unraid_api_key: str = ""
    unraid_host: str = ""
    # Unraid serves plain HTTP unless "Use SSL/TLS" is turned on in its settings.
    unraid_use_https: bool = False
    unraid_port: int | None = None  # None = 443 for HTTPS, 80 for HTTP
    unraid_verify_tls: bool = False  # Unraid's own certificate is self-signed
    unraid_sync_enabled: bool = False
    unraid_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    # Import stopped containers on auto-sync / sync-now too.
    unraid_sync_include_offline: bool = True

    # Zigbee2MQTT auto-sync import.
    # MQTT credentials are secrets → env/.env ONLY, never persisted by the app to
    # scan_config.json and never returned by the API. Only the auto-sync
    # activation (enabled + interval) is persisted; connection config is env-only.
    zigbee_mqtt_host: str = ""
    zigbee_mqtt_port: int = 1883
    zigbee_mqtt_username: str = ""
    zigbee_mqtt_password: str = ""
    zigbee_base_topic: str = "zigbee2mqtt"
    zigbee_mqtt_tls: bool = False
    zigbee_mqtt_tls_insecure: bool = False
    zigbee_sync_enabled: bool = False
    zigbee_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    # Also import the neighbour (mesh) links on auto-sync / sync-now, not only the
    # parent tree. Off by default — a mesh multiplies the edge count ~3x.
    zigbee_sync_include_mesh_links: bool = False
    # Seconds to wait for the Z2M bridge to answer a networkmap request. A mesh
    # of 200+ devices can take several minutes to build the map, so raise this
    # if imports fail with "Timed out waiting for networkmap response".
    zigbee_networkmap_timeout: int = 300

    # Z-Wave JS UI (zwavejs2mqtt) auto-sync import. Same secret/env rules.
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

    # Seconds to wait for any MQTT gateway request/response round-trip
    # (the Z-Wave node dump today). Same rationale as the Zigbee twin above.
    mqtt_response_timeout: int = 300

    # UniFi Network Controller import.
    # Credentials are secrets → env/.env ONLY, never persisted.
    # Accepts UNIFI_USER or UNIFI_USERNAME; UNIFI_PASS or UNIFI_PASSWORD.
    unifi_username: str = Field("", alias="unifi_user", validation_alias=AliasChoices("unifi_username", "unifi_user"))
    unifi_password: str = Field("", alias="unifi_pass", validation_alias=AliasChoices("unifi_password", "unifi_pass"))
    # API key (Network → Settings → Control Plane → Integrations). Wins over
    # the username/password when set; the only option on a Fabric console,
    # which holds no local users (#612).
    unifi_api_key: str = ""
    # Connection config is env-only; only the auto-sync activation and import
    # modes are persisted. Accepts UNIFI_URL (full URL) or UNIFI_HOST (host/IP,
    # optionally host:port). 443 is UniFi OS (UDM, UCG, Cloud Gateway); a
    # self-hosted Network application needs UNIFI_PORT=8443.
    unifi_url: str = ""
    unifi_host: str = ""
    unifi_port: int = 443
    unifi_site: str = "default"
    unifi_verify_tls: bool = False
    unifi_sync_enabled: bool = False
    unifi_sync_interval: int = 3600
    # Which controller inventories to import. Clients are opt-in: list/user
    # holds every client ever seen and carries no IP.
    unifi_import_infrastructure: bool = True
    unifi_import_known_clients: bool = False
    unifi_import_active_clients: bool = False

    # TP-Link Omada SDN Controller import, over the controller's Open API.
    # The client secret is a credential → env/.env ONLY, never persisted by the
    # app and never returned by the API. Connection config is env-only; only
    # the auto-sync activation and import modes are persisted. OMADA_ID may be
    # left blank for a local controller, which publishes it; a cloud-based
    # controller needs it set.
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

    # Tailscale import. Credentials are secrets -> env/.env ONLY, never persisted
    # and never returned by the API. Either an API access token or an OAuth
    # client (id + secret, scope `devices:core:read`) — the OAuth client is
    # preferred: it does not expire and cannot write.
    tailscale_api_key: str = ""
    tailscale_oauth_client_id: str = ""
    tailscale_oauth_client_secret: str = ""
    # "-" is the tailnet the credential belongs to.
    tailscale_tailnet: str = "-"
    tailscale_sync_enabled: bool = False
    tailscale_sync_interval: int = 3600  # seconds (floor 300 enforced on write)
    # Devices shared in from another tailnet. Off: they are someone else's.
    tailscale_include_shared: bool = False
    # Import only devices carrying one of these tags (e.g. ["tag:server"]).
    # Empty imports every device.
    tailscale_tag_filter: list[str] = []

    @property
    def tailscale_credentials_configured(self) -> bool:
        return bool(
            self.tailscale_api_key
            or (self.tailscale_oauth_client_id and self.tailscale_oauth_client_secret)
        )

    def _unifi_target(self) -> tuple[str, int | None]:
        """(host, port) from UNIFI_URL, else UNIFI_HOST; port is None when unset.

        UNIFI_HOST may carry a port (`10.0.0.1:443`) or be a pasted URL — joining
        it with UNIFI_PORT as-is built `10.0.0.1:443:8443` (#551). A bare IPv6
        address (several colons) is left whole.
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

    def _override_path(self) -> Path:
        return Path(self.sqlite_path).parent / "scan_config.json"

    def media_dir(self) -> Path:
        """On-disk folder for uploaded media. Sits on the same persistent
        volume as the SQLite DB unless UPLOAD_DIR is set."""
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
            # Proxmox auto-sync activation only. Connection config (host, port,
            # token, verify_tls) is env-only by design — never read from or
            # written to this file. Persisting host here previously created a
            # dual source of truth that silently clobbered PROXMOX_HOST.
            if "proxmox_sync_enabled" in data:
                self.proxmox_sync_enabled = bool(data["proxmox_sync_enabled"])
            if "proxmox_sync_interval" in data:
                self.proxmox_sync_interval = int(data["proxmox_sync_interval"])
            # Unraid: auto-sync activation only, same reason as Proxmox.
            if "unraid_sync_enabled" in data:
                self.unraid_sync_enabled = bool(data["unraid_sync_enabled"])
            if "unraid_sync_interval" in data:
                self.unraid_sync_interval = int(data["unraid_sync_interval"])
            if "unraid_sync_include_offline" in data:
                self.unraid_sync_include_offline = bool(data["unraid_sync_include_offline"])
            # Zigbee/Z-Wave: only the auto-sync activation is persisted. MQTT
            # connection config (host, port, credentials, topic, tls) is env-only
            # by design — never read from or written to this file.
            if "zigbee_sync_enabled" in data:
                self.zigbee_sync_enabled = bool(data["zigbee_sync_enabled"])
            if "zigbee_sync_interval" in data:
                self.zigbee_sync_interval = int(data["zigbee_sync_interval"])
            if "zigbee_sync_include_mesh_links" in data:
                self.zigbee_sync_include_mesh_links = bool(data["zigbee_sync_include_mesh_links"])
            if "zwave_sync_enabled" in data:
                self.zwave_sync_enabled = bool(data["zwave_sync_enabled"])
            if "zwave_sync_interval" in data:
                self.zwave_sync_interval = int(data["zwave_sync_interval"])
            # UniFi: auto-sync activation and import modes only. Connection
            # config (host, port, site, verify_tls) is env-only, same reason
            # as Proxmox: a persisted empty host clobbered UNIFI_HOST.
            if "unifi_sync_enabled" in data:
                self.unifi_sync_enabled = bool(data["unifi_sync_enabled"])
            if "unifi_sync_interval" in data:
                self.unifi_sync_interval = int(data["unifi_sync_interval"])
            for mode in ("infrastructure", "known_clients", "active_clients"):
                key = f"unifi_import_{mode}"
                if key in data:
                    setattr(self, key, bool(data[key]))
            # Omada: auto-sync activation and import modes only, same reason.
            if "omada_sync_enabled" in data:
                self.omada_sync_enabled = bool(data["omada_sync_enabled"])
            if "omada_sync_interval" in data:
                self.omada_sync_interval = int(data["omada_sync_interval"])
            for mode in ("infrastructure", "clients"):
                key = f"omada_import_{mode}"
                if key in data:
                    setattr(self, key, bool(data[key]))
            # Tailscale: auto-sync activation and import filters only. The
            # credentials and the tailnet are env-only.
            if "tailscale_sync_enabled" in data:
                self.tailscale_sync_enabled = bool(data["tailscale_sync_enabled"])
            if "tailscale_sync_interval" in data:
                self.tailscale_sync_interval = int(data["tailscale_sync_interval"])
            if "tailscale_include_shared" in data:
                self.tailscale_include_shared = bool(data["tailscale_include_shared"])
            if "tailscale_tag_filter" in data:
                self.tailscale_tag_filter = [str(t) for t in data["tailscale_tag_filter"] or []]
        except Exception:
            pass

    def save_overrides(self) -> None:
        """Persist scan config so it survives container restarts."""
        self._override_path().parent.mkdir(parents=True, exist_ok=True)
        self._override_path().write_text(json.dumps({
            "scanner_ranges": self.scanner_ranges,
            "status_checker_interval": self.status_checker_interval,
            "service_check_enabled": self.service_check_enabled,
            "service_check_interval": self.service_check_interval,
            "scanner_http_ranges": self.scanner_http_ranges,
            "scanner_http_probe_enabled": self.scanner_http_probe_enabled,
            "scanner_http_verify_tls": self.scanner_http_verify_tls,
            # Proxmox: only the auto-sync activation is persisted. Connection
            # config (host, port, token, verify_tls) is env-only and must never
            # be written to disk — that is the single source of truth.
            "proxmox_sync_enabled": self.proxmox_sync_enabled,
            "proxmox_sync_interval": self.proxmox_sync_interval,
            # Unraid: only the auto-sync activation. Host/port/key/verify_tls
            # are env-only.
            "unraid_sync_enabled": self.unraid_sync_enabled,
            "unraid_sync_interval": self.unraid_sync_interval,
            "unraid_sync_include_offline": self.unraid_sync_include_offline,
            # Zigbee/Z-Wave: only the auto-sync activation is persisted. MQTT
            # connection config (host/port/credentials/topic/tls) is env-only.
            "zigbee_sync_enabled": self.zigbee_sync_enabled,
            "zigbee_sync_interval": self.zigbee_sync_interval,
            "zigbee_sync_include_mesh_links": self.zigbee_sync_include_mesh_links,
            "zwave_sync_enabled": self.zwave_sync_enabled,
            "zwave_sync_interval": self.zwave_sync_interval,
            # UniFi: auto-sync activation and import modes only. Connection
            # config (host/port/site/verify_tls) and credentials are env-only.
            "unifi_sync_enabled": self.unifi_sync_enabled,
            "unifi_sync_interval": self.unifi_sync_interval,
            "unifi_import_infrastructure": self.unifi_import_infrastructure,
            "unifi_import_known_clients": self.unifi_import_known_clients,
            "unifi_import_active_clients": self.unifi_import_active_clients,
            # Omada: auto-sync activation and import modes only. Connection
            # config (url/omada id/site/verify_tls) and credentials are env-only.
            "omada_sync_enabled": self.omada_sync_enabled,
            "omada_sync_interval": self.omada_sync_interval,
            "omada_import_infrastructure": self.omada_import_infrastructure,
            "omada_import_clients": self.omada_import_clients,
            # Tailscale: auto-sync activation and import filters only. The
            # credentials and the tailnet are env-only.
            "tailscale_sync_enabled": self.tailscale_sync_enabled,
            "tailscale_sync_interval": self.tailscale_sync_interval,
            "tailscale_include_shared": self.tailscale_include_shared,
            "tailscale_tag_filter": self.tailscale_tag_filter,
        }))


def proxmox_sync_endpoints(s: Settings) -> list[ProxmoxEndpoint]:
    """Every fully configured Proxmox endpoint, the legacy single one first.

    The legacy ``PROXMOX_HOST`` / ``PROXMOX_TOKEN_*`` endpoint counts only with
    a host and both token fields. A ``PROXMOX_ENDPOINTS`` entry repeating an
    endpoint already listed (same host and port) is dropped, so a server is
    never synced twice per run.
    """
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
