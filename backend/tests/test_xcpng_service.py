"""Tests for the XCP-ng (Xen Orchestra) client: the parts that need no live XO."""

from __future__ import annotations

from typing import Any
from unittest.mock import patch

import pytest

from app.services import xcpng_service as xo
from app.services.xcpng_service import _parse_inventory, split_xo_host

_GB = 1024**3


def _hosts() -> dict[str, dict[str, Any]]:
    return {"h1": {"uuid": "uuid-h1", "name_label": "xcp-01", "address": "10.0.0.5", "version": "8.3.0",
                   "cpus": {"cores": 16}, "memory": {"size": 64 * _GB}}}


def _vms() -> dict[str, dict[str, Any]]:
    return {
        "v1": {"uuid": "uuid-v1", "name_label": "web", "power_state": "Running", "$container": "h1",
               "CPUs": {"number": 4}, "memory": {"size": 8 * _GB}},
        "v2": {"uuid": "uuid-v2", "name_label": "old", "power_state": "Halted", "$container": "h1"},
        "tpl": {"uuid": "uuid-t", "name_label": "template", "is_template": True},
        "snap": {"uuid": "uuid-s", "name_label": "snapshot", "type": "VM-snapshot"},
    }


def _vifs() -> dict[str, dict[str, Any]]:
    return {"i1": {"$VM": "v1", "MAC": "AA:BB:CC:00:00:01"}, "i2": {"$VM": "v1", "MAC": "AA:BB:CC:00:00:02"}}


def test_parse_builds_hosts_vms_and_links() -> None:
    nodes, edges = _parse_inventory(_hosts(), _vms(), _vifs())
    by_id = {n["ieee_address"]: n for n in nodes}
    assert set(by_id) == {"xcpng-host-uuid-h1", "xcpng-vm-uuid-v1", "xcpng-vm-uuid-v2"}
    host = by_id["xcpng-host-uuid-h1"]
    assert (host["type"], host["ip"], host["cpu_count"], host["ram_gb"]) == ("xcpng", "10.0.0.5", 16, 64.0)
    web = by_id["xcpng-vm-uuid-v1"]
    assert (web["type"], web["status"], web["cpu_count"], web["ram_gb"]) == ("vm", "online", 4, 8.0)
    assert web["mac"] == "aa:bb:cc:00:00:01"  # the first VIF, normalized
    assert by_id["xcpng-vm-uuid-v2"]["status"] == "offline"
    assert sorted((e["source"], e["target"]) for e in edges) == [
        ("xcpng-host-uuid-h1", "xcpng-vm-uuid-v1"),
        ("xcpng-host-uuid-h1", "xcpng-vm-uuid-v2"),
    ]


def test_a_single_host_adopts_a_vm_with_no_container() -> None:
    vms = {"v": {"uuid": "u", "name_label": "x", "power_state": "Running"}}
    _, edges = _parse_inventory(_hosts(), vms, {})
    assert edges == [{"source": "xcpng-host-uuid-h1", "target": "xcpng-vm-u"}]


@pytest.mark.parametrize("raw, expected", [
    ("xo.lan", ("wss", "xo.lan")),
    ("XO.lan:8443", ("wss", "XO.lan:8443")),
    ("wss://xo.lan/", ("wss", "xo.lan")),
    ("https://xo.lan", ("wss", "xo.lan")),
    ("ws://xo.lan", ("ws", "xo.lan")),
    ("http://xo.lan:80/api", ("ws", "xo.lan:80")),
])
def test_split_xo_host(raw: str, expected: tuple[str, str]) -> None:
    assert split_xo_host(raw) == expected


@pytest.mark.parametrize("host, verify, uri, has_ssl", [
    ("xo.lan", False, "wss://xo.lan/api/", True),
    ("xo.lan", True, "wss://xo.lan/api/", True),
    ("ws://xo.lan", False, "ws://xo.lan/api/", False),
])
def test_the_connection_uses_tls_unless_ws_is_asked_for(host: str, verify: bool, uri: str, has_ssl: bool) -> None:
    with patch.object(xo.websockets, "connect") as connect:
        xo._ws_connect(host, verify)
    assert connect.call_args.args[0] == uri
    assert ("ssl" in connect.call_args.kwargs) is has_ssl


def test_unverified_tls_does_not_check_the_certificate() -> None:
    import ssl

    ctx = xo._make_ssl_context(False)
    assert isinstance(ctx, ssl.SSLContext)
    assert ctx.verify_mode == ssl.CERT_NONE
    assert xo._make_ssl_context(True) is True


async def test_fetch_wraps_transport_errors() -> None:
    with patch.object(xo, "_ws_connect", side_effect=OSError("boom")), pytest.raises(ConnectionError):
        await xo.fetch_xcpng_inventory("xo.lan", "u", "p")


async def test_connection_test_never_raises() -> None:
    with patch.object(xo, "_ws_connect", side_effect=RuntimeError("nope")):
        ok, message = await xo.test_xcpng_connection("xo.lan", "u", "p")
    assert ok is False
    assert message == "XO API connection failed: RuntimeError"
