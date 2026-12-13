"""The legend node: canvas furniture that lists the canvas' node and link types.

Its rows are derived on the client; the server stores only the user's settings
(`nodes.legend`) and must treat the node as furniture — no inventory row, no
status check, no count as a device.
"""
import uuid

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import create_async_engine

import app.db.database as database
from app.db.models import InventoryDevice


def node_payload(**kwargs):
    return {"id": str(uuid.uuid4()), "type": "server", "label": "N", "status": "unknown", "pos_x": 0, "pos_y": 0, **kwargs}


LEGEND = {
    "title": "Key",
    "auto": True,
    "columns": 2,
    "entries": [
        {"kind": "node", "type": "server", "label": "Hypervisors"},
        {"kind": "edge", "type": "wifi", "hidden": True},
        {"kind": "edge", "type": "fibre", "pinned": True},
    ],
    "layout": [["node:server"], ["edge:fibre"]],
}


async def _save(client: AsyncClient, headers: dict, nodes: list[dict], **extra) -> None:
    res = await client.post(
        "/api/v1/canvas/save", json={"nodes": nodes, "edges": [], "viewport": {}, **extra}, headers=headers
    )
    assert res.status_code == 200, res.text


async def _load(client: AsyncClient, headers: dict) -> dict[str, dict]:
    nodes = (await client.get("/api/v1/canvas", headers=headers)).json()["nodes"]
    return {n["id"]: n for n in nodes}


async def test_save_canvas_round_trips_a_legend(client: AsyncClient, headers: dict):
    legend = node_payload(type="legend", label="Key", legend=LEGEND, width=300, height=180)
    await _save(client, headers, [legend])

    saved = (await _load(client, headers))[legend["id"]]
    assert saved["type"] == "legend"
    assert saved["legend"]["title"] == "Key"
    assert saved["legend"]["columns"] == 2
    assert saved["legend"]["layout"] == [["node:server"], ["edge:fibre"]]
    entries = {(e["kind"], e["type"]): e for e in saved["legend"]["entries"]}
    assert entries[("node", "server")]["label"] == "Hypervisors"
    assert entries[("edge", "wifi")]["hidden"] is True
    assert entries[("edge", "fibre")]["pinned"] is True
    assert (saved["width"], saved["height"]) == (300, 180)


async def test_save_canvas_edits_a_legend(client: AsyncClient, headers: dict):
    legend = node_payload(type="legend", label="Key", legend=LEGEND)
    await _save(client, headers, [legend])

    legend["legend"] = {"title": "Legend", "columns": 1}
    await _save(client, headers, [legend])

    saved = (await _load(client, headers))[legend["id"]]["legend"]
    assert saved["columns"] == 1
    assert saved["entries"] == []
    assert saved["layout"] is None


async def test_a_legend_is_furniture_with_no_inventory_row(client: AsyncClient, headers: dict, db_session):
    legend = node_payload(type="legend", label="Key", legend={})
    await _save(client, headers, [legend])

    saved = (await _load(client, headers))[legend["id"]]
    assert saved["device_id"] is None
    rows = (await db_session.execute(select(func.count()).select_from(InventoryDevice))).scalar()
    assert rows == 0


async def test_save_canvas_drops_a_legend_on_any_other_node(client: AsyncClient, headers: dict):
    server = node_payload(type="server", label="srv", legend=LEGEND)
    await _save(client, headers, [server])

    assert (await _load(client, headers))[server["id"]]["legend"] is None


@pytest.mark.parametrize(
    "bad",
    [
        {"columns": 0},
        {"columns": 5},
        {"entries": [{"kind": "zone", "type": "server"}]},
        {"entries": [{"kind": "node", "type": ""}]},
        {"title": "x" * 201},
        {"layout": [[], [], [], [], []]},
    ],
)
async def test_save_canvas_rejects_an_invalid_legend(client: AsyncClient, headers: dict, bad: dict):
    legend = node_payload(type="legend", label="Key", legend=bad)
    res = await client.post(
        "/api/v1/canvas/save", json={"nodes": [legend], "edges": [], "viewport": {}}, headers=headers
    )
    assert res.status_code == 422


async def test_create_and_update_a_legend_node(client: AsyncClient, headers: dict):
    res = await client.post(
        "/api/v1/nodes", json={"type": "legend", "label": "Key", "legend": {"columns": 3}}, headers=headers
    )
    assert res.status_code == 201, res.text
    node = res.json()
    assert node["legend"]["columns"] == 3
    assert node["device_id"] is None

    res = await client.patch(
        f"/api/v1/nodes/{node['id']}", json={"legend": {"title": "Map key", "columns": 2}}, headers=headers
    )
    assert res.status_code == 200, res.text
    assert res.json()["legend"]["title"] == "Map key"
    assert res.json()["legend"]["columns"] == 2


async def test_create_drops_a_legend_on_a_device_node(client: AsyncClient, headers: dict):
    res = await client.post(
        "/api/v1/nodes", json={"type": "server", "label": "srv", "legend": {"columns": 2}}, headers=headers
    )
    assert res.status_code == 201, res.text
    assert res.json()["legend"] is None


async def test_update_drops_a_legend_on_a_device_node(client: AsyncClient, headers: dict):
    node = (await client.post("/api/v1/nodes", json={"type": "server", "label": "srv"}, headers=headers)).json()

    res = await client.patch(f"/api/v1/nodes/{node['id']}", json={"legend": {"columns": 2}}, headers=headers)

    assert res.status_code == 200, res.text
    assert res.json()["legend"] is None


async def test_a_legend_cannot_be_a_parent(client: AsyncClient, headers: dict):
    legend = (await client.post("/api/v1/nodes", json={"type": "legend", "label": "Key"}, headers=headers)).json()
    child = (await client.post("/api/v1/nodes", json={"type": "server", "label": "srv"}, headers=headers)).json()

    res = await client.patch(f"/api/v1/nodes/{child['id']}", json={"parent_id": legend["id"]}, headers=headers)

    assert res.status_code == 400


async def test_design_counts_ignore_a_legend(client: AsyncClient, headers: dict):
    design = (await client.post("/api/v1/designs", json={"name": "Counted"}, headers=headers)).json()
    nodes = [
        node_payload(type="server", label="S"),
        node_payload(type="legend", label="Key", legend={}),
    ]
    await _save(client, headers, nodes, design_id=design["id"])

    listed = (await client.get("/api/v1/designs", headers=headers)).json()
    d = next(x for x in listed if x["id"] == design["id"])
    assert (d["node_count"], d["group_count"], d["text_count"]) == (1, 0, 0)


async def test_init_db_adds_the_legend_column_and_is_safe_to_rerun(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'legend.db'}")
    monkeypatch.setattr(database, "engine", engine)

    await database.init_db()
    await database.init_db()

    async with engine.begin() as conn:
        columns = {row[1] for row in (await conn.exec_driver_sql("PRAGMA table_info(nodes)")).fetchall()}
    await engine.dispose()
    assert "legend" in columns
