"""Bulk deep rescan of picked inventory devices (issue #480)."""
import uuid
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.db.models import InventoryDevice, ScanRun

URL = "/api/v1/scan/pending/bulk-rescan"


async def _device(db_session, **fields) -> InventoryDevice:
    device = InventoryDevice(id=str(uuid.uuid4()), status="pending", services=[], **fields)
    db_session.add(device)
    await db_session.commit()
    return device


@pytest.mark.asyncio
async def test_bulk_rescan_requires_auth(client: AsyncClient, two_device_inventory):
    res = await client.post(URL, json={"device_ids": [d.id for d in two_device_inventory]})
    assert res.status_code == 401


@pytest.mark.asyncio
async def test_bulk_rescan_starts_one_run_for_every_device(
    client: AsyncClient, headers, two_device_inventory
):
    a, b = two_device_inventory
    with patch("app.api.routes.scan._background_devices_scan", new_callable=AsyncMock) as bg:
        res = await client.post(URL, headers=headers, json={"device_ids": [b.id, a.id]})
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["run"]["status"] == "running"
    assert data["run"]["kind"] == "device"
    # One run covering just these hosts, in the order asked.
    assert data["run"]["ranges"] == ["192.168.1.11/32", "192.168.1.10/32"]
    assert data["queued"] == [b.id, a.id]
    assert data["skipped"] == []
    bg.assert_called_once()
    run_id, device_ids, _deep_scan, full_ports, ports = bg.call_args.args
    assert run_id == data["run"]["id"]
    assert device_ids == [b.id, a.id]
    # Full range unless the caller says otherwise, as for one device.
    assert full_ports is True
    assert ports is None


@pytest.mark.asyncio
async def test_bulk_rescan_passes_the_requested_port_range(
    client: AsyncClient, headers, two_device_inventory
):
    with patch("app.api.routes.scan._background_devices_scan", new_callable=AsyncMock) as bg:
        res = await client.post(
            URL,
            headers=headers,
            json={"device_ids": [d.id for d in two_device_inventory], "ports": " 1-1024 "},
        )
    assert res.status_code == 200, res.text
    assert bg.call_args.args[4] == "1-1024"


@pytest.mark.asyncio
async def test_bulk_rescan_rejects_a_bad_request(client: AsyncClient, headers, two_device_inventory):
    ids = [d.id for d in two_device_inventory]
    for body in ({"device_ids": []}, {"device_ids": ids, "ports": "100-50"}, {}):
        res = await client.post(URL, headers=headers, json=body)
        assert res.status_code == 422, f"{body}: {res.text}"


@pytest.mark.asyncio
async def test_bulk_rescan_reports_what_it_leaves_out(client: AsyncClient, headers, db_session):
    ok = await _device(db_session, ip="192.168.1.30, 10.0.0.30")
    no_ip = await _device(db_session, ip=None, hostname="zigbee-lamp")
    bad_ip = await _device(db_session, ip="not-an-address")
    hidden = await _device(db_session, ip="192.168.1.31")
    hidden.status = "hidden"
    await db_session.commit()
    # A second row on an address already queued: one sweep covers both.
    same_ip = await _device(db_session, ip="192.168.1.30")
    unknown = str(uuid.uuid4())

    with patch("app.api.routes.scan._background_devices_scan", new_callable=AsyncMock) as bg:
        res = await client.post(
            URL,
            headers=headers,
            json={"device_ids": [ok.id, no_ip.id, ok.id, bad_ip.id, hidden.id, same_ip.id, unknown]},
        )
    assert res.status_code == 200, res.text
    data = res.json()
    # Asked twice, queued once; the first valid address is the one swept.
    assert data["queued"] == [ok.id]
    assert data["run"]["ranges"] == ["192.168.1.30/32"]
    assert data["skipped"] == [
        {"device_id": no_ip.id, "reason": "no_ip"},
        {"device_id": bad_ip.id, "reason": "no_ip"},
        {"device_id": hidden.id, "reason": "hidden"},
        {"device_id": same_ip.id, "reason": "already_scanning"},
        {"device_id": unknown, "reason": "not_found"},
    ]
    assert bg.call_args.args[1] == [ok.id]


@pytest.mark.asyncio
async def test_bulk_rescan_and_single_rescans_never_overlap(
    client: AsyncClient, headers, two_device_inventory
):
    """A host under any running deep scan is not swept a second time."""
    a, b = two_device_inventory
    with patch("app.api.routes.scan._background_device_scan", new_callable=AsyncMock), \
         patch("app.api.routes.scan._background_devices_scan", new_callable=AsyncMock):
        single = await client.post(f"/api/v1/scan/pending/{a.id}/rescan", headers=headers)
        assert single.status_code == 200, single.text

        bulk = await client.post(URL, headers=headers, json={"device_ids": [a.id, b.id]})
        assert bulk.status_code == 200, bulk.text
        assert bulk.json()["queued"] == [b.id]
        assert bulk.json()["skipped"] == [{"device_id": a.id, "reason": "already_scanning"}]

        # And the other way round: the bulk run now holds b.
        again = await client.post(f"/api/v1/scan/pending/{b.id}/rescan", headers=headers)
    assert again.status_code == 409
    assert "already running" in again.json()["detail"]


@pytest.mark.asyncio
async def test_bulk_rescan_with_nothing_to_scan_is_409(client: AsyncClient, headers, db_session):
    first = await _device(db_session, ip=None)
    second = await _device(db_session, ip=None)

    with patch("app.api.routes.scan._background_devices_scan", new_callable=AsyncMock) as bg:
        res = await client.post(
            URL, headers=headers, json={"device_ids": [first.id, second.id, str(uuid.uuid4())]}
        )
    assert res.status_code == 409
    assert res.json()["detail"] == (
        "None of the selected devices can be deep-scanned "
        "(2 without an IP address, 1 not in the inventory)"
    )
    bg.assert_not_called()
    runs = (await db_session.execute(select(ScanRun))).scalars().all()
    assert runs == []


@pytest.mark.asyncio
async def test_bulk_rescan_can_be_stopped(client: AsyncClient, headers, two_device_inventory):
    with patch("app.api.routes.scan._background_devices_scan", new_callable=AsyncMock):
        started = await client.post(
            URL, headers=headers, json={"device_ids": [d.id for d in two_device_inventory]}
        )
    run_id = started.json()["run"]["id"]
    stopped = await client.post(f"/api/v1/scan/{run_id}/stop", headers=headers)
    assert stopped.status_code == 200
    run = (await client.get(f"/api/v1/scan/runs/{run_id}", headers=headers)).json()
    assert run["status"] == "cancelled"


@pytest.mark.asyncio
async def test_bulk_rescan_refreshes_every_device(
    client: AsyncClient, headers, db_session, two_device_inventory
):
    """End to end: the background run sweeps each host and records the result."""
    scanned: list[tuple[str, str]] = []

    def _nmap(host_dict, port_spec, bounded=False):
        scanned.append((host_dict["ip"], port_spec))
        host_dict["open_ports"] = [{"port": 443, "protocol": "tcp", "banner": "nginx"}]
        return host_dict

    ids = [d.id for d in two_device_inventory]
    with patch("app.services.scanner._nmap_scan_single", side_effect=_nmap), \
         patch("app.api.routes.status.broadcast_scan_update", new_callable=AsyncMock):
        res = await client.post(URL, headers=headers, json={"device_ids": ids, "ports": "443"})
    assert res.status_code == 200, res.text
    run_id = res.json()["run"]["id"]

    assert scanned == [("192.168.1.10", "443"), ("192.168.1.11", "443")]
    run = (await client.get(f"/api/v1/scan/runs/{run_id}", headers=headers)).json()
    assert run["status"] == "done"
    assert run["error"] is None
    # The run wrote through its own session; drop this one's cached rows.
    db_session.expire_all()
    rows = (await db_session.execute(
        select(InventoryDevice).where(InventoryDevice.id.in_(ids))
    )).scalars().all()
    assert len(rows) == 2
    for row in rows:
        assert {s["port"] for s in row.services} == {443}
