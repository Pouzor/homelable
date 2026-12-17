"""Tier 3b: the edge marker (`edges.discovery_source`) and the discovered links
a canvas can review (`GET /designs/{id}/discovered-links`)."""

from __future__ import annotations

import uuid

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Design, Edge, InventoryDevice, InventoryDeviceLink, Node

LLDP, FDB = "snmp_lldp", "snmp_fdb"


async def _design(db: AsyncSession, name: str = "Net") -> Design:
    design = Design(id=str(uuid.uuid4()), name=name)
    db.add(design)
    await db.commit()
    return design


async def _device(db: AsyncSession, ieee: str | None, label: str = "dev") -> InventoryDevice:
    device = InventoryDevice(id=str(uuid.uuid4()), status="approved", ieee_address=ieee, label=label,
                             discovery_source="snmp", discovery_sources=["snmp"])
    db.add(device)
    await db.commit()
    return device


async def _node(db: AsyncSession, design: Design, device: InventoryDevice | None, label: str = "n") -> Node:
    node = Node(id=str(uuid.uuid4()), label=label, type="switch", design_id=design.id,
                device_id=device.id if device else None)
    db.add(node)
    await db.commit()
    return node


def _link(db: AsyncSession, src: str, tgt: str, source: str = LLDP, **cols: object) -> None:
    db.add(InventoryDeviceLink(source_ieee=src, target_ieee=tgt, discovery_source=source, **cols))


async def _get(client: AsyncClient, headers: dict, design: Design) -> dict:
    res = await client.get(f"/api/v1/designs/{design.id}/discovered-links", headers=headers)
    assert res.status_code == 200, res.text
    return res.json()


# ── the route ────────────────────────────────────────────────────────────────


async def test_requires_auth(client: AsyncClient, db_session: AsyncSession) -> None:
    design = await _design(db_session)
    assert (await client.get(f"/api/v1/designs/{design.id}/discovered-links")).status_code == 401


async def test_unknown_design_is_404(client: AsyncClient, headers: dict) -> None:
    res = await client.get("/api/v1/designs/nope/discovered-links", headers=headers)
    assert res.status_code == 404


async def test_a_link_between_two_drawn_nodes_comes_shaped_as_its_edge(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    core, desk = await _device(db_session, "snmp-a"), await _device(db_session, "snmp-b")
    n_core, n_desk = await _node(db_session, design, core), await _node(db_session, design, desk)
    _link(db_session, "snmp-a", "snmp-b", label="port 2 → ether1", speed="1 Gbps", edge_type="fibre")
    await db_session.commit()

    body = await _get(client, headers, design)
    assert body["links"] == [{
        "source": n_core.id, "target": n_desk.id, "discovery_source": LLDP, "type": "fibre",
        "source_handle": "bottom", "target_handle": "top", "label": "port 2 → ether1", "speed": "1 Gbps",
    }]
    assert sorted(body["tracked_nodes"]) == sorted([n_core.id, n_desk.id])
    assert body["sources"] == [LLDP, FDB]


async def test_a_link_defaults_to_an_ethernet_edge(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    await _node(db_session, design, await _device(db_session, "snmp-a"))
    await _node(db_session, design, await _device(db_session, "snmp-b"))
    _link(db_session, "snmp-a", "snmp-b", source=FDB)
    await db_session.commit()

    (link,) = (await _get(client, headers, design))["links"]
    assert (link["type"], link["discovery_source"]) == ("ethernet", FDB)


async def test_a_link_with_one_end_off_the_design_is_left_out(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design, other = await _design(db_session), await _design(db_session, "Other")
    await _node(db_session, design, await _device(db_session, "snmp-a"))
    await _node(db_session, other, await _device(db_session, "snmp-b"))
    await _device(db_session, "snmp-c")  # in the inventory, on no canvas
    _link(db_session, "snmp-a", "snmp-b")
    _link(db_session, "snmp-a", "snmp-c")
    await db_session.commit()

    assert (await _get(client, headers, design))["links"] == []


async def test_only_snmp_links_are_reviewed(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    await _node(db_session, design, await _device(db_session, "a"))
    await _node(db_session, design, await _device(db_session, "b"))
    _link(db_session, "a", "b", source="unifi_uplink")
    _link(db_session, "a", "b", source="zigbee")
    await db_session.commit()

    assert (await _get(client, headers, design))["links"] == []


async def test_lldp_wins_over_the_mac_table_for_one_pair(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    await _node(db_session, design, await _device(db_session, "a"))
    await _node(db_session, design, await _device(db_session, "b"))
    _link(db_session, "a", "b", source=FDB, label="port 9")
    _link(db_session, "b", "a", source=LLDP, label="port 3 → eth0")
    await db_session.commit()

    (link,) = (await _get(client, headers, design))["links"]
    assert (link["discovery_source"], link["label"]) == (LLDP, "port 3 → eth0")


async def test_a_device_drawn_twice_gets_a_link_per_node(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    sw = await _device(db_session, "sw")
    first, second = await _node(db_session, design, sw), await _node(db_session, design, sw)
    host = await _node(db_session, design, await _device(db_session, "host"))
    _link(db_session, "sw", "host", source=FDB)
    await db_session.commit()

    links = (await _get(client, headers, design))["links"]
    assert sorted((link["source"], link["target"]) for link in links) == sorted(
        [(first.id, host.id), (second.id, host.id)]
    )


async def test_only_nodes_an_import_can_name_are_tracked(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    named = await _node(db_session, design, await _device(db_session, "a"))
    await _node(db_session, design, await _device(db_session, None))  # scanned, no IEEE
    await _node(db_session, design, None)  # drawn by hand

    assert (await _get(client, headers, design))["tracked_nodes"] == [named.id]


# ── the edge marker ──────────────────────────────────────────────────────────


async def test_approve_marks_the_edge_with_its_link_source(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    rows = []
    for ieee in ("snmp-a", "snmp-b"):
        row = InventoryDevice(id=str(uuid.uuid4()), status="pending", ieee_address=ieee, label=ieee,
                              suggested_type="switch", discovery_source="snmp", discovery_sources=["snmp"])
        db_session.add(row)
        rows.append(row)
    _link(db_session, "snmp-a", "snmp-b", label="port 2 → ether1")
    await db_session.commit()

    res = await client.post(
        "/api/v1/scan/pending/bulk-approve",
        json={"device_ids": [r.id for r in rows], "design_id": design.id},
        headers=headers,
    )
    assert res.status_code == 200, res.text
    (edge,) = res.json()["edges"]
    assert edge["discovery_source"] == LLDP
    stored = (await db_session.execute(select(Edge))).scalars().one()
    assert stored.discovery_source == LLDP


def _node_payload(**kwargs: object) -> dict:
    return {"id": str(uuid.uuid4()), "type": "server", "label": "N", "status": "unknown",
            "pos_x": 0, "pos_y": 0, **kwargs}


async def test_the_marker_round_trips_through_a_canvas_save(client: AsyncClient, headers: dict) -> None:
    n1, n2, n3 = _node_payload(), _node_payload(), _node_payload()
    found = {"id": str(uuid.uuid4()), "source": n1["id"], "target": n2["id"], "discovery_source": LLDP}
    drawn = {"id": str(uuid.uuid4()), "source": n2["id"], "target": n3["id"]}
    res = await client.post(
        "/api/v1/canvas/save",
        json={"nodes": [n1, n2, n3], "edges": [found, drawn], "viewport": {}},
        headers=headers,
    )
    assert res.status_code == 200, res.text

    edges = {e["id"]: e for e in (await client.get("/api/v1/canvas", headers=headers)).json()["edges"]}
    assert edges[found["id"]]["discovery_source"] == LLDP
    assert edges[drawn["id"]]["discovery_source"] is None


async def test_editing_an_edge_keeps_its_marker(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = await _design(db_session)
    a, b = await _node(db_session, design, None), await _node(db_session, design, None)
    edge = Edge(source=a.id, target=b.id, design_id=design.id, discovery_source=FDB)
    db_session.add(edge)
    await db_session.commit()

    res = await client.patch(f"/api/v1/edges/{edge.id}", json={"label": "renamed",
                                                                 "discovery_source": None}, headers=headers)
    assert res.status_code == 200, res.text
    assert res.json()["discovery_source"] == FDB


@pytest.mark.parametrize("source", [None, LLDP])
async def test_a_created_edge_carries_the_marker_it_is_given(
    client: AsyncClient, headers: dict, db_session: AsyncSession, source: str | None
) -> None:
    design = await _design(db_session)
    a, b = await _node(db_session, design, None), await _node(db_session, design, None)
    res = await client.post("/api/v1/edges", json={"source": a.id, "target": b.id, "design_id": design.id,
                                                   "discovery_source": source}, headers=headers)
    assert res.status_code in (200, 201), res.text
    assert res.json()["discovery_source"] == source
