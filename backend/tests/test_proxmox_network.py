"""The Proxmox network option: bridges, guest NIC/VLAN wiring and storage.

Off by default; on, a guest on a known bridge hangs host→bridge→guest instead
of host→guest, and the bridge→guest link carries its NICs and VLAN tag.
"""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.api.routes.proxmox import _guest_visibility_advisory, _persist_pending_import
from app.core.config import Settings, settings
from app.db.models import Design, Edge, InventoryDevice, InventoryDeviceLink, Node
from app.services import proxmox_service as svc
from app.services.device_approval import resolve_pending_links_for_ieee

_GB = 1024 ** 3

NETWORK = [
    {"iface": "vmbr0", "type": "bridge", "bridge_ports": "eno1", "cidr": "192.168.1.10/24", "active": 1},
    {"iface": "vmbr1", "type": "bridge", "bridge_ports": "eno2", "bridge_vlan_aware": 1, "active": 1},
    {"iface": "vmbr1.145", "type": "vlan", "vlan-raw-device": "vmbr1", "vlan-id": 145},
    {"iface": "vmbr1.150", "type": "vlan"},
    {"iface": "eno1", "type": "eth", "active": 1},
    {"iface": "bond0", "type": "bond"},
]
STORAGE = [
    {"storage": "local", "type": "dir", "total": 100 * _GB, "used": 12 * _GB, "active": 1},
    {"storage": "local-lvm", "type": "lvmthin", "total": 800 * _GB, "used": 40 * _GB, "active": 1},
    {"storage": "nas", "type": "nfs", "active": 0},
]


@pytest.fixture(autouse=True)
def _restore_settings():
    saved = (
        settings.proxmox_token_id, settings.proxmox_token_secret, settings.proxmox_host,
        settings.proxmox_endpoints, settings.proxmox_sync_include_network,
    )
    yield
    (
        settings.proxmox_token_id, settings.proxmox_token_secret, settings.proxmox_host,
        settings.proxmox_endpoints, settings.proxmox_sync_include_network,
    ) = saved


# --- parsing ---------------------------------------------------------------

def test_guest_nics_read_bridge_tag_and_trunks_in_index_order() -> None:
    config = {
        "net10": "virtio=BC:24:11:00:00:0A,bridge=vmbr1,trunks=10;20",
        "net0": "virtio=BC:24:11:00:00:01,bridge=vmbr1,tag=150,firewall=1",
        "net2": "name=eth2,bridge=vmbr0,hwaddr=BC:24:11:00:00:02,ip=dhcp,type=veth",
        "net3": "e1000=BC:24:11:00:00:03",  # no bridge: skipped
        "name": "web",
    }
    assert svc._extract_guest_nics(config) == [
        {"name": "net0", "bridge": "vmbr1", "tag": 150, "trunks": None},
        {"name": "net2", "bridge": "vmbr0", "tag": None, "trunks": None},
        {"name": "net10", "bridge": "vmbr1", "tag": None, "trunks": "10;20"},
    ]
    assert svc._extract_guest_nics(None) == []


def test_guest_disks_skip_cdrom_passthrough_and_none() -> None:
    config = {
        "scsi0": "local-lvm:vm-110-disk-0,iothread=1,size=32G",
        "scsi1": "nas:110/vm-110-disk-1.qcow2,size=100G",
        "ide2": "local:iso/debian.iso,media=cdrom",
        "sata0": "/dev/disk/by-id/ata-WDC",
        "ide0": "none,media=cdrom",
        "efidisk0": "local-lvm:vm-110-disk-2,efitype=4m,size=4M",
        "rootfs": "local-zfs:subvol-200-disk-0,size=8G",
        "mp0": "nas:200/vm-200-disk-1.raw,mp=/data,size=50G",
    }
    names = [(d["name"], d["storage"], d["size"]) for d in svc._extract_guest_disks(config)]
    assert names == [
        ("efidisk0", "local-lvm", "4M"),
        ("mp0", "nas", "50G"),
        ("rootfs", "local-zfs", "8G"),
        ("scsi0", "local-lvm", "32G"),
        ("scsi1", "nas", "100G"),
    ]


def test_guest_storage_property() -> None:
    disks = [{"name": "scsi0", "storage": "local-lvm", "size": "32G"}, {"name": "mp0", "storage": "nas", "size": None}]
    [prop] = svc._guest_storage_property(disks)
    assert prop["key"] == "Storage"
    assert prop["value"] == "scsi0 local-lvm 32G, mp0 nas"
    assert prop["visible"] is False
    assert svc._guest_storage_property([]) == []


def test_host_storage_property_lists_active_pools_with_usage() -> None:
    [prop] = svc._host_storage_property(STORAGE)
    assert prop["value"] == "local (dir) 12.0/100.0 GB, local-lvm (lvmthin) 40.0/800.0 GB"
    assert svc._host_storage_property(None) == []
    assert svc._host_storage_property([{"storage": "x", "active": 0}]) == []


def test_bridge_nodes_are_switches_without_ip_and_list_their_vlans() -> None:
    nodes = svc._bridge_nodes("pve1", NETWORK)
    assert [n["bridge"] for n in nodes] == ["vmbr0", "vmbr1"]
    vmbr0, vmbr1 = nodes
    assert vmbr0["type"] == "switch"
    assert vmbr0["ieee_address"] == "pve-bridge-pve1-vmbr0"
    assert vmbr0["parent_ieee"] == "pve-node-pve1"
    # The bridge carries the host's address: it must not become an identity.
    assert vmbr0["ip"] is None and vmbr0["mac"] is None
    props0 = {p["key"]: p["value"] for p in vmbr0["extra_properties"]}
    assert props0 == {"Bridge": "vmbr0", "VLAN aware": "no", "Ports": "eno1", "Address": "192.168.1.10/24"}
    props1 = {p["key"]: p["value"] for p in vmbr1["extra_properties"]}
    assert props1["VLAN aware"] == "yes"
    # Both the explicit raw device and the dotted name are understood.
    assert props1["VLANs"] == "145, 150"
    assert svc._bridge_nodes("pve1", None) == []


def test_bridge_ieee_is_scoped_by_endpoint_name() -> None:
    assert svc._bridge_ieee("pve1", "vmbr0", "lab") == "pve-bridge-lab-pve1-vmbr0"


def test_bridge_properties_reach_the_property_list() -> None:
    [bridge, _] = svc._bridge_nodes("pve1", NETWORK)
    keys = [p["key"] for p in svc.build_proxmox_properties(bridge)]
    assert keys == ["Kind", "Bridge", "VLAN aware", "Ports", "Address", "Source"]


def _guest(vmid: int, nics: list[dict] | None) -> dict:
    node = svc._guest_node({"vmid": vmid, "name": f"g{vmid}", "status": "running"}, "pve1", "qemu", None)
    assert node is not None
    if nics is not None:
        node["nics"] = nics
    return node


def _nic(name: str, bridge: str, tag: int | None = None) -> dict:
    return {"name": name, "bridge": bridge, "tag": tag, "trunks": None}


def test_parse_inventory_wires_guests_through_their_bridges() -> None:
    guests = [
        _guest(101, [_nic("net0", "vmbr1", 150)]),
        _guest(102, [_nic("net0", "vmbr1", 145), _nic("net1", "vmbr1", 150)]),
        _guest(103, [_nic("net0", "vmbr0"), _nic("net1", "vmbr1", 150)]),
        _guest(104, [_nic("net0", "vnet7")]),  # SDN vnet: no bridge node
        _guest(105, []),
    ]
    nodes, edges = svc._parse_inventory(
        [{"node": "pve1", "status": "online"}],
        {"pve1": guests},
        network_by_host={"pve1": {"network": NETWORK, "storage": STORAGE}},
    )
    host = next(n for n in nodes if n["type"] == "proxmox")
    assert [p["key"] for p in host["extra_properties"]] == ["Storage"]
    assert {n["id"] for n in nodes if n["type"] == "switch"} == {
        "pve-bridge-pve1-vmbr0", "pve-bridge-pve1-vmbr1",
    }

    by_pair = {(e["source"], e["target"]): e for e in edges}
    b0, b1 = "pve-bridge-pve1-vmbr0", "pve-bridge-pve1-vmbr1"
    assert by_pair[("pve-node-pve1", b0)]["kind"] == "bridge"
    assert by_pair[("pve-node-pve1", b1)]["kind"] == "bridge"

    one = by_pair[(b1, "pve-pve1-101")]
    assert (one["label"], one["edge_type"], one["vlan_id"]) == ("net0 · VLAN 150", "vlan", 150)
    # Two NICs, two tags on one bridge: one link, both NICs, no single VLAN.
    two = by_pair[(b1, "pve-pve1-102")]
    assert (two["label"], two["edge_type"], two["vlan_id"]) == ("net0 · VLAN 145, net1 · VLAN 150", None, None)
    # Two bridges: one link each.
    assert by_pair[(b0, "pve-pve1-103")]["label"] == "net0"
    assert by_pair[(b0, "pve-pve1-103")]["edge_type"] is None
    assert by_pair[(b1, "pve-pve1-103")]["vlan_id"] == 150
    # Bridged guests lose the direct host link; the others keep it.
    assert ("pve-node-pve1", "pve-pve1-101") not in by_pair
    assert "kind" not in by_pair[("pve-node-pve1", "pve-pve1-104")]
    assert "kind" not in by_pair[("pve-node-pve1", "pve-pve1-105")]


def test_parse_inventory_without_network_is_unchanged() -> None:
    nodes, edges = svc._parse_inventory(
        [{"node": "pve1", "status": "online"}],
        {"pve1": [_guest(101, [_nic("net0", "vmbr1", 150)])]},
    )
    assert [n["type"] for n in nodes] == ["proxmox", "vm"]
    assert edges == [{"source": "pve-node-pve1", "target": "pve-pve1-101"}]
    assert "extra_properties" not in nodes[0]


def _fake_api(network_error: bool = False):
    calls: list[str] = []

    async def fake_get_json(client, path: str):
        calls.append(path)
        if path == "/nodes":
            return [{"node": "pve1", "status": "online"}]
        if path == "/nodes/pve1/qemu":
            return [{"vmid": 110, "name": "web", "status": "stopped"}]
        if path == "/nodes/pve1/lxc":
            return []
        if path == "/nodes/pve1/qemu/110/config":
            return {
                "net0": "virtio=BC:24:11:AA:BB:CC,bridge=vmbr1,tag=150",
                "scsi0": "local-lvm:vm-110-disk-0,size=32G",
            }
        if path in ("/nodes/pve1/network", "/nodes/pve1/storage"):
            if network_error:
                raise httpx.HTTPError("forbidden")
            return NETWORK if path.endswith("network") else STORAGE
        return None

    return fake_get_json, calls


@pytest.mark.asyncio
async def test_fetch_without_the_option_never_reads_network_or_storage() -> None:
    fake, calls = _fake_api()
    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake)):
        nodes, edges = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "s")
    assert not any(p.endswith(("/network", "/storage")) for p in calls)
    assert [n["type"] for n in nodes] == ["proxmox", "vm"]
    assert "nics" not in nodes[1]
    assert edges == [{"source": "pve-node-pve1", "target": "pve-pve1-110"}]


@pytest.mark.asyncio
async def test_fetch_with_the_option_reads_bridges_nics_and_disks() -> None:
    fake, _ = _fake_api()
    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake)):
        nodes, edges = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "s", include_network=True)
    vm = next(n for n in nodes if n["type"] == "vm")
    assert vm["nics"] == [_nic("net0", "vmbr1", 150)]
    assert vm["extra_properties"][0]["value"] == "scsi0 local-lvm 32G"
    assert {"source": "pve-bridge-pve1-vmbr1", "target": "pve-pve1-110", "kind": "bridge",
            "label": "net0 · VLAN 150", "edge_type": "vlan", "vlan_id": 150} in edges


@pytest.mark.asyncio
async def test_fetch_keeps_the_host_link_when_the_network_call_fails() -> None:
    fake, _ = _fake_api(network_error=True)
    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake)):
        nodes, edges = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "s", include_network=True)
    assert [n["type"] for n in nodes] == ["proxmox", "vm"]
    assert edges == [{"source": "pve-node-pve1", "target": "pve-pve1-110"}]


# --- persistence -----------------------------------------------------------

def _inventory(include_network: bool) -> tuple[list[dict], list[dict]]:
    guests = [_guest(101, [_nic("net0", "vmbr1", 150)]), _guest(102, [])]
    return svc._parse_inventory(
        [{"node": "pve1", "status": "online", "ip": "192.168.1.10"}],
        {"pve1": guests},
        network_by_host={"pve1": {"network": NETWORK, "storage": STORAGE}} if include_network else None,
    )


async def _links(db) -> set[tuple[str, str, str, str | None, str | None, int | None]]:
    rows = (await db.execute(select(InventoryDeviceLink))).scalars().all()
    return {(r.source_ieee, r.target_ieee, r.discovery_source, r.edge_type, r.label, r.vlan_id) for r in rows}


@pytest.mark.asyncio
async def test_persist_records_bridges_and_their_links(db_session) -> None:
    nodes, edges = _inventory(include_network=True)
    await _persist_pending_import(db_session, nodes, edges)

    bridge = (await db_session.execute(
        select(InventoryDevice).where(InventoryDevice.ieee_address == "pve-bridge-pve1-vmbr1")
    )).scalar_one()
    assert bridge.suggested_type == "switch"
    assert bridge.ip is None
    assert bridge.status == "pending"
    assert {p["key"] for p in bridge.properties} >= {"Bridge", "VLAN aware", "VLANs"}

    links = await _links(db_session)
    assert ("pve-node-pve1", "pve-bridge-pve1-vmbr1", "proxmox_bridge", None, None, None) in links
    assert ("pve-bridge-pve1-vmbr1", "pve-pve1-101", "proxmox_bridge", "vlan", "net0 · VLAN 150", 150) in links
    assert ("pve-node-pve1", "pve-pve1-102", "proxmox", None, None, None) in links
    assert not any(src == "pve-node-pve1" and tgt == "pve-pve1-101" for src, tgt, *_ in links)


@pytest.mark.asyncio
async def test_bridge_never_adopts_a_scanned_row_with_the_host_address(db_session) -> None:
    scanned = InventoryDevice(ip="192.168.1.10", hostname="pve1.lan", status="pending", discovery_source="arp")
    db_session.add(scanned)
    await db_session.commit()
    nodes, edges = _inventory(include_network=True)
    await _persist_pending_import(db_session, nodes, edges)
    await db_session.refresh(scanned)
    assert not (scanned.ieee_address or "").startswith("pve-bridge-")


@pytest.mark.asyncio
async def test_reimport_without_the_option_drops_bridge_links(db_session) -> None:
    await _persist_pending_import(db_session, *_inventory(include_network=True))
    await _persist_pending_import(db_session, *_inventory(include_network=False))

    links = await _links(db_session)
    assert {src_tgt[2] for src_tgt in links} == {"proxmox"}
    assert {(s, t) for s, t, *_ in links} == {
        ("pve-node-pve1", "pve-pve1-101"), ("pve-node-pve1", "pve-pve1-102"),
    }
    # The bridge rows stay, like every row an import stops reporting.
    assert (await db_session.execute(
        select(InventoryDevice).where(InventoryDevice.ieee_address == "pve-bridge-pve1-vmbr1")
    )).scalar_one_or_none() is not None


def test_bridges_alone_still_raise_the_no_guests_advisory() -> None:
    nodes, _ = svc._parse_inventory(
        [{"node": "pve1", "status": "online"}], {"pve1": []},
        network_by_host={"pve1": {"network": NETWORK, "storage": None}},
    )
    assert any(n["type"] == "switch" for n in nodes)
    assert _guest_visibility_advisory(nodes) is not None


@pytest.mark.asyncio
async def test_bridge_link_becomes_a_vlan_edge_with_its_tag(db_session) -> None:
    design = Design(id=str(uuid.uuid4()), name="d")
    db_session.add(design)
    bridge = InventoryDevice(id=str(uuid.uuid4()), ieee_address="pve-bridge-pve1-vmbr1", status="approved")
    guest = InventoryDevice(id=str(uuid.uuid4()), ieee_address="pve-pve1-101", status="approved")
    db_session.add_all([bridge, guest])
    await db_session.flush()
    b = Node(id=str(uuid.uuid4()), type="switch", label="vmbr1", device_id=bridge.id, pos_x=0, pos_y=0, design_id=design.id)
    g = Node(id=str(uuid.uuid4()), type="vm", label="web", device_id=guest.id, pos_x=0, pos_y=0, design_id=design.id)
    db_session.add_all([b, g])
    db_session.add(InventoryDeviceLink(
        source_ieee="pve-bridge-pve1-vmbr1", target_ieee="pve-pve1-101",
        discovery_source="proxmox_bridge", edge_type="vlan", label="net0 · VLAN 150", vlan_id=150,
    ))
    await db_session.commit()

    [created] = await resolve_pending_links_for_ieee(db_session, "pve-pve1-101", design.id)
    assert created["vlan_id"] == 150
    assert created["label"] == "net0 · VLAN 150"
    edge = (await db_session.execute(select(Edge))).scalars().one()
    assert (edge.source, edge.target) == (b.id, g.id)
    assert (edge.type, edge.vlan_id, edge.label) == ("vlan", 150, "net0 · VLAN 150")
    assert (edge.source_handle, edge.target_handle) == ("bottom", "top")


@pytest.mark.asyncio
async def test_untagged_bridge_link_is_a_virtual_edge(db_session) -> None:
    design = Design(id=str(uuid.uuid4()), name="d")
    db_session.add(design)
    host = InventoryDevice(id=str(uuid.uuid4()), ieee_address="pve-node-pve1", status="approved")
    bridge = InventoryDevice(id=str(uuid.uuid4()), ieee_address="pve-bridge-pve1-vmbr0", status="approved")
    db_session.add_all([host, bridge])
    await db_session.flush()
    db_session.add_all([
        Node(id=str(uuid.uuid4()), type="proxmox", label="pve1", device_id=host.id, pos_x=0, pos_y=0, design_id=design.id),
        Node(id=str(uuid.uuid4()), type="switch", label="vmbr0", device_id=bridge.id, pos_x=0, pos_y=0, design_id=design.id),
        InventoryDeviceLink(source_ieee="pve-node-pve1", target_ieee="pve-bridge-pve1-vmbr0", discovery_source="proxmox_bridge"),
    ])
    await db_session.commit()

    [created] = await resolve_pending_links_for_ieee(db_session, "pve-bridge-pve1-vmbr0", design.id)
    assert created["type"] == "virtual"
    assert created["vlan_id"] is None


# --- routes and settings ---------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("include_network", [True, False])
async def test_pending_import_passes_the_option(client: AsyncClient, headers: dict, include_network: bool) -> None:
    with patch("app.services.import_runs.run_import_job", new_callable=AsyncMock), \
            patch("app.api.routes.proxmox._import_job") as make_job:
        res = await client.post(
            "/api/v1/proxmox/import-pending",
            json={"host": "pve", "port": 8006, "token_id": "u@pam!t", "token_secret": "s",
                  "include_network": include_network},
            headers=headers,
        )
    assert res.status_code == 200, res.text
    assert make_job.call_args.kwargs["include_network"] is include_network


@pytest.mark.asyncio
async def test_pending_import_defaults_the_option_off(client: AsyncClient, headers: dict) -> None:
    with patch("app.services.import_runs.run_import_job", new_callable=AsyncMock), \
            patch("app.api.routes.proxmox._import_job") as make_job:
        await client.post(
            "/api/v1/proxmox/import-pending",
            json={"host": "pve", "port": 8006, "token_id": "u@pam!t", "token_secret": "s"},
            headers=headers,
        )
    assert make_job.call_args.kwargs["include_network"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [True, False])
async def test_sync_now_follows_the_setting(client: AsyncClient, headers: dict, enabled: bool) -> None:
    settings.proxmox_host = "pve"
    settings.proxmox_token_id = "u@pam!t"
    settings.proxmox_token_secret = "s"
    settings.proxmox_endpoints = []
    settings.proxmox_sync_include_network = enabled
    with patch("app.services.import_runs.run_import_job", new_callable=AsyncMock), \
            patch("app.api.routes.proxmox._import_job") as make_job:
        res = await client.post("/api/v1/proxmox/sync-now", headers=headers)
    assert res.status_code == 200, res.text
    assert make_job.call_args.kwargs["include_network"] is enabled


@pytest.mark.asyncio
async def test_import_job_hands_the_option_to_the_fetch(db_session) -> None:
    from app.api.routes.proxmox import _import_job

    with patch("app.api.routes.proxmox.fetch_proxmox_inventory", new=AsyncMock(return_value=([], []))) as fetch:
        await _import_job("pve", 8006, "u@pam!t", "s", True, include_network=True)(db_session)
    assert fetch.call_args.kwargs["include_network"] is True


@pytest.mark.asyncio
async def test_config_round_trips_the_option(client: AsyncClient, headers: dict) -> None:
    settings.proxmox_sync_include_network = False
    with patch.object(type(settings), "save_overrides", lambda self: None), \
            patch("app.services.import_runs.set_sync_enabled"), \
            patch("app.services.import_runs.reschedule_sync"):
        res = await client.post(
            "/api/v1/proxmox/config",
            json={"sync_enabled": False, "sync_interval": 900, "include_network": True},
            headers=headers,
        )
    assert res.status_code == 200, res.text
    assert res.json()["include_network"] is True
    assert settings.proxmox_sync_include_network is True
    assert (await client.get("/api/v1/proxmox/config", headers=headers)).json()["include_network"] is True


def test_option_survives_a_restart(tmp_path) -> None:
    s = Settings(secret_key="x", sqlite_path=str(tmp_path / "homelab.db"))
    s.proxmox_sync_include_network = True
    s.save_overrides()
    fresh = Settings(secret_key="x", sqlite_path=str(tmp_path / "homelab.db"))
    assert fresh.proxmox_sync_include_network is False
    fresh.load_overrides()
    assert fresh.proxmox_sync_include_network is True
