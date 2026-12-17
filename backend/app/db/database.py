import json as _json
import logging
import shutil
import sqlite3
import uuid as _uuid_mod
from collections.abc import AsyncGenerator
from contextlib import closing, suppress
from pathlib import Path
from typing import Any

from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.ext.asyncio import (
    AsyncConnection,
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from app.core.config import APP_VERSION, settings

logger = logging.getLogger(__name__)


# `create_all` never adds a column to an existing table: these ALTERs do, idempotently.
RACK_CABLE_MIGRATIONS: tuple[tuple[str, str], ...] = (
    (
        "rack_cables.label_visible",
        "ALTER TABLE rack_cables ADD COLUMN label_visible BOOLEAN NOT NULL DEFAULT 0",
    ),
    ("rack_cables.properties", "ALTER TABLE rack_cables ADD COLUMN properties JSON"),
    # Label plate offset from the run's midpoint.
    (
        "rack_cables.label_offset_x",
        "ALTER TABLE rack_cables ADD COLUMN label_offset_x REAL NOT NULL DEFAULT 0",
    ),
    (
        "rack_cables.label_offset_y",
        "ALTER TABLE rack_cables ADD COLUMN label_offset_y REAL NOT NULL DEFAULT 0",
    ),
)

RACK_DEVICE_COLOR_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("rack_devices.text_color", "ALTER TABLE rack_devices ADD COLUMN text_color TEXT"),
    ("rack_devices.bay_color", "ALTER TABLE rack_devices ADD COLUMN bay_color TEXT"),
)

# Documents DDL `create_all` cannot apply (column additions, FTS5, partial
# indexes). Shared with the test fixtures.
DOCUMENT_DDL: tuple[tuple[str, str], ...] = (
    # Every nullable/defaulted column is restated, for databases created from an
    # earlier shape of `documents`.
    ("documents.icon", "ALTER TABLE documents ADD COLUMN icon TEXT"),
    ("documents.parent_id", "ALTER TABLE documents ADD COLUMN parent_id TEXT"),
    ("documents.sort_order", "ALTER TABLE documents ADD COLUMN sort_order INTEGER DEFAULT 0"),
    ("documents.device_id", "ALTER TABLE documents ADD COLUMN device_id TEXT"),
    ("documents.node_id", "ALTER TABLE documents ADD COLUMN node_id TEXT"),
    ("documents.design_id", "ALTER TABLE documents ADD COLUMN design_id TEXT"),
    ("documents.frontmatter", "ALTER TABLE documents ADD COLUMN frontmatter JSON"),
    ("documents.tags", "ALTER TABLE documents ADD COLUMN tags JSON"),
    ("documents.starred", "ALTER TABLE documents ADD COLUMN starred BOOLEAN DEFAULT 0"),
    ("documents.template_id", "ALTER TABLE documents ADD COLUMN template_id TEXT"),
    ("documents.facts_snapshot", "ALTER TABLE documents ADD COLUMN facts_snapshot JSON"),
    ("documents.facts_synced_at", "ALTER TABLE documents ADD COLUMN facts_synced_at DATETIME"),
    ("documents.reviewed_at", "ALTER TABLE documents ADD COLUMN reviewed_at DATETIME"),
    # Base of the three-way update-from-device; NULL forces the safe side.
    ("documents.baseline_body", "ALTER TABLE documents ADD COLUMN baseline_body TEXT"),
    # Set only on a body edit (`created_at` and `updated_at` never compare equal).
    ("documents.edited_at", "ALTER TABLE documents ADD COLUMN edited_at DATETIME"),
    ("documents.is_homepage", "ALTER TABLE documents ADD COLUMN is_homepage BOOLEAN DEFAULT 0"),
    ("document_revisions.reason", "ALTER TABLE document_revisions ADD COLUMN reason TEXT"),
    (
        "documents_fts.table",
        "CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5("
        "doc_id UNINDEXED, title, tags, body, "
        "tokenize = 'unicode61 remove_diacritics 2')",
    ),
    (
        "documents.device_id.unique",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_documents_device "
        "ON documents(device_id) WHERE device_id IS NOT NULL",
    ),
    (
        "documents.node_id.unique",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_documents_node "
        "ON documents(node_id) WHERE node_id IS NOT NULL",
    ),
    (
        "documents.design_id.unique",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_documents_design "
        "ON documents(design_id) WHERE design_id IS NOT NULL",
    ),
    (
        "documents.is_homepage.unique",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_documents_homepage "
        "ON documents(is_homepage) WHERE is_homepage = 1",
    ),
)


async def _backfill_design_positions(conn: AsyncConnection) -> None:
    """Number designs without a `position`, in creation order, after the positioned ones. Idempotent."""
    try:
        top = (await conn.exec_driver_sql("SELECT MAX(position) FROM designs")).scalar()
        rows = (
            await conn.exec_driver_sql(
                "SELECT id FROM designs WHERE position IS NULL ORDER BY created_at, id"
            )
        ).fetchall()
        start = (top if top is not None else -1) + 1
        for offset, (design_id,) in enumerate(rows):
            await conn.exec_driver_sql(
                "UPDATE designs SET position = ? WHERE id = ?", (start + offset, design_id)
            )
    except OperationalError as exc:
        logger.warning("Migration designs.position.backfill failed: %s", exc)


async def _try_migrate(conn: AsyncConnection, sql: str, *, label: str) -> None:
    """Run an idempotent migration statement: "already applied" logs at debug, anything else at warning."""
    try:
        await conn.exec_driver_sql(sql)
    except OperationalError as exc:
        msg = str(exc).lower()
        if "duplicate column" in msg or "already exists" in msg:
            logger.debug("Migration %s skipped (already applied): %s", label, exc)
        else:
            logger.warning("Migration %s failed: %s", label, exc)

Path(settings.sqlite_path).parent.mkdir(parents=True, exist_ok=True)

# Write-lock wait; the driver's 5 s default is too short when a scan, a sync and
# a status cycle coincide on slow storage.
SQLITE_LOCK_TIMEOUT = 30


def create_app_engine(sqlite_path: str | Path) -> AsyncEngine:
    return create_async_engine(
        f"sqlite+aiosqlite:///{sqlite_path}",
        echo=False,
        connect_args={"timeout": SQLITE_LOCK_TIMEOUT},
    )


engine = create_app_engine(settings.sqlite_path)

AsyncSessionLocal = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


def _backup_db() -> None:
    db_path = Path(settings.sqlite_path)
    if not db_path.exists():
        return
    backup_path = db_path.with_suffix(f".db.back-{APP_VERSION}")
    if backup_path.exists():
        return
    try:
        shutil.copy2(db_path, backup_path)
        logger.info("DB backup created: %s", backup_path.name)
    except OSError:
        logger.warning("Could not create DB backup at %s", backup_path)


# Tables renamed in 3.2.0 (pending devices → Device Inventory); columns unchanged.
_RENAMED_TABLES: list[tuple[str, str]] = [
    ("pending_devices", "device_inventory"),
    ("pending_device_links", "device_inventory_links"),
]


async def _rename_legacy_tables(conn: AsyncConnection) -> None:
    """Rename the pre-3.2.0 inventory tables, before `create_all` makes empty new ones.

    Foreign keys are on during the rename so SQLite rewrites the ``REFERENCES``
    clause in `rack_devices` too.
    """
    for old, new in _RENAMED_TABLES:
        rows = (
            await conn.exec_driver_sql(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN (?, ?)",
                (old, new),
            )
        ).fetchall()
        names = {r[0] for r in rows}
        if old not in names:
            continue  # Fresh install, or already migrated.
        if new in names:
            # An empty new table beside the old one is a leftover from `create_all`:
            # drop it. A non-empty one is not ours to resolve.
            count = (await conn.exec_driver_sql(f"SELECT COUNT(*) FROM {new}")).scalar()
            if count:
                logger.warning(
                    "Both %s and %s hold rows; leaving them alone. Merge them by hand.", old, new
                )
                continue
            logger.info("Dropping the empty %s left by an earlier start", new)
            await _try_migrate(conn, f"DROP TABLE {new}", label=f"{new}.drop_empty")
        logger.info("Migrating table %s -> %s", old, new)
        with suppress(OperationalError):
            await conn.exec_driver_sql("PRAGMA foreign_keys = ON")
        await _try_migrate(conn, f"ALTER TABLE {old} RENAME TO {new}", label=f"{new}.rename")
    # The index keeps its old name through the rename; drop it for the model's.
    await _try_migrate(
        conn, "DROP INDEX IF EXISTS ix_pending_devices_ieee_address", label="device_inventory.index",
    )


async def init_db() -> None:
    _backup_db()
    async with engine.begin() as conn:
        await _rename_legacy_tables(conn)
        await conn.run_sync(Base.metadata.create_all)
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN container_mode BOOLEAN NOT NULL DEFAULT 0")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN custom_colors JSON")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN custom_color TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN path_style TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN custom_icon TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN source_handle TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN target_handle TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN animated BOOLEAN NOT NULL DEFAULT 0")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN marker_start TEXT NOT NULL DEFAULT 'none'")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN marker_end TEXT NOT NULL DEFAULT 'none'")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN line_style TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN width_mult REAL")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN cpu_count INTEGER")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN cpu_model TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN ram_gb REAL")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN disk_gb REAL")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN show_hardware BOOLEAN NOT NULL DEFAULT 0")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN show_port_numbers BOOLEAN NOT NULL DEFAULT 0")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN width REAL")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN height REAL")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN bottom_handles INTEGER NOT NULL DEFAULT 1")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN top_handles INTEGER NOT NULL DEFAULT 1")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN left_handles INTEGER NOT NULL DEFAULT 0")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN right_handles INTEGER NOT NULL DEFAULT 0")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE device_inventory ADD COLUMN discovery_source TEXT")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE device_inventory ADD COLUMN properties JSON")
        with suppress(OperationalError):
            await conn.exec_driver_sql("UPDATE device_inventory SET properties = '[]' WHERE properties IS NULL")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE scan_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'ip'")
        await _try_migrate(conn, "ALTER TABLE scan_runs ADD COLUMN label TEXT", label="scan_runs.label")
        zigbee_migrations: list[tuple[str, str]] = [
            ("nodes.ieee_address", "ALTER TABLE nodes ADD COLUMN ieee_address TEXT"),
            (
                "nodes.ieee_address.index",
                "CREATE INDEX IF NOT EXISTS ix_nodes_ieee_address ON nodes(ieee_address)",
            ),
            ("device_inventory.ieee_address", "ALTER TABLE device_inventory ADD COLUMN ieee_address TEXT"),
            (
                "device_inventory.ieee_address.index",
                "CREATE INDEX IF NOT EXISTS ix_device_inventory_ieee_address "
                "ON device_inventory(ieee_address)",
            ),
            ("device_inventory.friendly_name", "ALTER TABLE device_inventory ADD COLUMN friendly_name TEXT"),
            ("device_inventory.device_subtype", "ALTER TABLE device_inventory ADD COLUMN device_subtype TEXT"),
            ("device_inventory.model", "ALTER TABLE device_inventory ADD COLUMN model TEXT"),
            ("device_inventory.vendor", "ALTER TABLE device_inventory ADD COLUMN vendor TEXT"),
            ("device_inventory.lqi", "ALTER TABLE device_inventory ADD COLUMN lqi INTEGER"),
        ]
        for label, sql in zigbee_migrations:
            await _try_migrate(conn, sql, label=label)
        # Drop NOT NULL on device_inventory.ip (Zigbee devices have no IP).
        # SQLite can't ALTER column nullability — rebuild the table if needed.
        try:
            info = await conn.exec_driver_sql("PRAGMA table_info(device_inventory)")
            cols = info.fetchall()
            ip_col = next((c for c in cols if c[1] == "ip"), None)
            # PRAGMA table_info row layout: (cid, name, type, notnull, dflt, pk)
            if ip_col and ip_col[3] == 1:
                logger.info("Migrating device_inventory: dropping NOT NULL on ip column")
                await conn.exec_driver_sql("PRAGMA foreign_keys = OFF")
                await conn.exec_driver_sql(
                    "CREATE TABLE device_inventory_new ("
                    "id VARCHAR PRIMARY KEY,"
                    "ip VARCHAR,"
                    "mac VARCHAR, hostname VARCHAR, os VARCHAR, services JSON,"
                    "suggested_type VARCHAR,"
                    "status VARCHAR,"
                    "discovery_source VARCHAR,"
                    "ieee_address VARCHAR,"
                    "friendly_name VARCHAR,"
                    "device_subtype VARCHAR,"
                    "model VARCHAR,"
                    "vendor VARCHAR,"
                    "lqi INTEGER,"
                    "properties JSON,"
                    "discovered_at DATETIME"
                    ")"
                )
                # Copy every column the old table has; a hand-written list drops data.
                new_cols = [
                    "id", "ip", "mac", "hostname", "os", "services",
                    "suggested_type", "status", "discovery_source",
                    "ieee_address", "friendly_name", "device_subtype",
                    "model", "vendor", "lqi", "properties", "discovered_at",
                ]
                old_cols = {c[1] for c in cols}
                carried = ", ".join(c for c in new_cols if c in old_cols)
                await conn.exec_driver_sql(
                    f"INSERT INTO device_inventory_new ({carried}) "
                    f"SELECT {carried} FROM device_inventory"
                )
                await conn.exec_driver_sql("DROP TABLE device_inventory")
                await conn.exec_driver_sql(
                    "ALTER TABLE device_inventory_new RENAME TO device_inventory"
                )
                await conn.exec_driver_sql(
                    "CREATE INDEX IF NOT EXISTS ix_device_inventory_ieee_address "
                    "ON device_inventory(ieee_address)"
                )
                await conn.exec_driver_sql("PRAGMA foreign_keys = ON")
        except OperationalError as exc:
            logger.warning("device_inventory ip-nullable rebuild failed: %s", exc)
        await _try_migrate(
            conn,
            "CREATE TABLE IF NOT EXISTS designs ("
            "id VARCHAR PRIMARY KEY,"
            "name VARCHAR NOT NULL,"
            "design_type VARCHAR NOT NULL DEFAULT 'network',"
            "created_at DATETIME,"
            "updated_at DATETIME"
            ")",
            label="designs.table",
        )
        # Backfill an icon from each legacy design's type.
        await _try_migrate(
            conn, "ALTER TABLE designs ADD COLUMN icon VARCHAR", label="designs.icon",
        )
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE designs SET icon = 'zap' WHERE icon IS NULL AND design_type = 'electrical'"
            )
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE designs SET icon = 'dashboard' WHERE icon IS NULL"
            )
        _default_design_id = str(_uuid_mod.uuid4())
        row = await conn.exec_driver_sql("SELECT COUNT(*) FROM designs")
        count_row = row.fetchone()
        count = count_row[0] if count_row else 0
        if count == 0:
            await conn.exec_driver_sql(
                "INSERT INTO designs (id, name, design_type, icon, created_at, updated_at) "
                "VALUES (?, 'Network Topology', 'network', 'dashboard', datetime('now'), datetime('now'))",
                (_default_design_id,),
            )
        else:
            row2 = await conn.exec_driver_sql("SELECT id FROM designs WHERE design_type = 'network' LIMIT 1")
            default = row2.fetchone()
            _default_design_id = default[0] if default else _default_design_id
        await _try_migrate(
            conn, "ALTER TABLE designs ADD COLUMN position INTEGER", label="designs.position",
        )
        await _backfill_design_positions(conn)

        await _try_migrate(
            conn, "ALTER TABLE nodes ADD COLUMN design_id VARCHAR REFERENCES designs(id)",
            label="nodes.design_id",
        )
        await conn.exec_driver_sql(
            "UPDATE nodes SET design_id = ? WHERE design_id IS NULL", (_default_design_id,),
        )

        await _try_migrate(
            conn, "ALTER TABLE edges ADD COLUMN design_id VARCHAR REFERENCES designs(id)",
            label="edges.design_id",
        )
        await conn.exec_driver_sql(
            "UPDATE edges SET design_id = ? WHERE design_id IS NULL", (_default_design_id,),
        )

        await _try_migrate(
            conn, "ALTER TABLE edges ADD COLUMN lqi INTEGER",
            label="edges.lqi",
        )
        await _try_migrate(
            conn, "ALTER TABLE edges ADD COLUMN discovery_source TEXT",
            label="edges.discovery_source",
        )
        for column in ("edge_type", "label", "speed"):
            await _try_migrate(
                conn, f"ALTER TABLE device_inventory_links ADD COLUMN {column} TEXT",
                label=f"device_inventory_links.{column}",
            )
        await _try_migrate(
            conn, "ALTER TABLE device_inventory_links ADD COLUMN vlan_id INTEGER",
            label="device_inventory_links.vlan_id",
        )

        # Migrate canvas_state from id=1 to design_id PK (SQLite rebuild)
        try:
            info = await conn.exec_driver_sql("PRAGMA table_info(canvas_state)")
            cols = info.fetchall()
            has_design_id = any(c[1] == "design_id" for c in cols)
            if not has_design_id:
                logger.info("Migrating canvas_state: switching to design_id primary key")
                await conn.exec_driver_sql("PRAGMA foreign_keys = OFF")
                await conn.exec_driver_sql(
                    "CREATE TABLE canvas_state_new ("
                    "design_id VARCHAR PRIMARY KEY REFERENCES designs(id) ON DELETE CASCADE,"
                    "viewport JSON,"
                    "custom_style JSON,"
                    "saved_at DATETIME"
                    ")"
                )
                # Copy existing row(s), mapping id=1 to default design_id
                old_rows = await conn.exec_driver_sql("SELECT id, viewport, custom_style, saved_at FROM canvas_state")
                for old in old_rows.fetchall():
                    cs_id, viewport, custom_style, saved_at = old
                    target_design = _default_design_id
                    await conn.exec_driver_sql(
                        "INSERT INTO canvas_state_new (design_id, viewport, custom_style, saved_at) "
                        "VALUES (?, ?, ?, ?)",
                        (target_design, viewport, custom_style, saved_at),
                    )
                await conn.exec_driver_sql("DROP TABLE canvas_state")
                await conn.exec_driver_sql("ALTER TABLE canvas_state_new RENAME TO canvas_state")
                await conn.exec_driver_sql("PRAGMA foreign_keys = ON")
        except OperationalError as exc:
            logger.warning("canvas_state migration failed: %s", exc)

        for label, sql in RACK_CABLE_MIGRATIONS:
            await _try_migrate(conn, sql, label=label)
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE rack_cables SET properties = '[]' WHERE properties IS NULL"
            )

        for label, sql in RACK_DEVICE_COLOR_MIGRATIONS:
            await _try_migrate(conn, sql, label=label)

        await _try_migrate(
            conn,
            "ALTER TABLE rack_devices ADD COLUMN port_visibility TEXT NOT NULL DEFAULT 'auto'",
            label="rack_devices.port_visibility",
        )
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE rack_devices SET port_visibility = 'auto' WHERE port_visibility IS NULL"
            )

        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE edges ADD COLUMN waypoints JSON")
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN properties JSON")
        with suppress(OperationalError):
            rows = await conn.exec_driver_sql(
                "SELECT id, cpu_model, cpu_count, ram_gb, disk_gb, show_hardware "
                "FROM nodes WHERE properties IS NULL"
            )
            for r in rows.fetchall():
                node_id, cpu_model, cpu_count, ram_gb, disk_gb, show_hardware = r
                props = []
                visible = bool(show_hardware)
                if cpu_model:
                    props.append({"key": "CPU Model", "value": str(cpu_model), "icon": "Cpu", "visible": visible})
                if cpu_count is not None:
                    props.append({"key": "CPU Cores", "value": str(cpu_count), "icon": "Cpu", "visible": visible})
                if ram_gb is not None:
                    props.append({"key": "RAM", "value": f"{ram_gb} GB", "icon": "MemoryStick", "visible": visible})
                if disk_gb is not None:
                    props.append({"key": "Disk", "value": f"{disk_gb} GB", "icon": "HardDrive", "visible": visible})
                await conn.exec_driver_sql(
                    "UPDATE nodes SET properties = ? WHERE id = ?",
                    (_json.dumps(props), node_id),
                )
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE nodes ADD COLUMN last_scan DATETIME")
        with suppress(OperationalError):
            await conn.exec_driver_sql("UPDATE edges SET animated = 'snake' WHERE animated = '1' OR animated = 1")
        with suppress(OperationalError):
            sql = "UPDATE edges SET animated = 'none' WHERE animated = '0' OR animated = 0 OR animated IS NULL"
            await conn.exec_driver_sql(sql)
        with suppress(OperationalError):
            await conn.exec_driver_sql("ALTER TABLE device_inventory ADD COLUMN discovery_sources JSON")
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE device_inventory SET discovery_sources = json_array(discovery_source) "
                "WHERE discovery_sources IS NULL AND discovery_source IS NOT NULL"
            )
        # Rows from before discovery_source with an IP came from an ARP scan.
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE device_inventory SET discovery_sources = json_array('arp') "
                "WHERE discovery_sources IS NULL AND discovery_source IS NULL AND ip IS NOT NULL"
            )
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE device_inventory SET discovery_sources = '[]' WHERE discovery_sources IS NULL"
            )
        # Canonical MACs, so cross-source dedup can compare by equality.
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE device_inventory SET mac = lower(replace(mac, '-', ':')) WHERE mac IS NOT NULL"
            )
        with suppress(OperationalError):
            await conn.exec_driver_sql(
                "UPDATE nodes SET mac = lower(replace(mac, '-', ':')) WHERE mac IS NOT NULL"
            )
        # 3.3.0: device facts move from `nodes` to the inventory row.
        inventory_device_migrations: list[tuple[str, str]] = [
            ("device_inventory.label", "ALTER TABLE device_inventory ADD COLUMN label TEXT"),
            ("device_inventory.type", "ALTER TABLE device_inventory ADD COLUMN type TEXT"),
            ("device_inventory.notes", "ALTER TABLE device_inventory ADD COLUMN notes TEXT"),
            ("device_inventory.cpu_count", "ALTER TABLE device_inventory ADD COLUMN cpu_count INTEGER"),
            ("device_inventory.cpu_model", "ALTER TABLE device_inventory ADD COLUMN cpu_model TEXT"),
            ("device_inventory.ram_gb", "ALTER TABLE device_inventory ADD COLUMN ram_gb FLOAT"),
            ("device_inventory.disk_gb", "ALTER TABLE device_inventory ADD COLUMN disk_gb FLOAT"),
            (
                "device_inventory.show_hardware",
                "ALTER TABLE device_inventory ADD COLUMN show_hardware BOOLEAN DEFAULT 0",
            ),
            ("device_inventory.check_method", "ALTER TABLE device_inventory ADD COLUMN check_method TEXT"),
            ("device_inventory.check_target", "ALTER TABLE device_inventory ADD COLUMN check_target TEXT"),
            (
                "device_inventory.status_live",
                "ALTER TABLE device_inventory ADD COLUMN status_live TEXT DEFAULT 'unknown'",
            ),
            ("device_inventory.last_seen", "ALTER TABLE device_inventory ADD COLUMN last_seen DATETIME"),
            ("device_inventory.last_scan", "ALTER TABLE device_inventory ADD COLUMN last_scan DATETIME"),
            (
                "device_inventory.response_time_ms",
                "ALTER TABLE device_inventory ADD COLUMN response_time_ms INTEGER",
            ),
            ("device_inventory.updated_at", "ALTER TABLE device_inventory ADD COLUMN updated_at DATETIME"),
        ]
        for label, sql in inventory_device_migrations:
            await _try_migrate(conn, sql, label=label)
        # Fill model defaults so legacy rows pass Pydantic validation.
        for label, sql in (
            ("nodes.device_id", "ALTER TABLE nodes ADD COLUMN device_id TEXT"),
            (
                "nodes.device_id.index",
                "CREATE INDEX IF NOT EXISTS ix_nodes_device_id ON nodes(device_id)",
            ),
            ("nodes.display_view", "ALTER TABLE nodes ADD COLUMN display_view JSON"),
            ("nodes.description", "ALTER TABLE nodes ADD COLUMN description TEXT"),
            # Before `_drop_legacy_node_columns`, whose rebuild copies it.
            ("nodes.port_labels", "ALTER TABLE nodes ADD COLUMN port_labels JSON"),
            ("nodes.legend", "ALTER TABLE nodes ADD COLUMN legend JSON"),
        ):
            await _try_migrate(conn, sql, label=label)
        # 3.3.x: the inventory row owns the rack modelisation (faceplate, size, ports).
        for label, sql in (
            (
                "device_inventory.rack_faceplate_id",
                "ALTER TABLE device_inventory ADD COLUMN rack_faceplate_id TEXT",
            ),
            (
                "device_inventory.rack_u_height",
                "ALTER TABLE device_inventory ADD COLUMN rack_u_height INTEGER",
            ),
            (
                "device_inventory.rack_col_span",
                "ALTER TABLE device_inventory ADD COLUMN rack_col_span INTEGER",
            ),
            ("device_inventory.rack_color", "ALTER TABLE device_inventory ADD COLUMN rack_color TEXT"),
            (
                "device_inventory.rack_text_color",
                "ALTER TABLE device_inventory ADD COLUMN rack_text_color TEXT",
            ),
            (
                "device_inventory.rack_bay_color",
                "ALTER TABLE device_inventory ADD COLUMN rack_bay_color TEXT",
            ),
            ("device_inventory.rack_ports", "ALTER TABLE device_inventory ADD COLUMN rack_ports JSON"),
        ):
            await _try_migrate(conn, sql, label=label)
        for label, sql in (
            (
                "device_inventory.status_live.backfill",
                "UPDATE device_inventory SET status_live = 'unknown' WHERE status_live IS NULL",
            ),
            (
                "device_inventory.show_hardware.backfill",
                "UPDATE device_inventory SET show_hardware = 0 WHERE show_hardware IS NULL",
            ),
            (
                "device_inventory.updated_at.backfill",
                "UPDATE device_inventory SET updated_at = discovered_at WHERE updated_at IS NULL",
            ),
        ):
            await _try_migrate(conn, sql, label=label)

        for label, sql in DOCUMENT_DDL:
            await _try_migrate(conn, sql, label=label)

    await _backfill_node_devices()
    await _drop_legacy_node_columns()
    await _seed_node_views()
    await _backfill_zone_size()
    await _repair_self_parent_nodes()
    await _reindex_documents_fts()



# Device columns `nodes` carried before 3.3.0, removed once backfilled.
_LEGACY_NODE_COLUMNS = (
    "hostname", "ip", "mac", "os", "status", "check_method", "check_target",
    "services", "notes", "cpu_count", "cpu_model", "ram_gb", "disk_gb",
    "show_hardware", "properties", "ieee_address", "last_seen", "last_scan",
    "response_time_ms",
)

# What a node keeps: how the device is drawn on one canvas.
_NODE_COLUMNS_SQL = (
    "id VARCHAR PRIMARY KEY,"
    "type VARCHAR NOT NULL,"
    "label VARCHAR NOT NULL,"
    "design_id VARCHAR REFERENCES designs(id) ON DELETE SET NULL,"
    "device_id VARCHAR REFERENCES device_inventory(id) ON DELETE SET NULL,"
    "display_view JSON,"
    "pos_x FLOAT,"
    "pos_y FLOAT,"
    "parent_id VARCHAR REFERENCES nodes(id) ON DELETE CASCADE,"
    "container_mode BOOLEAN,"
    "custom_colors JSON,"
    "custom_icon VARCHAR,"
    "description TEXT,"
    "show_port_numbers BOOLEAN,"
    "port_labels JSON,"
    "legend JSON,"
    "width FLOAT,"
    "height FLOAT,"
    "bottom_handles INTEGER,"
    "top_handles INTEGER,"
    "left_handles INTEGER,"
    "right_handles INTEGER,"
    "created_at DATETIME,"
    "updated_at DATETIME"
)

_NODE_KEPT = (
    "id, type, label, design_id, device_id, display_view, pos_x, pos_y, parent_id, container_mode, "
    "custom_colors, custom_icon, description, show_port_numbers, port_labels, legend, width, height, "
    "bottom_handles, top_handles, left_handles, right_handles, created_at, updated_at"
)


async def _relax_legacy_node_columns(conn: AsyncConnection, info: list[Any]) -> None:
    """Drop NOT NULL from the legacy `nodes` columns (table rebuild), keeping their values.

    The model no longer writes them, so until they can be dropped every INSERT
    would fail the constraint.
    """
    kept = [row for row in info if row[1] in _LEGACY_NODE_COLUMNS]
    if not any(row[3] for row in kept):  # PRAGMA `notnull`
        return  # Already relaxed, or never constrained.

    logger.info("Relaxing NOT NULL on the retained legacy node columns")
    legacy_defs = ",".join(f"{row[1]} {row[2] or 'VARCHAR'}" for row in kept)
    legacy_names = ", ".join(row[1] for row in kept)
    await _rebuild_nodes(
        conn,
        columns_sql=f"{_NODE_COLUMNS_SQL},{legacy_defs}",
        copied=f"{_NODE_KEPT}, {legacy_names}",
        what="nodes legacy-column relax",
    )


async def _rebuild_nodes(conn: AsyncConnection, *, columns_sql: str, copied: str, what: str) -> None:
    """Recreate `nodes` with a new column list. Never fatal; foreign keys are off only for the swap."""
    try:
        await conn.exec_driver_sql("PRAGMA foreign_keys = OFF")
        # A previous attempt that failed after the create would block this one.
        await conn.exec_driver_sql("DROP TABLE IF EXISTS nodes_new")
        await conn.exec_driver_sql(f"CREATE TABLE nodes_new ({columns_sql})")
        await conn.exec_driver_sql(f"INSERT INTO nodes_new ({copied}) SELECT {copied} FROM nodes")
        await conn.exec_driver_sql("DROP TABLE nodes")
        await conn.exec_driver_sql("ALTER TABLE nodes_new RENAME TO nodes")
        await conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_nodes_device_id ON nodes(device_id)")
    except (OperationalError, IntegrityError) as exc:
        logger.warning("%s failed: %s", what, exc)
    finally:
        await conn.exec_driver_sql("PRAGMA foreign_keys = ON")


async def _drop_legacy_node_columns() -> None:
    """Remove the device columns from `nodes` (table rebuild) once every device node is linked.

    With any node still unlinked they hold its only copy of the facts: the drop
    is skipped and the columns are only relaxed, to retry next boot.
    """
    async with engine.begin() as conn:
        info = (await conn.exec_driver_sql("PRAGMA table_info(nodes)")).fetchall()
        present = {row[1] for row in info}
        if not (present & set(_LEGACY_NODE_COLUMNS)):
            return  # Already migrated.

        unlinked = (
            await conn.exec_driver_sql(
                "SELECT COUNT(*) FROM nodes WHERE device_id IS NULL "
                "AND type NOT IN ('group', 'groupRect', 'text', 'legend')"
            )
        ).scalar()
        if unlinked:
            logger.warning(
                "Keeping the legacy node columns: %d node(s) have no inventory row. "
                "The backfill must link every device node before they can be dropped.",
                unlinked,
            )
            await _relax_legacy_node_columns(conn, list(info))
            return

        logger.info("Migrating nodes: the device columns move to device_inventory")
        await _rebuild_nodes(
            conn,
            columns_sql=_NODE_COLUMNS_SQL,
            copied=_NODE_KEPT,
            what="nodes device-column drop",
        )


async def _backfill_node_devices() -> None:
    """Link existing canvas nodes to their Device Inventory rows (3.3.0). Never fatal."""
    # Imported here: app.services imports app.db.models, which imports this module.
    from app.services.inventory_sync import backfill_node_devices

    try:
        async with AsyncSessionLocal() as session:
            stats = await backfill_node_devices(session)
            if stats["linked"]:
                await session.commit()
                logger.info(
                    "Inventory backfill: linked %d node(s) — %d device(s) created, %d merged",
                    stats["linked"], stats["created"], stats["merged"],
                )
            if stats.get("skipped"):
                logger.warning(
                    "Inventory backfill: %d node(s) could not be linked; they keep their "
                    "legacy columns and are retried on the next start.",
                    stats["skipped"],
                )
    except Exception as exc:  # pragma: no cover - defensive, boot must not die
        logger.warning("Inventory backfill failed: %s", exc)


def _pre_split_backup() -> Path | None:
    """The newest pre-migration backup whose `nodes` still own their services and properties."""
    db_path = Path(settings.sqlite_path)
    candidates = sorted(
        db_path.parent.glob(f"{db_path.name}.back-*"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for path in candidates:
        try:
            with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as conn:
                cols = {row[1] for row in conn.execute("PRAGMA table_info(nodes)")}
        except sqlite3.Error:
            continue
        if {"services", "properties"} <= cols:
            return path
    return None


def _views_from_backup() -> dict[str, dict[str, Any]]:
    """What each node drew, by node id, read from the pre-3.3.0 backup; empty when unusable."""
    path = _pre_split_backup()
    if path is None:
        return {}
    try:
        with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as conn:
            rows = conn.execute("SELECT id, services, properties FROM nodes").fetchall()
    except sqlite3.Error as exc:
        logger.warning("Could not read the pre-3.3.0 node lists from %s: %s", path.name, exc)
        return {}

    out: dict[str, dict[str, Any]] = {}
    for node_id, services, properties in rows:
        drawn: dict[str, Any] = {}
        for kind, raw in (("services", services), ("properties", properties)):
            if isinstance(raw, str | bytes):
                with suppress(ValueError):
                    decoded = _json.loads(raw)
                    if isinstance(decoded, list):
                        drawn[kind] = decoded
        if drawn:
            out[node_id] = drawn
    if out:
        logger.info("Recovering the per-canvas service/property layout from %s", path.name)
    return out


async def _seed_node_views() -> None:
    """Give pre-existing nodes an explicit view of their row (3.3.3). Never fatal.

    From 3.3.0-3.3.2 the view is recovered from the pre-3.3.0 backup; without
    one, the row seeds it.
    """
    # Imported here: app.services imports app.db.models, which imports this module.
    from app.services.inventory_sync import seed_node_views

    try:
        async with AsyncSessionLocal() as session:
            seeded = await seed_node_views(session, drawn=_views_from_backup)
            if seeded:
                await session.commit()
                logger.info("Seeded the service/property view of %d node(s)", seeded)
    except Exception as exc:  # pragma: no cover - defensive, boot must not die
        logger.warning("Seeding the node service/property views failed: %s", exc)


async def _backfill_zone_size() -> None:
    """Copy a zone's size from its `custom_colors` blob into `width`/`height` where NULL.

    Parsed in Python so it does not need SQLite's JSON1. Idempotent, never fatal.
    """
    try:
        async with engine.begin() as conn:
            rows = (
                await conn.exec_driver_sql(
                    "SELECT id, custom_colors FROM nodes "
                    "WHERE type = 'groupRect' AND custom_colors IS NOT NULL "
                    "AND (width IS NULL OR height IS NULL)"
                )
            ).fetchall()

            moved = 0
            for node_id, blob in rows:
                if isinstance(blob, str):
                    try:
                        blob = _json.loads(blob)
                    except ValueError:
                        continue
                if not isinstance(blob, dict):
                    continue

                width, height = blob.get("width"), blob.get("height")
                # bool is an int in Python.
                if not isinstance(width, int | float) or isinstance(width, bool):
                    width = None
                if not isinstance(height, int | float) or isinstance(height, bool):
                    height = None
                if width is None and height is None:
                    continue

                await conn.exec_driver_sql(
                    "UPDATE nodes SET width = COALESCE(width, ?), height = COALESCE(height, ?) "
                    "WHERE id = ?",
                    (width, height, node_id),
                )
                moved += 1

            if moved:
                logger.info("Moved the size of %d zone(s) to the width/height columns", moved)
    except Exception as exc:  # pragma: no cover - defensive, boot must not die
        logger.warning("Backfilling zone width/height failed: %s", exc)


async def _repair_self_parent_nodes() -> None:
    """Clear ``parent_id`` on nodes recorded as their own parent.

    Such a node breaks the canvas's tree walks (a drag overflows the stack), and
    its real parent is unrecoverable. Idempotent, never fatal.
    """
    try:
        async with engine.begin() as conn:
            rows = (
                await conn.exec_driver_sql(
                    "SELECT id, label FROM nodes WHERE parent_id IS NOT NULL AND parent_id = id"
                )
            ).fetchall()
            if not rows:
                return
            await conn.exec_driver_sql(
                "UPDATE nodes SET parent_id = NULL WHERE parent_id IS NOT NULL AND parent_id = id"
            )
            for node_id, label in rows:
                logger.info("Detached self-parented node %s (%s)", node_id, label)
            logger.info("Repaired %d node(s) recorded as their own parent", len(rows))
    except Exception as exc:  # pragma: no cover - defensive, boot must not die
        logger.warning("Repairing self-parented nodes failed: %s", exc)


async def _reindex_documents_fts() -> None:
    """Rebuild the document search index when its count drifts (restore, hand edit). Never fatal."""
    try:
        async with engine.begin() as conn:
            indexed = (await conn.exec_driver_sql("SELECT COUNT(*) FROM documents_fts")).scalar_one()
            total = (await conn.exec_driver_sql("SELECT COUNT(*) FROM documents")).scalar_one()
            if indexed == total:
                return
            await conn.exec_driver_sql("DELETE FROM documents_fts")
            rows = (
                await conn.exec_driver_sql("SELECT id, title, tags, body FROM documents")
            ).fetchall()
            for doc_id, title, tags, body in rows:
                await conn.exec_driver_sql(
                    "INSERT INTO documents_fts (doc_id, title, tags, body) VALUES (?, ?, ?, ?)",
                    (doc_id, title or "", _tags_text(tags), body or ""),
                )
            logger.info("Reindexed %d document(s) for search", len(rows))
    except Exception as exc:  # pragma: no cover - defensive, boot must not die
        logger.debug("Document search index not rebuilt: %s", exc)


def _tags_text(raw: Any) -> str:
    """Flatten a document's JSON tag list into a single indexable string."""
    if isinstance(raw, str):
        with suppress(ValueError):
            raw = _json.loads(raw)
    if isinstance(raw, list):
        return " ".join(str(tag) for tag in raw)
    return ""


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        yield session
