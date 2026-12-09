"""The inventory upsert shared by the UniFi, Omada and Tailscale importers."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import InventoryDevice
from app.services.inventory_upsert import UpsertSpec, upsert_inventory

BY_MAC = UpsertSpec(source="unifi", sources=frozenset({"unifi", "unifi-client"}))
BY_IP = UpsertSpec(source="tailscale", sources=frozenset({"tailscale"}), match="ip", skip_ieee_prefix="tailscale-")

MAC = "aa:bb:cc:dd:ee:ff"


def _dev(**over: Any) -> dict[str, Any]:
    return {
        "ieee_address": f"unifi-{MAC}",
        "ip": "192.168.1.20",
        "mac": MAC,
        "hostname": "nas",
        "label": "NAS",
        "type": "nas",
        "vendor": "Synology",
        "model": "DS920+",
        "properties": [{"key": "Uptime", "value": "3 days", "icon": None, "visible": False}],
        **over,
    }


async def _rows(db: AsyncSession) -> list[InventoryDevice]:
    return list((await db.execute(select(InventoryDevice).order_by(InventoryDevice.discovered_at))).scalars().all())


def _row(**over: Any) -> InventoryDevice:
    fields: dict[str, Any] = {"status": "pending", "discovery_source": "ip", "discovery_sources": ["ip"], **over}
    return InventoryDevice(**fields)


async def test_a_new_device_lands_pending_under_its_source(db_session: AsyncSession):
    counts = await upsert_inventory(db_session, BY_MAC, [_dev(source="unifi-client"), _dev(ieee_address=None)])
    assert counts == (1, 0)
    [row] = await _rows(db_session)
    assert (row.status, row.discovery_source, row.discovery_sources) == ("pending", "unifi-client", ["unifi-client"])
    assert (row.ip, row.mac, row.hostname, row.friendly_name, row.suggested_type) == (
        "192.168.1.20", MAC, "nas", "NAS", "nas"
    )
    assert (row.vendor, row.model) == ("Synology", "DS920+")


async def test_a_reimport_updates_in_place(db_session: AsyncSession):
    await upsert_inventory(db_session, BY_MAC, [_dev()])
    counts = await upsert_inventory(db_session, BY_MAC, [_dev(ieee_address=f"UNIFI-{MAC.upper()}")])
    assert counts == (0, 1)
    assert len(await _rows(db_session)) == 1


async def test_one_batch_reporting_a_device_twice_makes_one_row(db_session: AsyncSession):
    counts = await upsert_inventory(db_session, BY_MAC, [_dev(), _dev(ieee_address="unifi-other-key")])
    assert counts == (1, 1)
    assert len(await _rows(db_session)) == 1


async def test_a_row_only_this_importer_saw_is_refreshed(db_session: AsyncSession):
    await upsert_inventory(db_session, BY_MAC, [_dev()])
    await upsert_inventory(db_session, BY_MAC, [_dev(source="unifi-client", hostname="nas2", label="NAS 2", ip="192.168.1.21")])
    [row] = await _rows(db_session)
    assert (row.hostname, row.friendly_name, row.ip) == ("nas2", "NAS 2", "192.168.1.21")
    assert row.discovery_sources == ["unifi", "unifi-client"]


async def test_a_row_another_source_knows_keeps_its_description(db_session: AsyncSession):
    db_session.add(_row(
        ieee_address="pve-pve1-101", mac=MAC, ip="192.168.1.20", hostname="nas-lxc", suggested_type="lxc",
        discovery_source="proxmox", discovery_sources=["proxmox"],
    ))
    await db_session.commit()
    await upsert_inventory(db_session, BY_MAC, [_dev()])
    [row] = await _rows(db_session)
    assert row.ieee_address == "pve-pve1-101"
    assert (row.hostname, row.suggested_type) == ("nas-lxc", "lxc")
    assert (row.friendly_name, row.vendor) == ("NAS", "Synology")  # only what it lacked
    assert row.discovery_sources == ["proxmox", "unifi"]


async def test_a_legacy_row_without_a_source_list_is_not_taken_over(db_session: AsyncSession):
    db_session.add(_row(mac=MAC, hostname="scanned", discovery_source="ip", discovery_sources=[]))
    await db_session.commit()
    await upsert_inventory(db_session, BY_MAC, [_dev()])
    [row] = await _rows(db_session)
    assert row.hostname == "scanned"
    assert row.discovery_sources == ["ip", "unifi"]


async def test_the_oldest_row_wins_when_two_share_a_mac(db_session: AsyncSession):
    now = datetime.now(timezone.utc)
    db_session.add_all([
        _row(mac=MAC, hostname="newer", discovered_at=now),
        _row(mac=MAC, hostname="older", discovered_at=now - timedelta(days=1)),
    ])
    await db_session.commit()
    await upsert_inventory(db_session, BY_MAC, [_dev()])
    older, newer = await _rows(db_session)
    assert older.discovery_sources == ["ip", "unifi"]
    assert newer.discovery_sources == ["ip"]


async def test_an_approved_row_stays_approved_and_a_hidden_one_comes_back(db_session: AsyncSession):
    db_session.add_all([
        _row(mac=MAC, status="approved"),
        _row(mac="11:22:33:44:55:66", status="hidden"),
    ])
    await db_session.commit()
    await upsert_inventory(db_session, BY_MAC, [_dev(), _dev(ieee_address="unifi-2", mac="11:22:33:44:55:66")])
    statuses = {r.mac: r.status for r in await _rows(db_session)}
    assert statuses == {MAC: "approved", "11:22:33:44:55:66": "pending"}


async def test_properties_refresh_and_keep_the_users_choices(db_session: AsyncSession):
    await upsert_inventory(db_session, BY_MAC, [_dev()])
    [row] = await _rows(db_session)
    row.properties = [
        {"key": "Uptime", "value": "3 days", "icon": None, "visible": True},
        {"key": "Rack", "value": "R1", "icon": None, "visible": True},
    ]
    await db_session.commit()
    await upsert_inventory(db_session, BY_MAC, [_dev(properties=[{"key": "Uptime", "value": "4 days", "icon": None, "visible": False}])])
    await db_session.refresh(row)
    props = {p["key"]: p for p in row.properties}
    assert (props["Uptime"]["value"], props["Uptime"]["visible"]) == ("4 days", True)
    assert props["Rack"]["value"] == "R1"


# --- matching on the address (an importer that reports no MAC) ------------------


def _ts(node: str = "n1", ip: str = "100.64.0.5", **over: Any) -> dict[str, Any]:
    return {"ieee_address": f"tailscale-{node}", "ip": ip, "mac": None, "hostname": node, "label": node, **over}


async def test_by_ip_reaches_a_row_holding_the_address_among_others(db_session: AsyncSession):
    db_session.add(_row(ieee_address="pve-pve1-101", ip="192.168.1.20, 100.64.0.5"))
    await db_session.commit()
    assert await upsert_inventory(db_session, BY_IP, [_ts()]) == (0, 1)
    [row] = await _rows(db_session)
    assert row.ieee_address == "pve-pve1-101"


async def test_by_ip_compares_whole_addresses(db_session: AsyncSession):
    db_session.add(_row(ip="100.64.0.50"))
    await db_session.commit()
    assert await upsert_inventory(db_session, BY_IP, [_ts()]) == (1, 0)


async def test_by_ip_skips_a_row_keyed_to_another_node_of_the_platform(db_session: AsyncSession):
    db_session.add(_row(ieee_address="tailscale-old", ip="100.64.0.5"))
    await db_session.commit()
    assert await upsert_inventory(db_session, BY_IP, [_ts(node="new")]) == (1, 0)


async def test_merge_ip_sees_the_row_before_its_properties_are_refreshed(db_session: AsyncSession):
    seen: list[Any] = []

    def merge_ip(row: InventoryDevice, ip: str | None) -> str | None:
        seen.append([p["value"] for p in row.properties or []])
        return f"{row.ip}, {ip}"

    spec = UpsertSpec(source="tailscale", sources=frozenset({"tailscale"}), match="ip", merge_ip=merge_ip)
    prop = {"key": "Tailscale IP", "icon": None, "visible": False}
    db_session.add(_row(ieee_address="tailscale-n1", ip="192.168.1.20", properties=[{**prop, "value": "old"}]))
    await db_session.commit()
    await upsert_inventory(db_session, spec, [_ts(properties=[{**prop, "value": "new"}])])
    [row] = await _rows(db_session)
    assert seen == [["old"]]
    assert row.ip == "192.168.1.20, 100.64.0.5"
