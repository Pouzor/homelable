"""GET /api/v1/auth/security-warnings — default or weak credentials still in use."""

import pytest
from httpx import AsyncClient

from app.core.config import settings
from app.core.security import create_access_token, hash_password

STRONG_SECRET = "a" * 40


@pytest.fixture
def secure_settings(monkeypatch):
    """A configuration with nothing to warn about; each test weakens one value."""
    monkeypatch.setattr(settings, "auth_mode", "local")
    monkeypatch.setattr(settings, "auth_password_hash", hash_password("a-real-password"))
    monkeypatch.setattr(settings, "secret_key", STRONG_SECRET)
    monkeypatch.setattr(settings, "mcp_service_key", "svc_0123456789abcdef")


async def _warnings(client: AsyncClient) -> list[str]:
    # Signed now, after the test has settled on its SECRET_KEY.
    headers = {"Authorization": f"Bearer {create_access_token('admin')}"}
    res = await client.get("/api/v1/auth/security-warnings", headers=headers)
    assert res.status_code == 200
    return res.json()["warnings"]


async def test_requires_authentication(client: AsyncClient):
    res = await client.get("/api/v1/auth/security-warnings")
    assert res.status_code == 401


async def test_nothing_to_report_on_a_hardened_install(client: AsyncClient, secure_settings):
    assert await _warnings(client) == []


async def test_reports_the_default_admin_password(client: AsyncClient, secure_settings, monkeypatch):
    monkeypatch.setattr(settings, "auth_password_hash", hash_password("admin"))
    assert await _warnings(client) == ["default_admin_password"]


async def test_the_shipped_example_hash_counts_as_the_default_password(
    client: AsyncClient, secure_settings, monkeypatch
):
    example_hash = "$2b$12$RtMbyw17l4N5UGzeXMNAWuzCaVV.XFBY7ZetWheQhxcBDcxahapkG"
    monkeypatch.setattr(settings, "auth_password_hash", example_hash)
    assert await _warnings(client) == ["default_admin_password"]


async def test_password_is_not_checked_in_oidc_mode(client: AsyncClient, secure_settings, monkeypatch):
    monkeypatch.setattr(settings, "auth_password_hash", hash_password("admin"))
    monkeypatch.setattr(settings, "auth_mode", "oidc")
    assert "default_admin_password" not in await _warnings(client)


@pytest.mark.parametrize("secret", ["change_me_in_production", "short-but-random"])
async def test_reports_an_example_or_short_secret_key(
    client: AsyncClient, secure_settings, monkeypatch, secret
):
    monkeypatch.setattr(settings, "secret_key", secret)
    assert await _warnings(client) == ["weak_secret_key"]


async def test_reports_the_example_mcp_service_key(client: AsyncClient, secure_settings, monkeypatch):
    monkeypatch.setattr(settings, "mcp_service_key", "svc_changeme")
    assert await _warnings(client) == ["default_mcp_service_key"]


async def test_an_unset_mcp_service_key_is_not_a_warning(client: AsyncClient, secure_settings, monkeypatch):
    monkeypatch.setattr(settings, "mcp_service_key", "")
    assert await _warnings(client) == []
