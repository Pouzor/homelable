"""Tests for the OPNsense API client.

The fake firewall replays the answers recorded from a live OPNsense 26.7
(``tests/fixtures/opnsense/26.7``, written by ``scripts/opnsense-test-setup.py
record``), HTTP status included. That lab runs dnsmasq DHCP with three Alpine
clients, each holding two leases for one MAC (one without a hostname from
boot, one named from a renewal); its ARP table also lists the Proxmox host,
which has no lease. Kea is installed but stopped (200, no rows); ISC is gone
(404).
"""
import base64
import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest

from app.services.opnsense_service import (
    LEASE_PATHS,
    PATH_ARP,
    PATH_FIRMWARE,
    PATH_INTERFACES,
    SOURCE_CLIENT,
    SOURCE_INFRA,
    OpnsenseApiError,
    OpnsenseAuthError,
    OpnsenseSnapshot,
    build_inventory,
    client_devices,
    fetch_opnsense_inventory,
    firewall_device,
    normalize_opnsense_url,
    opnsense_target,
    own_macs,
)
from app.services.opnsense_service import (
    test_opnsense_connection as check_connection,  # not collected as a test
)

_FIXTURES = Path(__file__).parent / "fixtures" / "opnsense" / "26.7"
_URL = "https://10.99.0.1"
_KEY, _SECRET = "key", "secret"

# The lab, as recorded (MACs are the recorder's stable fakes).
_FW_MAC = "02:00:5e:00:00:01"
_HOST = ("02:00:5e:00:00:02", "10.99.0.2")
_CLIENTS = {  # mac -> (hostname, ARP address, other lease address)
    "02:00:5e:00:00:03": ("hltest-client2", "10.99.0.103", "10.99.0.104"),
    "02:00:5e:00:00:04": ("hltest-client1", "10.99.0.186", "10.99.0.187"),
    "02:00:5e:00:00:05": ("hltest-client3", "10.99.0.178", "10.99.0.179"),
}


def _recorded() -> dict[str, tuple[int, Any]]:
    """Path -> (status, body) for every recorded answer."""
    answers = {}
    for f in _FIXTURES.glob("*.json"):
        rec = json.loads(f.read_text())
        answers[rec["path"]] = (rec["status"], rec["body"])
    return answers


class _Firewall:
    """A fake OPNsense: the recorded answers, with per-path overrides."""

    def __init__(self, overrides: dict[str, tuple[int, Any]] | None = None, *, secret: str = _SECRET) -> None:
        self.answers = {**_recorded(), **(overrides or {})}
        self.secret = secret
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        expected = "Basic " + base64.b64encode(f"{_KEY}:{self.secret}".encode()).decode()
        if request.headers.get("authorization") != expected:
            return httpx.Response(401, json={"status": 401, "message": "Authentication Failed"})
        status, body = self.answers.get(request.url.path, (404, {"errorMessage": "Endpoint not found"}))
        if isinstance(body, str):
            return httpx.Response(status, text=body)
        return httpx.Response(status, json=body)


class _TransportClient:
    """Patch target for httpx.AsyncClient routing through a MockTransport."""

    def __init__(self, handler: Any) -> None:
        self._handler = handler
        self._real = httpx.AsyncClient

    def __call__(self, **kwargs: Any) -> httpx.AsyncClient:
        kwargs.pop("verify", None)
        return self._real(transport=httpx.MockTransport(self._handler), **kwargs)


def _patch(handler: Any) -> Any:
    return patch("app.services.opnsense_service.httpx.AsyncClient", _TransportClient(handler))


async def _fetch(handler: Any = None, **kwargs: Any) -> list[dict[str, Any]]:
    with _patch(handler or _Firewall()):
        return await fetch_opnsense_inventory(url=_URL, api_key=_KEY, api_secret=_SECRET, **kwargs)


def _snapshot() -> OpnsenseSnapshot:
    """The recorded answers, parsed as read_snapshot would."""
    rec = _recorded()
    leases = {}
    for server, path in LEASE_PATHS.items():
        status, body = rec[path]
        if status == 200:
            leases[server] = body["rows"]
    return OpnsenseSnapshot(
        version=rec[PATH_FIRMWARE][1]["product"]["CORE_VERSION"],
        interfaces=rec[PATH_INTERFACES][1]["rows"],
        arp=rec[PATH_ARP][1],
        leases=leases,
    )


def _props(dev: dict[str, Any]) -> dict[str, str]:
    return {p["key"]: p["value"] for p in dev["properties"]}


def _by_mac(devices: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {d["mac"]: d for d in devices}


# --- URL -------------------------------------------------------------------

@pytest.mark.parametrize(("raw", "expected"), [
    ("10.99.0.1", "https://10.99.0.1"),
    ("https://FW.lan:8443/", "https://fw.lan:8443"),
    ("http://fw.lan", "http://fw.lan"),
    # A page of the GUI pasted from the browser: the API is at the root.
    ("https://fw.lan/ui/core/dashboard", "https://fw.lan"),
])
def test_normalize_url(raw: str, expected: str) -> None:
    assert normalize_opnsense_url(raw) == expected


@pytest.mark.parametrize("raw", ["", "   ", "ftp://fw.lan", "https://fw.lan/?a=1"])
def test_normalize_url_rejects(raw: str) -> None:
    with pytest.raises(ValueError):
        normalize_opnsense_url(raw)


def test_target_is_host_and_port() -> None:
    assert opnsense_target("https://fw.lan:8443") == "fw.lan:8443"


# --- the firewall itself -----------------------------------------------------

def test_firewall_device_from_recorded_interfaces() -> None:
    fw = firewall_device(_snapshot(), _URL)
    assert fw is not None
    assert fw["ieee_address"] == f"opnsense-{_FW_MAC}"
    assert fw["mac"] == _FW_MAC
    assert fw["ip"] == "10.99.0.1"
    assert fw["type"] == "firewall"
    assert fw["os"] == "OPNsense 26.7"
    assert fw["source"] == SOURCE_INFRA
    props = _props(fw)
    assert props["OPNsense version"] == "26.7"
    assert props["Interface LAN"] == "vtnet0 · 10.99.0.1/24 · up"
    assert props["Interface WAN"] == "vtnet1 · no carrier"
    # Loopback and the unassigned enc0/pflog0 describe nothing.
    assert not any("Loopback" in k or "Unassigned" in k for k in props)
    assert all(p["visible"] is False for p in fw["properties"])


def test_firewall_without_lan_keys_on_first_assigned_mac() -> None:
    snap = _snapshot()
    snap.interfaces = [i for i in snap.interfaces or [] if i.get("identifier") != "lan"]
    fw = firewall_device(snap, _URL)
    assert fw is not None
    assert fw["ieee_address"] == "opnsense-02:00:5e:00:00:06"  # the WAN
    # No LAN address: the host of the URL the user gave.
    assert fw["ip"] == "10.99.0.1"


def test_no_firewall_device_without_interfaces() -> None:
    snap = _snapshot()
    snap.interfaces = None
    assert firewall_device(snap, _URL) is None


def test_vlan_interface_names_its_tag() -> None:
    snap = _snapshot()
    snap.interfaces = [*(snap.interfaces or []), {
        "identifier": "opt1", "device": "vlan0.20", "description": "IOT",
        "addr4": "10.99.20.1/24", "status": "up", "vlan_tag": "20", "macaddr": _FW_MAC,
    }]
    fw = firewall_device(snap, _URL)
    assert fw is not None
    assert _props(fw)["Interface IOT"] == "vlan0.20 · VLAN 20 · 10.99.20.1/24 · up"


def test_own_macs_are_interfaces_and_pinned_arp() -> None:
    macs = own_macs(_snapshot())
    assert _FW_MAC in macs and "02:00:5e:00:00:06" in macs
    assert not macs & set(_CLIENTS)
    assert _HOST[0] not in macs


# --- clients -----------------------------------------------------------------

def test_dhcp_clients_merge_two_leases_per_mac() -> None:
    clients = _by_mac(client_devices(_snapshot()))
    assert set(clients) == set(_CLIENTS)
    for mac, (hostname, arp_ip, other_ip) in _CLIENTS.items():
        dev = clients[mac]
        assert dev["ieee_address"] == f"opnsense-{mac}"
        # The name from whichever lease has one; the address ARP sees it at.
        assert dev["hostname"] == hostname
        assert dev["label"] == hostname
        assert dev["ip"] == arp_ip
        assert dev["source"] == SOURCE_CLIENT
        assert dev["type"] == "generic"
        assert dev["vendor"] == "Proxmox Server Solutions GmbH"
        props = _props(dev)
        # Both leases expire together; they keep the order dnsmasq lists them in.
        assert props["DHCP leases"] == f"{arp_ip}, {other_ip}"
        assert props["DHCP"] == "dynamic"
        assert props["DHCP server"] == "dnsmasq"
        assert props["Firewall interface"] == "LAN"
        assert props["Seen by"] == "DHCP + ARP"
        assert props["Lease expires"].endswith("UTC")


def test_dhcp_only_leaves_out_arp_only_hosts_and_the_firewall() -> None:
    macs = {d["mac"] for d in client_devices(_snapshot())}
    assert _HOST[0] not in macs
    assert _FW_MAC not in macs


def test_arp_clients_add_the_hosts_without_a_lease() -> None:
    clients = _by_mac(client_devices(_snapshot(), arp_clients=True))
    assert set(clients) == {*_CLIENTS, _HOST[0]}
    host = clients[_HOST[0]]
    assert host["ip"] == _HOST[1]
    assert host["hostname"] is None
    assert host["label"] == _HOST[1]
    assert host["vendor"] is None
    props = _props(host)
    assert props["Seen by"] == "ARP"
    assert "DHCP" not in props


def test_arp_only_mode_still_names_clients_from_their_leases() -> None:
    clients = _by_mac(client_devices(_snapshot(), dhcp_clients=False, arp_clients=True))
    assert set(clients) == {*_CLIENTS, _HOST[0]}
    assert clients["02:00:5e:00:00:04"]["hostname"] == "hltest-client1"


def test_no_client_mode_no_clients() -> None:
    assert client_devices(_snapshot(), dhcp_clients=False, arp_clients=False) == []


def test_expired_arp_entry_is_not_a_live_address() -> None:
    snap = _snapshot()
    snap.arp = [dict(e, expired=True) if e["mac"] == "02:00:5e:00:00:04" else e for e in snap.arp or []]
    dev = _by_mac(client_devices(snap))["02:00:5e:00:00:04"]
    # Both leases expire together: the first listed, newest-first stable sort.
    assert dev["ip"] in ("10.99.0.186", "10.99.0.187")
    assert _props(dev)["Seen by"] == "DHCP"


def test_without_arp_the_newest_lease_gives_the_address() -> None:
    snap = _snapshot()
    snap.arp = None
    snap.leases = {"dnsmasq": [
        {"hwaddr": "aa:bb:cc:00:00:01", "address": "10.0.0.5", "hostname": "*", "expire": 100},
        {"hwaddr": "AA-BB-CC-00-00-01", "address": "10.0.0.9", "hostname": "nas", "expire": 200},
    ]}
    (dev,) = client_devices(snap)
    assert dev["mac"] == "aa:bb:cc:00:00:01"
    assert dev["ip"] == "10.0.0.9"
    assert dev["hostname"] == "nas"


def test_lease_flags_and_other_servers_field_names() -> None:
    snap = OpnsenseSnapshot(leases={
        # dnsmasq marks a reservation with a non-empty is_reserved.
        "dnsmasq": [{"hwaddr": "aa:bb:cc:00:00:01", "address": "10.0.0.5", "hostname": "nas",
                     "is_reserved": ["static"], "if_descr": "LAN"}],
        # ISC (before 26.7): mac / address / type static, interface in if_descr.
        "isc": [{"mac": "aa:bb:cc:00:00:02", "address": "10.0.0.6", "hostname": "printer",
                 "type": "static", "if_descr": "IOT"}],
        "kea": [{"hwaddr": "aa:bb:cc:00:00:03", "address": "10.0.0.7", "hostname": ""}],
        # A lease without a MAC identifies nothing.
        "kea_broken": [{"address": "10.0.0.8"}],
    })
    devs = _by_mac(client_devices(snap))
    assert set(devs) == {"aa:bb:cc:00:00:01", "aa:bb:cc:00:00:02", "aa:bb:cc:00:00:03"}
    assert _props(devs["aa:bb:cc:00:00:01"])["DHCP"] == "reserved"
    printer = _props(devs["aa:bb:cc:00:00:02"])
    assert printer["DHCP"] == "reserved" and printer["DHCP server"] == "isc"
    assert printer["Firewall interface"] == "IOT"
    kea = devs["aa:bb:cc:00:00:03"]
    assert kea["hostname"] is None and kea["label"] == "10.0.0.7"
    assert "Lease expires" not in _props(kea)


def test_build_inventory_firewall_first_and_modes() -> None:
    devs = build_inventory(_snapshot(), _URL)
    assert devs[0]["source"] == SOURCE_INFRA
    assert [d["source"] for d in devs[1:]] == [SOURCE_CLIENT] * 3
    assert build_inventory(_snapshot(), _URL, infrastructure=False)[0]["source"] == SOURCE_CLIENT
    only_fw = build_inventory(_snapshot(), _URL, dhcp_clients=False)
    assert [d["source"] for d in only_fw] == [SOURCE_INFRA]


# --- over HTTP ---------------------------------------------------------------

async def test_fetch_replays_the_recorded_firewall() -> None:
    fw = _Firewall()
    devs = await _fetch(fw)
    assert len(devs) == 4
    assert devs[0]["ieee_address"] == f"opnsense-{_FW_MAC}"
    paths = {r.url.path for r in fw.requests}
    assert {PATH_FIRMWARE, PATH_INTERFACES, PATH_ARP, *LEASE_PATHS.values()} <= paths
    assert all(r.method == "GET" for r in fw.requests)


async def test_fetch_passes_the_modes() -> None:
    devs = await _fetch(infrastructure=False, dhcp_clients=False, arp_clients=True)
    assert {d["mac"] for d in devs} == {*_CLIENTS, _HOST[0]}


async def test_fetch_rejected_key() -> None:
    with pytest.raises(OpnsenseAuthError, match="rejected the API key"):
        await _fetch(_Firewall(secret="other"))


async def test_fetch_user_without_any_read_privilege() -> None:
    forbidden = {p: (403, {"status": 403, "message": "Forbidden"})
                 for p in (PATH_FIRMWARE, PATH_INTERFACES, PATH_ARP, *LEASE_PATHS.values())}
    with pytest.raises(OpnsenseAuthError, match="privileges"):
        await _fetch(_Firewall(forbidden))


async def test_fetch_partial_privileges_still_imports() -> None:
    fw = _Firewall({PATH_INTERFACES: (403, {"message": "Forbidden"}), PATH_FIRMWARE: (403, {})})
    devs = await _fetch(fw)
    # No interfaces: no firewall device, and the pinned ARP entry still keeps it out.
    assert {d["mac"] for d in devs} == set(_CLIENTS)


async def test_fetch_not_an_opnsense() -> None:
    with pytest.raises(OpnsenseApiError, match="No OPNsense API"):
        await _fetch(lambda request: httpx.Response(404, text="Not Found"))


async def test_fetch_login_page_instead_of_json() -> None:
    page = (200, "<html><form><input name='usernamefld'></form></html>")
    with pytest.raises(OpnsenseApiError, match="no JSON"):
        await _fetch(_Firewall({PATH_FIRMWARE: page}))


async def test_fetch_unexpected_status() -> None:
    with pytest.raises(OpnsenseApiError, match="HTTP 500"):
        await _fetch(_Firewall({PATH_ARP: (500, {})}))


async def test_fetch_timeout_and_unreachable() -> None:
    def timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("slow", request=request)

    def refused(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    def untrusted(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("[SSL: CERTIFICATE_VERIFY_FAILED] self-signed", request=request)

    with pytest.raises(OpnsenseApiError, match="did not answer in time"):
        await _fetch(timeout)
    with pytest.raises(OpnsenseApiError, match="Cannot reach 10.99.0.1"):
        await _fetch(refused)
    with pytest.raises(OpnsenseApiError, match="Verify TLS off"):
        await _fetch(untrusted)


async def test_requests_go_to_the_gui_root_only() -> None:
    """A URL that skipped normalization still calls host:port/api/…, never a pasted page path."""
    fw = _Firewall()
    with _patch(fw):
        await fetch_opnsense_inventory(url="HTTP://FW.lan:8443/ui/core/dashboard", api_key=_KEY, api_secret=_SECRET)
    assert {str(r.url).split("/api/")[0] for r in fw.requests} == {"http://fw.lan:8443"}

    with _patch(_Firewall()), pytest.raises(OpnsenseApiError, match="Not an OPNsense URL"):
        await fetch_opnsense_inventory(url="file:///etc/passwd", api_key=_KEY, api_secret=_SECRET)


async def test_isc_answering_on_an_older_release_is_merged() -> None:
    isc = {"rows": [{"mac": "aa:bb:cc:00:00:09", "address": "10.99.0.50", "hostname": "old", "type": "dynamic"}]}
    devs = _by_mac(await _fetch(_Firewall({LEASE_PATHS["isc"]: (200, isc)})))
    assert devs["aa:bb:cc:00:00:09"]["hostname"] == "old"
    assert _props(devs["aa:bb:cc:00:00:09"])["DHCP server"] == "isc"


# --- test connection -----------------------------------------------------------

async def test_connection_reports_version_clients_and_dhcp_server() -> None:
    with _patch(_Firewall()):
        ok, message, counts = await check_connection(url=_URL, api_key=_KEY, api_secret=_SECRET)
    assert ok
    assert message == "Connected to OPNsense 26.7 — 3 client(s) to import (DHCP: dnsmasq)"
    assert counts is not None
    assert (counts.infrastructure, counts.clients, counts.dhcp_servers) == (1, 3, ("dnsmasq",))


async def test_connection_names_what_the_key_may_not_read() -> None:
    with _patch(_Firewall({PATH_FIRMWARE: (403, {})})):
        ok, message, _ = await check_connection(url=_URL, api_key=_KEY, api_secret=_SECRET, arp_clients=True)
    assert ok
    assert "4 client(s)" in message
    assert PATH_FIRMWARE in message


async def test_connection_failure_is_reported_not_raised() -> None:
    with _patch(_Firewall(secret="other")):
        ok, message, counts = await check_connection(url=_URL, api_key=_KEY, api_secret=_SECRET)
    assert not ok and counts is None
    assert "rejected the API key" in message


async def test_connection_unexpected_error_is_contained() -> None:
    def boom(request: httpx.Request) -> httpx.Response:
        raise RuntimeError("bug")

    with _patch(boom):
        ok, message, _ = await check_connection(url=_URL, api_key=_KEY, api_secret=_SECRET)
    assert not ok and message == "Unexpected error talking to OPNsense"

