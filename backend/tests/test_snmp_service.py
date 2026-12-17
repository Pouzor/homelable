"""SNMP / LLDP parsing and link building, on recorded walks (``fixtures/snmp``).

Topology of the fixtures::

    openwrt (router) ── port 1 ┐
    ap-living        ── port 2 ┤ core-sw (HP 1810)
                       port 3 ┘   │ 10G
                                  sfp1 desk-sw (MikroTik CRS)
                                  ether2 ── enp3s0 pve (lldpd)
"""

from __future__ import annotations

import pytest

from app.services import snmp_service
from app.services.snmp_service import (
    CAP_BRIDGE,
    CAP_ROUTER,
    CAP_WLAN_AP,
    LOC_PORT_ENTRY,
    REM_ENTRY,
    REM_MAN_ADDR_ENTRY,
    SnmpAuth,
    SnmpError,
    build_inventory,
    fetch_snmp_inventory,
    format_speed,
    has_cap,
    node_type,
    orient,
    parse_target,
    port_label,
)
from tests.snmp_walks import load_walk, parse_walk

CORE = "02:00:00:00:0a:01"
DESK = "02:00:00:00:0b:01"
ROUTER = "02:00:00:00:01:01"
AP = "02:00:00:00:0c:01"
PVE = "02:00:00:00:0d:01"


def _view(name: str, host: str):
    return parse_target(host, load_walk(name))


def _inventory(*names: str, routers: tuple[str, ...] = ()):
    hosts = {"core_switch": "192.168.1.2", "desk_switch": "192.168.1.3", "lldpd_host": "192.168.1.10"}
    return build_inventory([_view(n, hosts[n]) for n in names], routers)


def _links(inventory) -> dict[tuple[str, str], dict]:
    return {(link["source"], link["target"]): link for link in inventory.links}


# ── fixture loader ─────────────────────────────────────────────────────────────


def test_loader_reads_every_snmpwalk_value_type() -> None:
    walk = parse_walk(
        """
        # comment
        .1.2.1 = STRING: "a \\"quoted\\" name"
        .1.2.2 = Hex-STRING: 02 00 0A
        .1.2.3 = INTEGER: macAddress(4)
        .1.2.4 = INTEGER: 7
        .1.2.5 = Gauge32: 1000
        .1.2.6 = BITS: 28 00 bridge(2) router(4)
        .1.2.7 = OID: .1.3.6.1
        .1.2.8 = IpAddress: 10.0.0.1
        .1.2.9 = Timeticks: (42) 0:00:00.42
        .1.2.10 = ""
        .1.2.11 = Hex-STRING: 41 42
        43
        """.replace("        ", "")
    )
    assert walk == {
        "1.2.1": b'a "quoted" name',
        "1.2.2": b"\x02\x00\x0a",
        "1.2.3": 4,
        "1.2.4": 7,
        "1.2.5": 1000,
        "1.2.6": b"\x28\x00",
        "1.2.7": "1.3.6.1",
        "1.2.8": b"\x0a\x00\x00\x01",
        "1.2.9": 42,
        "1.2.10": b"",
        "1.2.11": b"ABC",
    }


# ── parse_target ─────────────────────────────────────────────────────────────


def test_core_switch_identity_and_neighbours() -> None:
    view = _view("core_switch", "192.168.1.2")
    assert (view.sys_name, view.mac) == ("core-sw", CORE)
    assert has_cap(view.caps, CAP_BRIDGE) and not has_cap(view.caps, CAP_ROUTER)

    by_name = {n.sys_name: n for n in view.neighbours}
    assert set(by_name) == {"openwrt", "ap-living", "desk-sw"}
    # Numeric HP port names read "port N"; ifHighSpeed comes through the ifIndex.
    assert [(n.local_port, n.speed) for n in view.neighbours] == [
        ("port 1", "1 Gbps"), ("port 2", "1 Gbps"), ("port 3", "10 Gbps"),
    ]
    desk = by_name["desk-sw"]
    # An interfaceName port id beats a free-text description.
    assert (desk.mac, desk.port, desk.mgmt_ip) == (DESK, "sfp1", "192.168.1.3")
    assert has_cap(by_name["ap-living"].caps, CAP_WLAN_AP)
    assert by_name["openwrt"].mgmt_ip == "192.168.1.1"


def test_local_port_number_is_not_assumed_to_be_the_ifindex() -> None:
    # MikroTik: lldpLocPortNum 1 is sfp1, ifIndex 3 (ifIndex 1 is ether1).
    view = _view("desk_switch", "192.168.1.3")
    core, pve = view.neighbours
    assert (core.local_port, core.speed) == ("sfp1", "10 Gbps")
    assert (pve.local_port, pve.speed) == ("ether2", "1 Gbps")


def test_remote_port_ids_by_subtype() -> None:
    core, pve = _view("desk_switch", "192.168.1.3").neighbours
    # local(7) "3" is the port's own name; mac(3) loses to the description.
    assert core.port == "port 3"
    assert pve.port == "enp3s0"
    assert (pve.mac, pve.mgmt_ip, pve.sys_name) == (PVE, "192.168.1.10", "pve")


def test_lldpd_host_matches_its_port_by_description() -> None:
    # The local port id is the MAC; lldpLocPortDesc "enp3s0" names ifIndex 2.
    view = _view("lldpd_host", "192.168.1.10")
    (desk,) = view.neighbours
    assert (desk.local_port, desk.speed, desk.port) == ("enp3s0", "1 Gbps", "ether2")
    # A description sent as raw bytes, wrapped over two lines by snmpwalk.
    assert desk.sys_desc == "RouterOS CRS309-1G-8S+"
    # No management address advertised: the MAC is the identity.
    assert (desk.mac, desk.mgmt_ip) == (DESK, None)


def test_agent_without_lldp_has_no_neighbours() -> None:
    view = parse_target("10.0.0.9", {"1.3.6.1.2.1.1.5.0": b"printer"})
    assert (view.sys_name, view.mac, view.neighbours) == ("printer", None, [])


def _remote(index: str, **columns: bytes | int) -> dict[str, bytes | int]:
    cols = {"chassis_subtype": 4, "chassis": 5, "port_subtype": 6, "port": 7, "name": 9}
    return {f"{REM_ENTRY}.{cols[k]}.{index}": v for k, v in columns.items()}


def test_chassis_id_that_is_a_network_address_gives_the_ip() -> None:
    walk = _remote("0.4.1", chassis_subtype=5, chassis=b"\x01\x0a\x00\x00\x05", port_subtype=5, port=b"gi0")
    (n,) = parse_target("sw", walk).neighbours
    assert (n.mac, n.mgmt_ip, n.local_port) == (None, "10.0.0.5", "port 4")


def test_chassis_id_that_is_a_local_string_is_kept_as_text() -> None:
    walk = _remote("0.2.1", chassis_subtype=7, chassis=b"SEP001122334455", port_subtype=5, port=b"Port 1")
    walk[f"{REM_MAN_ADDR_ENTRY}.3.0.2.1.1.4.10.0.0.7"] = 2
    (n,) = parse_target("sw", walk).neighbours
    assert (n.mac, n.chassis, n.mgmt_ip) == (None, "SEP001122334455", "10.0.0.7")


def test_mac_chassis_printed_as_text_is_still_a_mac() -> None:
    walk = _remote("0.2.1", chassis_subtype=4, chassis=b"AA-BB-CC-00-11-22")
    (n,) = parse_target("sw", walk).neighbours
    assert n.mac == "aa:bb:cc:00:11:22"


def test_binary_port_id_falls_back_to_hex() -> None:
    walk = _remote("0.2.1", chassis_subtype=4, chassis=b"\x02\x00\x00\x00\x00\x09", port_subtype=2, port=b"\x00\x01\xff")
    (n,) = parse_target("sw", walk).neighbours
    assert n.port == "00:01:ff"


def test_management_address_without_length_prefix() -> None:
    walk = _remote("0.2.1", chassis_subtype=4, chassis=b"\x02\x00\x00\x00\x00\x09")
    walk[f"{REM_MAN_ADDR_ENTRY}.3.0.2.1.1.10.0.0.8"] = 2
    (n,) = parse_target("sw", walk).neighbours
    assert n.mgmt_ip == "10.0.0.8"


def test_local_port_from_the_local_table_when_no_interface_matches() -> None:
    walk = _remote("0.6.1", chassis_subtype=4, chassis=b"\x02\x00\x00\x00\x00\x09")
    walk[f"{LOC_PORT_ENTRY}.2.6"] = 7
    walk[f"{LOC_PORT_ENTRY}.3.6"] = b"6"
    walk[f"{LOC_PORT_ENTRY}.4.6"] = b"Uplink"
    (n,) = parse_target("sw", walk).neighbours
    assert (n.local_port, n.speed) == ("Uplink", None)


# ── helpers ──────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("mbps", "label"), [(None, None), (0, None), (100, "100 Mbps"), (1000, "1 Gbps"), (2500, "2.5 Gbps")]
)
def test_format_speed(mbps: int | None, label: str | None) -> None:
    assert format_speed(mbps) == label


@pytest.mark.parametrize(("name", "label"), [("3", "port 3"), ("Gi1/0/3", "Gi1/0/3"), (None, None)])
def test_port_label(name: str | None, label: str | None) -> None:
    assert port_label(name) == label


BRIDGE, ROUTER_CAP, WLAN = 1 << CAP_BRIDGE, 1 << CAP_ROUTER, 1 << CAP_WLAN_AP


@pytest.mark.parametrize(
    ("caps", "desc", "target", "expected"),
    [
        (BRIDGE | WLAN, "UAP-AC-Lite", False, "ap"),
        (BRIDGE | ROUTER_CAP, "Debian GNU/Linux 12 Linux 6.8.12-4-pve", False, "server"),
        (BRIDGE | ROUTER_CAP, "OpenWrt 23.05 / Linux 5.15", False, "router"),
        (BRIDGE | ROUTER_CAP, "MikroTik RouterOS CRS309", True, "switch"),
        (BRIDGE | ROUTER_CAP, "MikroTik RouterOS hEX", False, "router"),
        (BRIDGE, "HP 1810-24G", False, "switch"),
        (0, None, False, "server"),
        (0, None, True, "switch"),
    ],
)
def test_node_type(caps: int, desc: str | None, target: bool, expected: str) -> None:
    assert node_type(caps, desc, target=target) == expected


# ── build_inventory ──────────────────────────────────────────────────────────


def test_two_switches_give_one_link_per_cable() -> None:
    inv = _inventory("core_switch", "desk_switch")
    devices = {d["ieee_address"]: d for d in inv.devices}
    assert set(devices) == {f"snmp-{m}" for m in (CORE, DESK, ROUTER, AP, PVE)}
    assert inv.target_ieees == [f"snmp-{CORE}", f"snmp-{DESK}"]

    links = _links(inv)
    # core-sw has the most links: it roots the tree. The core↔desk cable is
    # reported by both, and drawn once, named from the parent's side.
    assert set(links) == {
        (f"snmp-{CORE}", f"snmp-{ROUTER}"),
        (f"snmp-{CORE}", f"snmp-{AP}"),
        (f"snmp-{CORE}", f"snmp-{DESK}"),
        (f"snmp-{DESK}", f"snmp-{PVE}"),
    }
    uplink = links[(f"snmp-{CORE}", f"snmp-{DESK}")]
    assert (uplink["label"], uplink["speed"], uplink["edge_type"]) == ("port 3 → sfp1", "10 Gbps", "ethernet")
    assert links[(f"snmp-{DESK}", f"snmp-{PVE}")]["label"] == "ether2 → enp3s0"


def test_devices_carry_identity_type_and_where_they_are_plugged() -> None:
    devices = {d["ieee_address"]: d for d in _inventory("core_switch", "desk_switch").devices}
    core, desk, pve = devices[f"snmp-{CORE}"], devices[f"snmp-{DESK}"], devices[f"snmp-{PVE}"]
    assert (core["label"], core["ip"], core["mac"], core["type"]) == ("core-sw", "192.168.1.2", CORE, "switch")
    # A target that bridges is a switch, whatever else it advertises.
    assert desk["type"] == "switch"
    assert (devices[f"snmp-{ROUTER}"]["type"], devices[f"snmp-{AP}"]["type"]) == ("router", "ap")
    assert (pve["label"], pve["ip"], pve["type"]) == ("pve", "192.168.1.10", "server")
    props = {p["key"]: p for p in pve["properties"]}
    assert props["Switch port"]["value"] == "desk-sw ether2"
    assert props["Switch port"]["visible"] is False
    assert "Switch port" not in {p["key"] for p in desk["properties"]}


def test_target_order_does_not_change_the_tree() -> None:
    forward = _links(_inventory("core_switch", "desk_switch"))
    backward = _links(_inventory("desk_switch", "core_switch"))
    assert set(forward) == set(backward)


def test_a_router_known_to_another_source_roots_the_tree() -> None:
    links = _links(_inventory("core_switch", "desk_switch", routers=(ROUTER.upper(),)))
    assert (f"snmp-{ROUTER}", f"snmp-{CORE}") in links
    assert (f"snmp-{CORE}", f"snmp-{DESK}") in links


def test_three_targets_resolve_each_other() -> None:
    inv = _inventory("core_switch", "desk_switch", "lldpd_host")
    links = _links(inv)
    assert len(inv.devices) == 5
    # pve reports desk-sw too: still one link, still desk → pve, named by desk.
    assert links[(f"snmp-{DESK}", f"snmp-{PVE}")]["label"] == "ether2 → enp3s0"
    assert len(links) == 4


def test_a_target_without_a_mac_chassis_is_matched_by_address() -> None:
    # sw-a advertises no MAC chassis id; sw-b sees it as a local string plus its address.
    sw_a = parse_target("10.0.0.2", {"1.3.6.1.2.1.1.5.0": b"sw-a"})
    sw_b = parse_target("10.0.0.3", {
        "1.3.6.1.2.1.1.5.0": b"sw-b",
        **_remote("0.1.1", chassis_subtype=7, chassis=b"sw-a"),
        f"{REM_MAN_ADDR_ENTRY}.3.0.1.1.1.4.10.0.0.2": 2,
    })
    inv = build_inventory([sw_a, sw_b])
    assert inv.target_ieees == ["snmp-ip-10.0.0.2", "snmp-ip-10.0.0.3"]
    assert {d["ieee_address"] for d in inv.devices} == set(inv.target_ieees)
    (link,) = inv.links
    assert {link["source"], link["target"]} == set(inv.target_ieees)


def test_a_switch_seeing_itself_draws_no_loop() -> None:
    view = _view("desk_switch", "192.168.1.3")
    view.neighbours[0].mac = DESK
    inv = build_inventory([view])
    assert all(link["source"] != link["target"] for link in inv.links)


def test_two_cables_between_the_same_pair_are_one_labelled_link() -> None:
    view = _view("desk_switch", "192.168.1.3")
    view.neighbours[1].mac = CORE
    (link,) = build_inventory([view]).links
    assert link["label"] == "sfp1 → port 3, ether2 → enp3s0"


# ── orient ───────────────────────────────────────────────────────────────────


def test_orient_tie_goes_to_routing_then_to_list_order() -> None:
    pairs = [("a", "b")]
    assert orient(["a", "b"], pairs, router_keys=set(), target_caps={}) == {("a", "b"): "a"}
    assert orient(["b", "a"], pairs, router_keys=set(), target_caps={}) == {("a", "b"): "b"}
    caps = {"b": 1 << CAP_ROUTER}
    assert orient(["a", "b"], pairs, router_keys=set(), target_caps=caps) == {("a", "b"): "b"}


def test_orient_walks_each_component_on_its_own() -> None:
    pairs = [("a", "x"), ("b", "y")]
    parents = orient(["a", "b"], pairs, router_keys=set(), target_caps={})
    assert parents == {("a", "x"): "a", ("b", "y"): "b"}


def test_orient_a_ring_still_points_every_link() -> None:
    pairs = [("a", "b"), ("b", "c"), ("a", "c")]
    parents = orient(["a", "b", "c"], pairs, router_keys=set(), target_caps={})
    assert parents == {("a", "b"): "a", ("a", "c"): "a", ("b", "c"): "b"}


# ── fetch ────────────────────────────────────────────────────────────────────

AUTH = SnmpAuth(community="public")
WALKS = {"192.168.1.2": "core_switch", "192.168.1.3": "desk_switch"}


async def _fake_walk(host: str, port: int, auth: SnmpAuth, *, timeout: float, retries: int):
    if host not in WALKS:
        raise SnmpError("No SNMP response received before timeout")
    return load_walk(WALKS[host])


async def test_fetch_keeps_going_when_one_target_is_down(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(snmp_service, "walk_target", _fake_walk)
    fetched = await fetch_snmp_inventory(["192.168.1.2", "10.9.9.9"], 161, AUTH, timeout=1, retries=0)
    ok, down = fetched.targets
    assert (ok.ok, ok.name, ok.neighbours) == (True, "core-sw", 3)
    assert (down.ok, down.error) == (False, "No SNMP response received before timeout")
    assert fetched.inventory.target_ieees == [f"snmp-{CORE}"]


async def test_fetch_fails_when_no_target_answers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(snmp_service, "walk_target", _fake_walk)
    with pytest.raises(SnmpError, match=r"No SNMP target answered: 10\.9\.9\.9: No SNMP response"):
        await fetch_snmp_inventory(["10.9.9.9"], 161, AUTH, timeout=1, retries=0)


async def test_fetch_hides_unexpected_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    async def boom(*_args, **_kwargs):
        raise RuntimeError("internal detail")

    monkeypatch.setattr(snmp_service, "walk_target", boom)
    with pytest.raises(SnmpError) as exc:
        await fetch_snmp_inventory(["10.0.0.1"], 161, AUTH, timeout=1, retries=0)
    assert "internal detail" not in str(exc.value)
    assert "Unexpected SNMP error" in str(exc.value)


def test_auth_repr_never_shows_secrets() -> None:
    auth = SnmpAuth(version="3", community="c0mm", user="u", auth_key="authsecret", priv_key="privsecret")
    assert not {"c0mm", "authsecret", "privsecret"} & set(repr(auth).replace("'", " ").replace(",", " ").split())
    assert "authsecret" not in repr(auth)


@pytest.mark.parametrize(
    ("auth", "complete"),
    [(SnmpAuth(community="x"), True), (SnmpAuth(), False), (SnmpAuth(version="3", user="u"), True),
     (SnmpAuth(version="3", community="x"), False)],
)
def test_auth_completeness(auth: SnmpAuth, complete: bool) -> None:
    assert auth.complete is complete


def test_auth_data_maps_v2c_and_v3_levels() -> None:
    from pysnmp.hlapi.v3arch import asyncio as hlapi

    v2 = snmp_service._auth_data(SnmpAuth(community="public"))
    assert isinstance(v2, hlapi.CommunityData) and v2.message_processing_model == 1
    no_auth = snmp_service._auth_data(SnmpAuth(version="3", user="u"))
    assert no_auth.security_level == "noAuthNoPriv"
    auth_no_priv = snmp_service._auth_data(SnmpAuth(version="3", user="u", auth_proto="SHA", auth_key="k" * 8))
    assert auth_no_priv.authentication_protocol == hlapi.usmHMACSHAAuthProtocol
    assert auth_no_priv.security_level == "authNoPriv"
    full = snmp_service._auth_data(
        SnmpAuth(version="3", user="u", auth_key="k" * 8, priv_proto="AES256", priv_key="p" * 8)
    )
    assert full.authentication_protocol == hlapi.usmHMAC192SHA256AuthProtocol
    assert full.privacy_protocol == hlapi.usmAesCfb256Protocol
    assert full.security_level == "authPriv"


# ── Tier 2: hosts placed from the MAC tables ────────────────────────────────
#
# core-sw port 4: printer (alone); port 5: an unmanaged hub with 3 hosts.
# desk-sw ether3: a Pi; ether4: a NAS (learned in two VLANs). Wi-Fi clients
# (behind the AP) and VMs (behind pve) only show on LLDP uplinks.

PRINTER = "02:00:00:00:e0:01"
PI = "02:00:00:00:f0:01"
NAS = "02:00:00:00:f0:02"
HUB = ("02:00:00:00:e1:01", "02:00:00:00:e1:02", "02:00:00:00:e1:03")


def test_bridge_mib_forwarding_table_keeps_learned_macs_only() -> None:
    fdb = _view("core_switch", "192.168.1.2").fdb
    assert fdb[PRINTER] == 4
    assert {fdb[m] for m in HUB} == {5}
    assert CORE not in fdb  # self(4) on port 0


def test_q_bridge_ports_go_through_the_bridge_port_map() -> None:
    view = _view("desk_switch", "192.168.1.3")
    # Bridge ports 3 and 4 are ifIndex 5 (ether3) and 6 (ether4).
    assert (view.fdb[PI], view.fdb[NAS]) == (5, 6)
    assert DESK not in view.fdb
    assert (view.port_names[5], view.port_speeds[6]) == ("ether3", "2.5 Gbps")


def test_arp_tables_both_flavours() -> None:
    assert _view("core_switch", "192.168.1.2").arp == {ROUTER: "192.168.1.1", PRINTER: "192.168.1.50"}
    # Incomplete (all-zero) and IPv6 entries are skipped.
    assert _view("desk_switch", "192.168.1.3").arp == {NAS: "192.168.1.40", PI: "192.168.1.60"}


def test_hosts_are_placed_on_their_access_port() -> None:
    inv = _inventory("core_switch", "desk_switch")
    by_mac = {e["mac"]: e for e in inv.endpoints}
    assert set(by_mac) == {PRINTER, PI, NAS}
    assert by_mac[PI]["ip"] == "192.168.1.60"
    assert {p["key"]: p["value"] for p in by_mac[PI]["properties"]} == {"Switch port": "desk-sw ether3"}
    links = {(link["source"], link["target"]): link for link in inv.endpoint_links}
    assert {(k, link["label"], link["speed"]) for k, link in links.items()} == {
        ((f"snmp-{CORE}", f"snmp-{PRINTER}"), "port 4", "100 Mbps"),
        ((f"snmp-{DESK}", f"snmp-{PI}"), "ether3", "1 Gbps"),
        ((f"snmp-{DESK}", f"snmp-{NAS}"), "ether4", "2.5 Gbps"),
    }
    assert inv.endpoint_counts == {f"snmp-{CORE}": 1, f"snmp-{DESK}": 2}
    # The LLDP results are untouched.
    assert len(inv.links) == 4 and len(inv.devices) == 5


def test_nothing_behind_an_uplink_is_placed() -> None:
    placed = {e["mac"] for e in _inventory("core_switch", "desk_switch").endpoints}
    wifi_clients = {"02:00:00:00:c1:01", "02:00:00:00:c1:02"}
    vms = {"02:00:00:00:d1:01", "02:00:00:00:d1:02"}
    assert not placed & (wifi_clients | vms)


def test_a_port_with_several_macs_is_reported_not_linked() -> None:
    inv = _inventory("core_switch", "desk_switch")
    assert inv.shared_ports == [{"switch": "core-sw", "port": "port 5", "macs": 3}]
    assert not {e["mac"] for e in inv.endpoints} & set(HUB)


def test_raising_the_limit_places_the_hosts_behind_a_hub() -> None:
    views = [_view("core_switch", "192.168.1.2")]
    inv = build_inventory(views, max_macs=3)
    assert set(HUB) <= {e["mac"] for e in inv.endpoints}
    assert inv.shared_ports == []


def test_endpoint_placement_can_be_turned_off() -> None:
    inv = build_inventory([_view("core_switch", "192.168.1.2")], endpoint_links=False)
    assert (inv.endpoints, inv.endpoint_links, inv.shared_ports) == ([], [], [])


def _bare_view(host: str, fdb: dict[str, int], name: str) -> snmp_service.TargetView:
    view = parse_target(host, {"1.3.6.1.2.1.1.5.0": name.encode()})
    view.mac = f"02:00:00:00:99:0{len(host) % 10}"
    view.fdb = fdb
    view.port_names = {idx: f"p{idx}" for idx in set(fdb.values())}
    return view


def test_a_mac_seen_on_two_switches_goes_to_the_narrower_port() -> None:
    host_mac = "02:00:00:00:aa:01"
    # sw-a sees it among three MACs on p1 (no LLDP there), sw-b alone on p7.
    sw_a = _bare_view("10.0.0.2", {host_mac: 1, "02:00:00:00:aa:02": 1, "02:00:00:00:aa:03": 1}, "sw-a")
    sw_b = _bare_view("10.0.0.33", {host_mac: 7}, "sw-b")
    inv = build_inventory([sw_a, sw_b])
    (link,) = (link for link in inv.endpoint_links if link["target"] == f"snmp-{host_mac}")
    assert (link["source"], link["label"]) == (f"snmp-{sw_b.mac}", "p7")


def test_a_tie_goes_to_the_first_target() -> None:
    host_mac = "02:00:00:00:aa:01"
    sw_a = _bare_view("10.0.0.2", {host_mac: 1}, "sw-a")
    sw_b = _bare_view("10.0.0.33", {host_mac: 7}, "sw-b")
    (link,) = build_inventory([sw_b, sw_a]).endpoint_links
    assert link["source"] == f"snmp-{sw_b.mac}"


def test_a_device_lldp_already_placed_is_not_placed_again() -> None:
    view = _view("desk_switch", "192.168.1.3")
    view.fdb[PVE] = 5  # pve's chassis MAC also learned on an access port
    placed = {e["mac"] for e in build_inventory([view]).endpoints}
    assert PVE not in placed


def test_an_uplink_known_only_by_name_is_still_skipped() -> None:
    # A neighbour on port 9 with no local port table and no ifName: its port
    # resolves to no ifIndex, but the forwarding table's port 9 has the same name.
    walk = {
        "1.3.6.1.2.1.1.5.0": b"sw",
        **_remote("0.9.1", chassis_subtype=4, chassis=b"\x02\x00\x00\x00\x00\x09"),
        "1.3.6.1.2.1.17.4.3.1.2.2.0.0.0.170.1": 9,
        "1.3.6.1.2.1.17.4.3.1.3.2.0.0.0.170.1": 3,
    }
    view = parse_target("sw", walk)
    assert view.neighbours[0].if_index is None
    assert view.fdb == {}


def test_forwarding_table_without_a_bridge_port_map_uses_the_port_number() -> None:
    walk = {"1.3.6.1.2.1.17.4.3.1.2.2.0.0.0.170.1": 3, "1.3.6.1.2.1.31.1.1.1.1.3": b"ge3"}
    view = parse_target("sw", walk)
    assert view.fdb == {"02:00:00:00:aa:01": 3}
    assert view.port_names == {3: "ge3"}


def test_forwarding_entry_without_status_is_kept_and_bad_status_dropped() -> None:
    walk = {
        "1.3.6.1.2.1.17.4.3.1.2.2.0.0.0.170.1": 3,
        "1.3.6.1.2.1.17.4.3.1.2.2.0.0.0.170.2": 3,
        "1.3.6.1.2.1.17.4.3.1.3.2.0.0.0.170.2": 2,  # invalid
    }
    assert parse_target("sw", walk).fdb == {"02:00:00:00:aa:01": 3}


async def test_fetch_counts_hosts_per_target(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(snmp_service, "walk_target", _fake_walk)
    fetched = await fetch_snmp_inventory(["192.168.1.2", "192.168.1.3"], 161, AUTH, timeout=1, retries=0)
    assert [(t.host, t.endpoints) for t in fetched.targets] == [("192.168.1.2", 1), ("192.168.1.3", 2)]
    off = await fetch_snmp_inventory(
        ["192.168.1.2"], 161, AUTH, timeout=1, retries=0, endpoint_links=False
    )
    assert off.targets[0].endpoints == 0
