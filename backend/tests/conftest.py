import importlib
import os

# Must be set before any app import so pydantic-settings can resolve the required field.
os.environ.setdefault("SECRET_KEY", "test-only-secret-key-not-for-production")

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.security import hash_password
from app.db.database import DOCUMENT_DDL, Base, _try_migrate, get_db
from app.main import app

TEST_DB_URL = "sqlite+aiosqlite:///:memory:"


@pytest.fixture(autouse=True, scope="session")
def test_credentials():
    """Configure test auth credentials directly on settings."""
    from app.core.config import settings
    settings.auth_username = "admin"
    settings.auth_password_hash = hash_password("admin")


@pytest.fixture(autouse=True)
def _no_proxmox_endpoints_from_env():
    """Start every test with no PROXMOX_ENDPOINTS. A developer's backend/.env
    listing real servers would otherwise make every "nothing configured" test
    see them; tests that need endpoints set their own."""
    from app.core.config import settings

    saved = settings.proxmox_endpoints
    settings.proxmox_endpoints = []
    yield
    settings.proxmox_endpoints = saved


@pytest.fixture
async def db_session():
    engine = create_async_engine(TEST_DB_URL)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        # Apply the same documents DDL init_db does, through the same helper, so
        # the suite matches boot. `_try_migrate` matters here: on a database
        # create_all has just built, every ALTER in that list is a no-op that
        # raises "duplicate column" — swallowing it is the point, not a leniency.
        for label, sql in DOCUMENT_DDL:
            await _try_migrate(conn, sql, label=label)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    # Background tasks open their own session through `AsyncSessionLocal` — the
    # request-scoped `get_db` override does not reach them. Left alone they would
    # run against the *real* configured database, so point the factory at the
    # test engine everywhere it was imported by name.
    patched = [
        importlib.import_module(name)
        for name in (
            "app.db.database",
            "app.api.routes.zigbee",
            "app.api.routes.zwave",
            "app.api.routes.proxmox",
            "app.api.routes.unifi",
            "app.api.routes.unraid",
            "app.api.routes.omada",
            "app.api.routes.opnsense",
            "app.api.routes.pfsense",
            "app.api.routes.tailscale",
            "app.api.routes.scan",
        )
    ]
    originals = [
        (module, getattr(module, "AsyncSessionLocal", None)) for module in patched
    ]
    for module, original in originals:
        if original is not None:
            module.AsyncSessionLocal = session_factory
    async with session_factory() as session:
        yield session
    for module, original in originals:
        if original is not None:
            module.AsyncSessionLocal = original
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
    await engine.dispose()


@pytest.fixture
async def client(db_session: AsyncSession):
    app.dependency_overrides[get_db] = lambda: db_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture
async def headers(client: AsyncClient):
    """Authenticated Bearer headers for the default admin test user."""
    res = await client.post("/api/v1/auth/login", json={"username": "admin", "password": "admin"})
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


@pytest.fixture(autouse=True)
def _reset_doc_search_probe():
    """Forget whether FTS5 was available — each test gets a fresh database."""
    from app.services import doc_search

    doc_search.reset_availability_cache()
    yield
    doc_search.reset_availability_cache()


@pytest.fixture
def no_syncs():
    """Turn every importer auto-sync off on a mocked ``settings``: a MagicMock
    attribute is truthy, so a test patching the scheduler's settings would
    otherwise schedule all of them."""
    from app.core.scheduler import SYNC_IMPORTERS

    def apply(mock_settings) -> None:
        for kind in SYNC_IMPORTERS:
            setattr(mock_settings, f"{kind}_sync_enabled", False)

    return apply
