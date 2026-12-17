"""edges.discovery_source, added at startup to a database created before it existed."""
import os

os.environ.setdefault("SECRET_KEY", "test-only-secret-key-not-for-production")

import pytest
from sqlalchemy.ext.asyncio import create_async_engine

import app.db.database as database

pytestmark = pytest.mark.asyncio


@pytest.fixture
def legacy_engine(tmp_path, monkeypatch):
    db_path = tmp_path / "legacy.db"
    monkeypatch.setattr(database.settings, "sqlite_path", str(db_path))
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_path}")
    monkeypatch.setattr(database, "engine", engine)
    return engine


async def test_adds_the_marker_keeping_existing_edges_hand_drawn(legacy_engine):
    async with legacy_engine.begin() as conn:
        await conn.exec_driver_sql(
            "CREATE TABLE edges (id VARCHAR PRIMARY KEY, source VARCHAR, target VARCHAR, "
            "type VARCHAR, label VARCHAR, vlan_id INTEGER, speed VARCHAR, created_at DATETIME)"
        )
        await conn.exec_driver_sql(
            "INSERT INTO edges (id, source, target, type) VALUES ('e1', 'a', 'b', 'ethernet')"
        )

    await database.init_db()
    await database.init_db()  # safe to run twice

    async with legacy_engine.begin() as conn:
        columns = {r[1] for r in (await conn.exec_driver_sql("PRAGMA table_info(edges)")).fetchall()}
        rows = (await conn.exec_driver_sql("SELECT id, discovery_source FROM edges")).fetchall()
    assert "discovery_source" in columns
    assert [tuple(r) for r in rows] == [("e1", None)]
    await legacy_engine.dispose()
