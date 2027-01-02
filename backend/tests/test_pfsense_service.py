"""Tests for the pfSense REST API v2 client.

The fake firewall answers with the shapes named in the REST API package source
(``Models/*.inc``). Its MACs and addresses are made up. These tests do not prove
the shapes match a running pfSense.
"""
from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest

from app.services.mac_utils import normalize_mac
from app.services.pfsense_service import (
    PATH_ARP,
    PATH_INTERFACES,
    PATH_LEASES,
    PATH_VERSION,
    SOURCE_CLIENT,
    SOURCE_INFRA,
    PfsenseApiError,
    PfsenseAuthError,
    PfsenseSnapshot,
    _prefix,
    build_inventory,
    client_devices,
    fetch_pfsense_inventory,
    firewall_device,
    normalize_pfsense_url,
    own_macs,
    pfsense_target,
    read_snapshot,
)
from app.services.pfsense_service import (
    test_pfsense_connection as check_connection,  # not collected as a test
)

_URL = "https://10.0.0.1"
_FW_MAC = "02:00:5e:00:01:01"
_WAN_MAC = "02:00:5e:00:01:02"
_NAS = "02:00:5e:00:00:0a"
_PHONE = "02:00:5e:00:00:0b"
_HOST_ONLY_ARP = "02:00:5e:00:00:0c"


def _ok(data: Any) -> tuple[int, Any]:
    return 200, {"code": 200, "status": "ok", "data": data}


def _lab() -> dict[str, tuple[int, Any]]:
    return {
        PATH_VERSION: _ok({"version": "2.7.2-RELEASE", "base": "2.7.2", "patch": "0", "buildtime": "x"}),
        PATH_INTERFACES: _ok([
            {"name": "wan", "descr": "WAN", "hwif": "igb0", "macaddr": _WAN_MAC,
             "ipaddr": "dhcp", "subnet": "", "status": "up"},
            {"name": "lan", "descr": "LAN", "hwif": "igb1", "macaddr": _FW_MAC,
             "ipaddr": "10.0.0.1", "subnet": "24", "status": "up"},
            {"name": "lo0", "descr": "", "hwif": "lo0", "macaddr": "", "ipaddr": "127.0.0.1", "status": "up"},
        ]),
        PATH_ARP: _ok([
            {"ip_address": "10.0.0.1", "mac_address": _FW_MAC, "hostname": "", "interface": "igb1",
             "permanent": True},
            {"ip_address": "10.0.0.10", "mac_address": _NAS, "hostname": "nas", "interface": "igb1",
             "permanent": False},
            {"ip_address": "10.0.0.50", "mac_address": _HOST_ONLY_ARP, "hostname": "", "interface": "igb1",
             "permanent": False},
        ]),
        PATH_LEASES: _ok([
            {"ip": "10.0.0.10", "mac": _NAS.upper(), "hostname": "nas", "if": "lan",
             "ends": "2026/12/21 10:00:00", "active_status": "static", "online_status": "online"},
            {"ip": "10.0.0.11", "mac": _PHONE, "hostname": "*", "if": "lan",
             "ends": "2026/12/20 12:00:00", "active_status": "active", "online_status": "offline"},
            {"ip": "10.0.0.12", "mac": _FW_MAC, "hostname": "self", "if": "lan"},  # firewall's own MAC
            {"ip": "10.0.0.13", "mac": "", "hostname": "nomac"},
            {"ip": "10.0.0.14", "mac": "02:00:5e:00:00:0d", "hostname": "gone", "active_status": "expired"},
        ]),
    }


def _fake(answers: dict[str, tuple[int, Any]], seen: list[httpx.Request] | None = None) -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        status, body = answers.get(request.url.path, (404, {}))
        return httpx.Response(status, json=body)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler), headers={"X-API-Key": "k"})


async def _snap(answers: dict[str, tuple[int, Any]] | None = None) -> PfsenseSnapshot:
    async with _fake(_lab() if answers is None else answers) as client:
        return await read_snapshot(client, _URL)


# --- url ---------------------------------------------------------------------

@pytest.mark.parametrize("raw, expected", [
    ("10.0.0.1", "https://10.0.0.1"),
    ("HTTP://FW.lan:8080/index.php?x=1".split("?")[0], "http://fw.lan:8080"),
    ("https://fw.lan/", "https://fw.lan"),
])
def test_normalize_url(raw: str, expected: str) -> None:
    assert normalize_pfsense_url(raw) == expected


@pytest.mark.parametrize("raw", ["", "  ", "ftp://fw.lan", "https://fw.lan/?a=b"])
def test_normalize_url_rejects(raw: str) -> None:
    with pytest.raises(ValueError):
        normalize_pfsense_url(raw)


def test_target() -> None:
    assert pfsense_target("https://fw.lan:8443") == "fw.lan:8443"


# --- reading -----------------------------------------------------------------

async def test_read_snapshot_takes_the_data_member() -> None:
    snap = await _snap()
    assert snap.version == "2.7.2-RELEASE"
    assert len(snap.interfaces or []) == 3
    assert len(snap.arp or []) == 3
    assert len(snap.leases or []) == 5
    assert snap.forbidden == []


async def test_read_snapshot_sends_the_key_header() -> None:
    seen: list[httpx.Request] = []
    async with _fake(_lab(), seen) as client:
        await read_snapshot(client, _URL)
    assert {r.headers["x-api-key"] for r in seen} == {"k"}
    assert {r.method for r in seen} == {"GET"}
    assert {r.url.path for r in seen} == {PATH_VERSION, PATH_INTERFACES, PATH_ARP, PATH_LEASES}


async def test_401_is_an_auth_error() -> None:
    with pytest.raises(PfsenseAuthError, match="rejected the API key"):
        await _snap({PATH_VERSION: (401, {})})


async def test_nothing_readable_because_forbidden() -> None:
    answers = {p: (403, {}) for p in (PATH_VERSION, PATH_INTERFACES, PATH_ARP, PATH_LEASES)}
    with pytest.raises(PfsenseAuthError, match="may read neither"):
        await _snap(answers)


async def test_no_api_at_all() -> None:
    with pytest.raises(PfsenseApiError, match="No pfSense REST API"):
        await _snap({})


async def test_one_forbidden_endpoint_is_noted_not_fatal() -> None:
    answers = _lab()
    answers[PATH_LEASES] = (403, {})
    snap = await _snap(answers)
    assert snap.forbidden == [PATH_LEASES]
    assert snap.leases is None


async def test_other_status_is_an_api_error() -> None:
    with pytest.raises(PfsenseApiError, match="HTTP 500"):
        await _snap({PATH_VERSION: (500, {})})


async def test_a_login_page_is_an_api_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html>login</html>")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(PfsenseApiError, match="no JSON"):
            await read_snapshot(client, _URL)


# --- inventory ---------------------------------------------------------------

async def test_own_macs_are_the_interfaces_and_pinned_arp() -> None:
    assert own_macs(await _snap()) == {_FW_MAC, _WAN_MAC}


async def test_firewall_device() -> None:
    fw = firewall_device(await _snap(), _URL)
    assert fw is not None
    assert fw["ieee_address"] == f"pfsense-{_FW_MAC}"
    assert (fw["mac"], fw["ip"], fw["type"], fw["source"]) == (_FW_MAC, "10.0.0.1", "firewall", SOURCE_INFRA)
    assert fw["os"] == "pfSense 2.7.2-RELEASE"
    props = {p["key"]: p["value"] for p in fw["properties"]}
    assert props["Interface LAN"] == "igb1 · 10.0.0.1/24 · up"
    assert props["Interface WAN"] == "igb0 · dhcp · up"
    assert "Interface lo0" not in props
    assert all(p["visible"] is False for p in fw["properties"])


async def test_firewall_without_a_lan_uses_the_first_interface_with_a_mac() -> None:
    answers = _lab()
    answers[PATH_INTERFACES] = _ok([{"name": "opt1", "hwif": "igb2", "macaddr": _WAN_MAC, "ipaddr": "dhcp"}])
    snap = await _snap(answers)
    fw = firewall_device(snap, "https://10.0.0.7:8443")
    assert fw is not None
    assert fw["mac"] == _WAN_MAC
    assert fw["ip"] == "10.0.0.7"  # no usable interface address: the address the GUI was reached at
    named = firewall_device(snap, "https://fw.lan:8443")
    assert named is not None
    assert named["ip"] is None  # a name is not an address, and the ip column holds addresses


async def test_no_interfaces_no_firewall() -> None:
    answers = _lab()
    del answers[PATH_INTERFACES]
    assert firewall_device(await _snap(answers), _URL) is None


async def test_dhcp_clients_leave_out_the_firewall_the_macless_and_the_expired() -> None:
    devices = client_devices(await _snap())
    assert {d["mac"] for d in devices} == {_NAS, _PHONE}
    nas = next(d for d in devices if d["mac"] == _NAS)
    assert nas["ieee_address"] == f"pfsense-{_NAS}"
    assert (nas["hostname"], nas["ip"], nas["source"], nas["label"]) == ("nas", "10.0.0.10", SOURCE_CLIENT, "nas")
    props = {p["key"]: p["value"] for p in nas["properties"]}
    assert props["DHCP"] == "reserved"
    assert props["Seen by"] == "DHCP + ARP"
    assert props["Firewall interface"] == "igb1"
    phone = next(d for d in devices if d["mac"] == _PHONE)
    assert phone["hostname"] is None  # "*" names nothing
    assert phone["label"] == "10.0.0.11"
    assert {p["key"]: p["value"] for p in phone["properties"]}["DHCP"] == "dynamic"


async def test_arp_clients_are_opt_in() -> None:
    snap = await _snap()
    assert _HOST_ONLY_ARP not in {d["mac"] for d in client_devices(snap)}
    with_arp = client_devices(snap, arp_clients=True)
    assert _HOST_ONLY_ARP in {d["mac"] for d in with_arp}
    assert len([d for d in with_arp if d["mac"] == _NAS]) == 1  # one device per MAC


async def test_arp_alone() -> None:
    devices = client_devices(await _snap(), dhcp_clients=False, arp_clients=True)
    assert {d["mac"] for d in devices} == {_NAS, _HOST_ONLY_ARP}


async def test_arp_address_beats_the_lease_address() -> None:
    answers = _lab()
    answers[PATH_ARP] = _ok([{"ip_address": "10.0.0.99", "mac_address": _NAS, "interface": "igb1"}])
    nas = next(d for d in client_devices(await _snap(answers)) if d["mac"] == _NAS)
    assert nas["ip"] == "10.0.0.99"


async def test_build_inventory_modes() -> None:
    snap = await _snap()
    full = build_inventory(snap, _URL)
    assert [d["source"] for d in full][0] == SOURCE_INFRA
    assert len(full) == 3
    assert [d["source"] for d in build_inventory(snap, _URL, dhcp_clients=False)] == [SOURCE_INFRA]
    assert all(d["source"] == SOURCE_CLIENT for d in build_inventory(snap, _URL, infrastructure=False))


# --- entry points ------------------------------------------------------------

def _patch_client(answers: dict[str, tuple[int, Any]]) -> Any:
    factory: Callable[[str, bool], httpx.AsyncClient] = lambda key, verify: _fake(answers)  # noqa: E731
    return patch("app.services.pfsense_service._client_for", side_effect=factory)


async def test_fetch_inventory() -> None:
    with _patch_client(_lab()) as make:
        devices = await fetch_pfsense_inventory(url=_URL, api_key="the-key", verify_tls=True)
    make.assert_called_once_with("the-key", True)
    assert len(devices) == 3


async def test_connection_ok_counts_what_an_import_brings() -> None:
    with _patch_client(_lab()):
        connected, message, counts = await check_connection(url=_URL, api_key="k")
    assert connected is True
    assert "pfSense 2.7.2-RELEASE" in message
    assert "2 client(s)" in message
    assert counts is not None
    assert (counts.infrastructure, counts.clients) == (1, 2)


async def test_connection_reports_a_refused_key() -> None:
    with _patch_client({PATH_VERSION: (401, {})}):
        connected, message, counts = await check_connection(url=_URL, api_key="bad")
    assert connected is False
    assert "rejected the API key" in message
    assert counts is None


async def test_connection_names_forbidden_endpoints() -> None:
    answers = _lab()
    answers[PATH_ARP] = (403, {})
    with _patch_client(answers):
        connected, message, _ = await check_connection(url=_URL, api_key="k")
    assert connected is True
    assert PATH_ARP in message


async def test_connection_survives_a_surprise() -> None:
    with patch("app.services.pfsense_service.read_snapshot", side_effect=RuntimeError("boom")):
        connected, message, counts = await check_connection(url=_URL, api_key="k")
    assert (connected, counts) == (False, None)
    assert message == "Unexpected error talking to pfSense"


# --- a recorded pfSense 2.9.0 --------------------------------------------------
# tests/fixtures/pfsense/2.9.0 holds the answers of a live pfSense 2.9.0-RELEASE,
# trimmed and scrubbed: MACs, addresses, names and descriptions are replaced.
# The structure is as recorded. Two things the package source does not say:
# every ARP entry has the hostname "?", and ``dnsresolve`` holds the
# reverse-DNS name. pfSense also keeps expired leases in its list.

_RECORDED = Path(__file__).parent / "fixtures" / "pfsense" / "2.9.0"
_REC_URL = "https://10.99.0.4"


def _recorded() -> dict[str, tuple[int, Any]]:
    answers = {}
    for f in _RECORDED.glob("*.json"):
        rec = json.loads(f.read_text())
        answers[rec["path"]] = (rec["status"], rec["body"])
    return answers


async def _recorded_snapshot() -> PfsenseSnapshot:
    async with _fake(_recorded()) as client:
        return await read_snapshot(client, _REC_URL)


async def test_recorded_snapshot_reads_every_endpoint() -> None:
    snap = await _recorded_snapshot()
    assert snap.version == "2.9.0-RELEASE"
    assert (len(snap.interfaces or []), len(snap.arp or []), len(snap.leases or [])) == (16, 39, 24)
    assert snap.forbidden == []


async def test_recorded_firewall_is_anchored_on_lan() -> None:
    snap = await _recorded_snapshot()
    fw = firewall_device(snap, _REC_URL)
    assert fw is not None
    lan = next(i for i in snap.interfaces or [] if i["name"] == "lan")
    assert fw["mac"] == lan["macaddr"]
    assert fw["ip"] == lan["ipaddr"]
    assert fw["os"] == "pfSense 2.9.0-RELEASE"
    keys = [p["key"] for p in fw["properties"]]
    # The version, then one row per assigned interface. VPN interfaces have no MAC.
    assert keys[0] == "pfSense version"
    assert len(keys) == 1 + 16


async def test_recorded_expired_leases_are_skipped() -> None:
    snap = await _recorded_snapshot()
    expired = {
        normalize_mac(lease["mac"]) for lease in snap.leases or [] if lease["active_status"] == "expired"
    }
    assert expired
    live = {normalize_mac(lease["mac"]) for lease in snap.leases or [] if lease["active_status"] != "expired"}
    macs = {d["mac"] for d in client_devices(snap)}
    assert macs == live - own_macs(snap)
    assert not (macs & (expired - live))


async def test_recorded_clients_are_one_per_mac_and_never_the_firewall() -> None:
    snap = await _recorded_snapshot()
    for devices in (client_devices(snap), client_devices(snap, arp_clients=True)):
        macs = [d["mac"] for d in devices]
        assert len(macs) == len(set(macs))
        assert not set(macs) & own_macs(snap)


async def test_recorded_arp_question_mark_is_not_a_name() -> None:
    snap = await _recorded_snapshot()
    assert {a["hostname"] for a in snap.arp or []} == {"?"}
    for device in client_devices(snap, arp_clients=True):
        assert device["hostname"] != "?"
        assert device["label"] != "?"


async def test_recorded_arp_hosts_are_named_by_reverse_dns() -> None:
    snap = await _recorded_snapshot()
    # A MAC can sit in the table once per interface: collect every name it has.
    names: dict[str, set[str]] = {}
    for entry in snap.arp or []:
        mac = normalize_mac(entry["mac_address"])
        if mac and entry["dnsresolve"]:
            names.setdefault(mac, set()).add(entry["dnsresolve"])
    lease_macs = {normalize_mac(lease["mac"]) for lease in snap.leases or []}
    arp_only = [
        d for d in client_devices(snap, dhcp_clients=False, arp_clients=True)
        if d["mac"] not in lease_macs and d["mac"] in names
    ]
    assert arp_only
    for device in arp_only:
        assert device["hostname"] in names[device["mac"]]


async def test_recorded_static_mappings_are_reserved() -> None:
    snap = await _recorded_snapshot()
    kinds = {
        normalize_mac(lease["mac"]): lease["active_status"]
        for lease in snap.leases or [] if lease["active_status"] != "expired"
    }
    assert {"static", "active"} <= set(kinds.values())
    for device in client_devices(snap):
        dhcp = next(p["value"] for p in device["properties"] if p["key"] == "DHCP")
        assert dhcp == ("reserved" if kinds[device["mac"]] == "static" else "dynamic")


async def test_recorded_connection_counts() -> None:
    answers = _recorded()
    with patch("app.services.pfsense_service._client_for", side_effect=lambda key, verify: _fake(answers)):
        connected, message, counts = await check_connection(url=_REC_URL, api_key="k")
    assert connected is True
    assert "pfSense 2.9.0-RELEASE" in message
    assert counts is not None
    assert (counts.infrastructure, counts.clients) == (1, 17)


# --- what the live answers taught ----------------------------------------------

async def test_recorded_incomplete_arp_rows_are_not_hosts() -> None:
    snap = await _recorded_snapshot()
    incomplete = [a for a in snap.arp or [] if a["mac_address"] == "(Incomplete)"]
    assert incomplete  # the live box lists addresses nobody answered
    devices = client_devices(snap, arp_clients=True)
    assert not [d for d in devices if "incomplete" in d["ieee_address"].lower()]
    assert all(_MAC_SHAPE.match(d["mac"]) for d in devices)


_MAC_SHAPE = __import__("re").compile(r"^([0-9a-f]{2}:){5}[0-9a-f]{2}$")


async def test_recorded_interface_rows_show_the_prefix_not_the_netmask() -> None:
    snap = await _recorded_snapshot()
    assert {i["subnet"] for i in snap.interfaces or []} >= {"255.255.255.0"}  # the answer is a netmask
    fw = firewall_device(snap, _REC_URL)
    assert fw is not None
    lan = next(i for i in snap.interfaces or [] if i["name"] == "lan")
    values = {p["key"]: p["value"] for p in fw["properties"]}
    assert values["Interface LAN"] == f"igc0 · {lan['ipaddr']}/24 · up"
    assert not [v for v in values.values() if "255." in v]


async def test_recorded_lease_dates_are_kept_as_pfsense_writes_them() -> None:
    snap = await _recorded_snapshot()
    dated = [c for c in client_devices(snap) if any(p["key"] == "Lease expires" for p in c["properties"])]
    assert dated
    for device in dated:
        expires = next(p["value"] for p in device["properties"] if p["key"] == "Lease expires")
        assert re.fullmatch(r"\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}", expires), expires


async def test_recorded_mac_with_a_static_mapping_and_old_leases_is_one_reserved_device() -> None:
    """The live box keeps a static mapping and the expired leases it replaced under one MAC."""
    snap = await _recorded_snapshot()
    by_mac: dict[str, list[dict[str, Any]]] = {}
    for lease in snap.leases or []:
        mac = normalize_mac(lease["mac"])
        if mac:
            by_mac.setdefault(mac, []).append(lease)
    mixed = {
        m: rows for m, rows in by_mac.items()
        if {r["active_status"] for r in rows} >= {"static", "expired"}
    }
    assert mixed  # the recording has them
    devices = client_devices(snap)
    for mac, rows in mixed.items():
        found = [d for d in devices if d["mac"] == mac]
        assert len(found) == 1, mac
        dhcp = next(p["value"] for p in found[0]["properties"] if p["key"] == "DHCP")
        assert dhcp == "reserved"
        static_ip = next(r["ip"] for r in rows if r["active_status"] == "static")
        arp_seen = any(normalize_mac(a["mac_address"]) == mac for a in snap.arp or [])
        if static_ip and not arp_seen:
            assert found[0]["ip"] == static_ip  # not the expired lease's address
        # The expired leases leave no trace: no "Lease expires" from a lease that is over.
        assert "DHCP leases" not in {p["key"] for p in found[0]["properties"]}


def test_the_newest_lease_wins_whatever_the_order_of_the_rows() -> None:
    from app.services.pfsense_service import _Lease, _newest

    old = _Lease(ip="10.0.0.1", hostname=None, interface=None, ends="2026/12/19 10:00:00", reserved=False)
    new = _Lease(ip="10.0.0.2", hostname=None, interface=None, ends="2026/12/20 10:00:00", reserved=False)
    static = _Lease(ip="10.0.0.3", hostname=None, interface=None, ends=None, reserved=True)
    assert [x.ip for x in _newest([old, new])] == ["10.0.0.2", "10.0.0.1"]
    assert [x.ip for x in _newest([new, old])] == ["10.0.0.2", "10.0.0.1"]
    assert _newest([old, static, new])[0] is static


@pytest.mark.parametrize("value", [None, "", "(Incomplete)", "zz:zz:zz:zz:zz:zz", "aa:bb:cc", 12345, ["aa:bb:cc:dd:ee:ff"], {}])
async def test_a_row_with_no_usable_mac_is_skipped_not_fatal(value: Any) -> None:
    answers = _lab()
    answers[PATH_ARP] = _ok([{"ip_address": "10.0.0.77", "mac_address": value, "interface": "igb1"}])
    answers[PATH_LEASES] = _ok([{"ip": "10.0.0.78", "mac": value, "hostname": "x"}])
    snap = await _snap(answers)
    assert client_devices(snap, arp_clients=True) == []
    assert own_macs(snap) == {_FW_MAC, _WAN_MAC}


@pytest.mark.parametrize("mask, prefix", [("255.255.255.0", "24"), ("255.255.240.0", "20"), ("255.255.255.255", "32"), ("24", "24"), ("0", "0")])
def test_netmask_to_prefix(mask: str, prefix: str) -> None:
    assert _prefix(mask) == prefix


@pytest.mark.parametrize("mask", [None, "", "dhcp", "255.0.255.0", "33", "-1", 24.5])
def test_a_netmask_that_is_not_one_gives_no_prefix(mask: Any) -> None:
    assert _prefix(mask) is None


@pytest.mark.parametrize("raw", [
    "https://admin:s3cret@fw.lan", "https://key@fw.lan", "https://:pw@fw.lan", "admin:s3cret@10.0.0.1",  # trufflehog:ignore
])
def test_a_url_with_credentials_is_refused(raw: str) -> None:
    with pytest.raises(ValueError, match="no user name or password"):
        normalize_pfsense_url(raw)
