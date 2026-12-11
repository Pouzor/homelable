"""UniFi uplinks → discovered links → edges on approve (#639).

Records are trimmed stat/device shapes: ``uplink.uplink_mac`` names the
upstream device, ``uplink.mac`` is the device's own interface.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes.unifi import _persist_devices
from app.db.models import Design, Edge, InventoryDevice, InventoryDeviceLink
from app.services.unifi_service import SOURCE_UPLINK, _normalize, _uplink

GW = "e4:38:83:00:00:01"
SW = "e4:38:83:00:00:02"
AP = "e4:38:83:00:00:03"
MESH = "e4:38:83:00:00:04"
WAN_MODEM = "00:11:22:33:44:55"


def _site(sw_port: int = 9) -> list[dict[str, Any]]:
    """UDM Pro → USW (SFP+ 10G) → AP (copper 1G) → meshed AP."""
    return [
        _normalize({"mac": GW, "name": "UDM Pro", "type": "udm",
                    "uplink": {"type": "wire", "uplink_mac": WAN_MODEM, "mac": GW}}),
        _normalize({"mac": SW, "name": "USW 24", "type": "usw",
                    "uplink": {"type": "wire", "uplink_mac": GW, "uplink_remote_port": 10,
                               "port_idx": 25, "media": "SFP+", "speed": 10000, "mac": SW}}),
        _normalize({"mac": AP, "name": "U7 Pro", "type": "uap",
                    "uplink": {"type": "wire", "uplink_mac": SW, "uplink_remote_port": sw_port,
                               "port_idx": 1, "media": "GE", "speed": 1000}}),
        _normalize({"mac": MESH, "name": "U6 Mesh", "type": "uap",
                    "uplink": {"type": "wireless", "uplink_mac": AP}}),
    ]


async def _links(db: AsyncSession) -> dict[tuple[str, str], InventoryDeviceLink]:
    rows = (await db.execute(select(InventoryDeviceLink))).scalars().all()
    return {(r.source_ieee, r.target_ieee): r for r in rows}


# ── parsing ────────────────────────────────────────────────────────────────


def test_wired_uplink_carries_ports_speed_and_fibre() -> None:
    up = _uplink({"uplink": {"uplink_mac": GW.upper(), "uplink_remote_port": "10", "port_idx": 25,
                             "media": "SFP+", "speed": 10000}}, SW)
    assert up == {"mac": GW, "edge_type": "fibre", "label": "port 10 → 25", "speed": "10 Gbps"}


def test_copper_uplink_without_local_port() -> None:
    up = _uplink({"uplink": {"uplink_mac": SW, "uplink_remote_port": 3, "media": "GE", "speed": 2500}}, AP)
    assert up == {"mac": SW, "edge_type": "ethernet", "label": "port 3", "speed": "2.5 Gbps"}


def test_slow_and_unknown_speed() -> None:
    assert _uplink({"uplink": {"uplink_mac": SW, "speed": 100}}, AP)["speed"] == "100 Mbps"  # type: ignore[index]
    assert _uplink({"uplink": {"uplink_mac": SW, "speed": 0}}, AP)["speed"] is None  # type: ignore[index]


def test_wireless_uplink_is_wifi_without_port() -> None:
    up = _uplink({"uplink": {"type": "wireless", "uplink_mac": AP, "uplink_remote_port": 1}}, MESH)
    assert up == {"mac": AP, "edge_type": "wifi", "label": None, "speed": None}


def test_own_interface_mac_is_not_a_parent() -> None:
    """`uplink.mac` is this device's own interface, never the upstream."""
    assert _uplink({"uplink": {"mac": "aa:aa:aa:aa:aa:aa"}}, SW) is None


def test_no_or_self_uplink() -> None:
    assert _uplink({}, SW) is None
    assert _uplink({"uplink": {"uplink_mac": SW}}, SW) is None


# ── persistence ────────────────────────────────────────────────────────────


async def test_import_records_one_link_per_uplink(db_session: AsyncSession) -> None:
    await _persist_devices(db_session, _site())

    links = await _links(db_session)
    # The gateway's WAN modem is not imported: no link for it.
    assert set(links) == {
        (f"unifi-{GW}", f"unifi-{SW}"),
        (f"unifi-{SW}", f"unifi-{AP}"),
        (f"unifi-{AP}", f"unifi-{MESH}"),
    }
    sw = links[(f"unifi-{GW}", f"unifi-{SW}")]
    assert (sw.discovery_source, sw.edge_type, sw.label, sw.speed) == (
        SOURCE_UPLINK, "fibre", "port 10 → 25", "10 Gbps",
    )
    assert links[(f"unifi-{AP}", f"unifi-{MESH}")].edge_type == "wifi"


async def test_resync_replaces_links_without_duplicates(db_session: AsyncSession) -> None:
    await _persist_devices(db_session, _site(sw_port=9))
    await _persist_devices(db_session, _site(sw_port=12))

    links = await _links(db_session)
    assert len(links) == 3
    assert links[(f"unifi-{SW}", f"unifi-{AP}")].label == "port 12 → 1"


async def test_resync_drops_an_uplink_the_controller_no_longer_reports(db_session: AsyncSession) -> None:
    await _persist_devices(db_session, _site())
    site = _site()
    site[3]["uplink"] = None  # the mesh AP got wired to something outside the import
    await _persist_devices(db_session, site)

    assert (f"unifi-{AP}", f"unifi-{MESH}") not in await _links(db_session)


async def test_resync_leaves_other_sources_links_alone(db_session: AsyncSession) -> None:
    db_session.add(InventoryDeviceLink(source_ieee=f"unifi-{SW}", target_ieee="pve-guest",
                                       discovery_source="proxmox"))
    await db_session.commit()

    await _persist_devices(db_session, _site())

    assert (f"unifi-{SW}", "pve-guest") in await _links(db_session)


async def test_link_uses_the_ieee_the_row_already_holds(db_session: AsyncSession) -> None:
    """A switch another importer found first keeps its own IEEE; the link must follow it."""
    db_session.add(InventoryDevice(id=str(uuid.uuid4()), ieee_address="omada-sw", mac=SW,
                                   status="pending", discovery_source="omada",
                                   discovery_sources=["omada"]))
    await db_session.commit()

    await _persist_devices(db_session, _site())

    links = await _links(db_session)
    assert (f"unifi-{GW}", "omada-sw") in links
    assert ("omada-sw", f"unifi-{AP}") in links


async def test_clients_only_import_keeps_infra_links(db_session: AsyncSession) -> None:
    await _persist_devices(db_session, _site())
    client = {"ieee_address": "unifi-bc:24:11:00:00:01", "mac": "bc:24:11:00:00:01",
              "label": "laptop", "type": "laptop", "source": "unifi-client", "properties": []}
    await _persist_devices(db_session, [client])

    assert len(await _links(db_session)) == 3


# ── approve → edges ────────────────────────────────────────────────────────


async def test_bulk_approve_draws_typed_labelled_uplinks(
    client: AsyncClient, headers: dict, db_session: AsyncSession
) -> None:
    design = Design(id=str(uuid.uuid4()), name="Net")
    db_session.add(design)
    await db_session.commit()
    await _persist_devices(db_session, _site())

    rows = (await db_session.execute(select(InventoryDevice))).scalars().all()
    by_ieee = {r.ieee_address: r.id for r in rows}
    res = await client.post(
        "/api/v1/scan/pending/bulk-approve",
        json={"device_ids": list(by_ieee.values()), "design_id": design.id},
        headers=headers,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["edges_created"] == 3
    node_of = dict(zip(body["device_ids"], body["node_ids"], strict=True))

    sw_edge = next(e for e in body["edges"] if e["target"] == node_of[by_ieee[f"unifi-{SW}"]])
    assert sw_edge["source"] == node_of[by_ieee[f"unifi-{GW}"]]
    assert (sw_edge["type"], sw_edge["label"], sw_edge["speed"]) == ("fibre", "port 10 → 25", "10 Gbps")
    assert (sw_edge["source_handle"], sw_edge["target_handle"]) == ("bottom", "top")

    edges = (await db_session.execute(select(Edge))).scalars().all()
    assert {e.type for e in edges} == {"fibre", "ethernet", "wifi"}
    mesh = next(e for e in edges if e.type == "wifi")
    assert (mesh.label, mesh.speed) == (None, None)


@pytest.mark.parametrize("approve_order", [("sw", "gw"), ("gw", "sw")])
async def test_single_approve_links_in_either_order(
    client: AsyncClient, headers: dict, db_session: AsyncSession, approve_order: tuple[str, str]
) -> None:
    design = Design(id=str(uuid.uuid4()), name="Net")
    db_session.add(design)
    await db_session.commit()
    await _persist_devices(db_session, _site()[:2])

    rows = {r.mac: r.id for r in (await db_session.execute(select(InventoryDevice))).scalars().all()}
    ids = {"gw": rows[GW], "sw": rows[SW]}
    created = []
    for key in approve_order:
        res = await client.post(
            f"/api/v1/scan/pending/{ids[key]}/approve",
            json={"type": "switch" if key == "sw" else "router", "label": key, "design_id": design.id},
            headers=headers,
        )
        assert res.status_code == 200, res.text
        created.append(res.json()["edges_created"])

    # The link resolves when its second end is drawn, whichever that is.
    assert created == [0, 1]
    edge = (await db_session.execute(select(Edge))).scalar_one()
    assert edge.label == "port 10 → 25"
