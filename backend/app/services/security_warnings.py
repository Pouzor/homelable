"""Default or weak credentials still configured, reported to the signed-in user."""

from functools import lru_cache

from app.core.config import settings
from app.core.security import verify_password

DEFAULT_ADMIN_PASSWORD = "default_admin_password"
WEAK_SECRET_KEY = "weak_secret_key"
DEFAULT_MCP_SERVICE_KEY = "default_mcp_service_key"

# The values `.env.example` ships.
_EXAMPLE_SECRET_KEYS = frozenset({"change_me_in_production"})
_EXAMPLE_MCP_SERVICE_KEYS = frozenset({"svc_changeme"})
_DEFAULT_PASSWORD = "admin"
_MIN_SECRET_KEY_BYTES = 32


@lru_cache(maxsize=4)
def _is_default_password(password_hash: str) -> bool:
    # Cached per hash: a bcrypt check costs a quarter of a second.
    return verify_password(_DEFAULT_PASSWORD, password_hash)


def security_warnings() -> list[str]:
    warnings: list[str] = []
    if settings.auth_mode == "local" and _is_default_password(settings.auth_password_hash):
        warnings.append(DEFAULT_ADMIN_PASSWORD)
    secret = settings.secret_key
    if secret in _EXAMPLE_SECRET_KEYS or len(secret.encode("utf-8")) < _MIN_SECRET_KEY_BYTES:
        warnings.append(WEAK_SECRET_KEY)
    if settings.mcp_service_key in _EXAMPLE_MCP_SERVICE_KEYS:
        warnings.append(DEFAULT_MCP_SERVICE_KEY)
    return warnings
