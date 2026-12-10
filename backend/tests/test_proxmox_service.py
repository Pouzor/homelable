"""Unit tests for the Proxmox VE import service (parsing, props, sanitizer)."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import httpx
import pytest

from app.services import proxmox_service as svc


def test_gb_conversion() -> None:
    assert svc._gb(1024 ** 3) == 1.0
    assert svc._gb(2 * 1024 ** 3) == 2.0
    assert svc._gb(0) is None
    assert svc._gb(None) is None
    assert svc._gb("nope") is None


def test_extract_qemu_ip_skips_loopback() -> None:
    payload = {
        "result": [
            {"name": "lo", "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "127.0.0.1"}]},
            {"name": "eth0", "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "192.168.1.20"}]},
        ]
    }
    assert svc._extract_qemu_ip(payload) == "192.168.1.20"
    assert svc._extract_qemu_ip(None) is None
    assert svc._extract_qemu_ip({"result": []}) is None


def test_extract_qemu_ip_prefers_the_configured_nic() -> None:
    # A guest running k8s/Docker: the agent lists the CNI bridge first, and that
    # address repeats across guests. Pick the interface holding the NIC MAC from
    # /config instead (issue #419).
    payload = {
        "result": [
            {
                "name": "cni0", "hardware-address": "0a:58:0a:2a:00:01",
                "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "10.42.0.1"}],
            },
            {
                "name": "eth0", "hardware-address": "BC:24:11:AA:BB:CC",
                "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "192.168.1.20"}],
            },
        ]
    }
    assert svc._extract_qemu_ip(payload, "bc:24:11:aa:bb:cc") == "192.168.1.20"
    # No MAC known, or none matching: first non-loopback IPv4, as before.
    assert svc._extract_qemu_ip(payload) == "10.42.0.1"
    assert svc._extract_qemu_ip(payload, "de:ad:be:ef:00:00") == "10.42.0.1"


def test_extract_lxc_ip_parses_net0_static() -> None:
    cfg = {"net0": "name=eth0,bridge=vmbr0,ip=192.168.1.30/24,gw=192.168.1.1"}
    assert svc._extract_lxc_ip(cfg) == "192.168.1.30"
    # DHCP → no static IP
    assert svc._extract_lxc_ip({"net0": "name=eth0,bridge=vmbr0,ip=dhcp"}) is None
    assert svc._extract_lxc_ip(None) is None


def test_extract_net_mac_parses_qemu_and_lxc_forms() -> None:
    # qemu: "virtio=<MAC>,bridge=.."
    assert svc._extract_net_mac({"net0": "virtio=BC:24:11:AA:BB:CC,bridge=vmbr0"}) == "bc:24:11:aa:bb:cc"
    # lxc: "..,hwaddr=<MAC>,.."
    assert (
        svc._extract_net_mac({"net0": "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:11:22:33,ip=dhcp"})
        == "bc:24:11:11:22:33"
    )
    # No MAC / missing net0 / None → None
    assert svc._extract_net_mac({"net0": "name=eth0,ip=dhcp"}) is None
    assert svc._extract_net_mac({}) is None
    assert svc._extract_net_mac(None) is None


@pytest.mark.asyncio
async def test_fetch_inventory_captures_guest_mac_from_config() -> None:
    """Guests carry a normalized NIC MAC read agent-free from their config."""
    async def fake_get_json(client, path: str):
        if path == "/nodes":
            return [{"node": "pve1", "status": "online", "maxcpu": 8}]
        if path == "/nodes/pve1/qemu":
            return [{"vmid": 101, "name": "web", "status": "stopped"}]  # stopped: no agent IP
        if path == "/nodes/pve1/lxc":
            return [{"vmid": 200, "name": "db", "status": "running"}]
        if path == "/nodes/pve1/qemu/101/config":
            return {"net0": "virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0"}
        if path == "/nodes/pve1/lxc/200/config":
            return {"net0": "name=eth0,bridge=vmbr0,hwaddr=11:22:33:44:55:66,ip=10.0.0.6/24"}
        return None

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, _ = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    vm = next(n for n in nodes if n["type"] == "vm")
    assert vm["mac"] == "aa:bb:cc:dd:ee:ff"  # captured even though VM is stopped (no IP)
    assert vm["ip"] is None
    ct = next(n for n in nodes if n["type"] == "lxc")
    assert ct["mac"] == "11:22:33:44:55:66"
    assert ct["ip"] == "10.0.0.6"


def test_extract_lxc_live_net_prefers_net0_mac() -> None:
    payload = [
        {"name": "lo", "hwaddr": "00:00:00:00:00:00", "inet": "127.0.0.1/8"},
        {"name": "docker0", "hwaddr": "02:42:AA:BB:CC:DD", "inet": "172.17.0.1/16"},
        {"name": "eth0", "hwaddr": "BC:24:11:A1:7C:4F", "inet": "192.168.0.192/24"},
    ]
    # net0 MAC known → that interface wins over an earlier Docker bridge.
    assert svc._extract_lxc_live_net(payload, "bc:24:11:a1:7c:4f") == (
        "192.168.0.192",
        "bc:24:11:a1:7c:4f",
    )
    # No MAC known (net0 without hwaddr) → docker0 is skipped, eth0 wins.
    assert svc._extract_lxc_live_net(payload) == ("192.168.0.192", "bc:24:11:a1:7c:4f")


def test_extract_lxc_live_net_fallback_skips_bridges_and_link_local() -> None:
    """PR #675 review: with no net0 MAC, a Docker / k8s / VPN interface listed
    first must not become the container's IP (172.17.0.1 repeats across guests)."""
    payload = [
        {"name": "lo", "inet": "127.0.0.1/8"},
        {"name": "docker0", "hwaddr": "02:42:00:00:00:01", "inet": "172.17.0.1/16"},
        {"name": "br-1a2b3c", "hwaddr": "02:42:00:00:00:02", "inet": "172.18.0.1/16"},
        {"name": "veth9f1", "hwaddr": "02:42:00:00:00:03", "inet": "172.19.0.1/16"},
        {"name": "cni0", "hwaddr": "02:42:00:00:00:04", "inet": "10.42.0.1/24"},
        {"name": "tailscale0", "inet": "100.64.0.5/32"},
        {"name": "eth9", "hwaddr": "bc:24:11:00:00:09", "inet": "169.254.10.1/16"},
        {"name": "eth0", "hwaddr": "bc:24:11:00:00:01", "inet": "172.20.5.10/24"},
    ]
    # A real LAN in 172.16.0.0/12 is still accepted — only the interface name
    # marks a bridge, never the address range.
    assert svc._extract_lxc_live_net(payload) == ("172.20.5.10", "bc:24:11:00:00:01")
    # Only bridges → nothing rather than a shared bridge address.
    assert svc._extract_lxc_live_net(payload[:6]) == (None, None)


def test_extract_lxc_live_net_reporter_example_net0_without_hwaddr() -> None:
    """#644: net0 has no hwaddr, ip=dhcp on both NICs — eth0 IP and MAC come live."""
    payload = [
        {"name": "lo", "hwaddr": "00:00:00:00:00:00", "inet": "127.0.0.1/8", "inet6": "::1/128"},
        {"name": "eth0", "hwaddr": "bc:24:11:a1:7c:4f", "inet": "192.168.0.192/24"},
        {"name": "eth1", "hwaddr": "bc:24:11:fb:5e:98", "inet": "192.168.101.5/24"},
    ]
    assert svc._extract_lxc_live_net(payload) == ("192.168.0.192", "bc:24:11:a1:7c:4f")


def test_extract_lxc_live_net_handles_junk() -> None:
    assert svc._extract_lxc_live_net(None) == (None, None)
    assert svc._extract_lxc_live_net({"data": []}) == (None, None)
    assert svc._extract_lxc_live_net([]) == (None, None)
    # No inet / IPv6 only / loopback only / garbage → nothing.
    assert svc._extract_lxc_live_net(
        [
            "nope",
            {"name": "eth0", "hwaddr": "bc:24:11:00:00:01"},
            {"name": "eth1", "inet6": "fe80::1/64"},
            {"name": "lo", "inet": "127.0.0.1/8"},
            {"name": "eth2", "inet": "not-an-ip"},
        ]
    ) == (None, None)
    # Matching MAC listed with no IPv4 yet → no IP (caller keeps the static
    # one), never another interface's address.
    assert svc._extract_lxc_live_net(
        [
            {"name": "docker0", "hwaddr": "02:42:00:00:00:01", "inet": "172.17.0.1/16"},
            {"name": "eth0", "hwaddr": "bc:24:11:00:00:01"},
            {"name": "eth1", "hwaddr": "bc:24:11:00:00:02", "inet": "10.0.0.9/24"},
        ],
        "bc:24:11:00:00:01",
    ) == (None, "bc:24:11:00:00:01")
    # net0 MAC not listed at all → the no-MAC fallback applies.
    assert svc._extract_lxc_live_net(
        [{"name": "eth1", "hwaddr": "bc:24:11:00:00:02", "inet": "10.0.0.9/24"}],
        "bc:24:11:00:00:01",
    ) == ("10.0.0.9", "bc:24:11:00:00:02")


@pytest.mark.asyncio
async def test_fetch_inventory_lxc_link_down_keeps_static_ip() -> None:
    """PR #675 review: a running static container whose eth0 has no IPv4 yet
    keeps its config IP instead of taking a Docker bridge address."""
    async def fake_get_json(client, path: str):
        if path == "/nodes":
            return [{"node": "pve1", "status": "online"}]
        if path == "/nodes/pve1/qemu":
            return []
        if path == "/nodes/pve1/lxc":
            return [{"vmid": 200, "name": "ct", "status": "running"}]
        if path == "/nodes/pve1/lxc/200/config":
            return {"net0": "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:11:22:33,ip=10.0.0.6/24"}
        if path == "/nodes/pve1/lxc/200/interfaces":
            return [
                {"name": "docker0", "hwaddr": "02:42:00:00:00:01", "inet": "172.17.0.1/16"},
                {"name": "eth0", "hwaddr": "bc:24:11:11:22:33"},
            ]
        return None

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, _ = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    ct = next(n for n in nodes if n["type"] == "lxc")
    assert ct["ip"] == "10.0.0.6"
    assert ct["mac"] == "bc:24:11:11:22:33"


@pytest.mark.asyncio
async def test_fetch_inventory_running_dhcp_lxc_gets_live_ip() -> None:
    """#644: a running ip=dhcp container takes its IP from /lxc/{vmid}/interfaces;
    a stopped one is not queried and keeps the static config fallback."""
    calls: list[str] = []

    async def fake_get_json(client, path: str):
        calls.append(path)
        if path == "/nodes":
            return [{"node": "pve1", "status": "online"}]
        if path == "/nodes/pve1/qemu":
            return []
        if path == "/nodes/pve1/lxc":
            return [
                {"vmid": 200, "name": "dhcp-ct", "status": "running"},
                {"vmid": 201, "name": "stopped-ct", "status": "stopped"},
            ]
        if path == "/nodes/pve1/lxc/200/config":
            return {
                "net0": "name=eth0,bridge=vmbr0,ip=dhcp",
                "net1": "name=eth1,bridge=vmbr1,ip=dhcp,hwaddr=bc:24:11:fb:5e:98",
            }
        if path == "/nodes/pve1/lxc/200/interfaces":
            return [
                {"name": "lo", "hwaddr": "00:00:00:00:00:00", "inet": "127.0.0.1/8"},
                {"name": "eth0", "hwaddr": "bc:24:11:a1:7c:4f", "inet": "192.168.0.192/24"},
                {"name": "eth1", "hwaddr": "bc:24:11:fb:5e:98", "inet": "192.168.101.5/24"},
            ]
        if path == "/nodes/pve1/lxc/201/config":
            return {"net0": "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=10.0.0.7/24"}
        return None

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, _ = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    running = next(n for n in nodes if n.get("vmid") == 200)
    assert running["ip"] == "192.168.0.192"
    assert running["mac"] == "bc:24:11:a1:7c:4f"
    stopped = next(n for n in nodes if n.get("vmid") == 201)
    assert stopped["ip"] == "10.0.0.7"
    assert stopped["mac"] == "bc:24:11:00:00:01"
    assert "/nodes/pve1/lxc/201/interfaces" not in calls


@pytest.mark.asyncio
async def test_fetch_inventory_lxc_interfaces_error_keeps_config_values() -> None:
    """A PVE too old for /interfaces (or a refused call) keeps the static config IP + MAC."""
    async def fake_get_json(client, path: str):
        if path == "/nodes":
            return [{"node": "pve1", "status": "online"}]
        if path == "/nodes/pve1/qemu":
            return []
        if path == "/nodes/pve1/lxc":
            return [{"vmid": 200, "name": "ct", "status": "running"}]
        if path == "/nodes/pve1/lxc/200/config":
            return {"net0": "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:11:22:33,ip=10.0.0.6/24"}
        if path == "/nodes/pve1/lxc/200/interfaces":
            raise httpx.HTTPStatusError(
                "not implemented",
                request=httpx.Request("GET", "https://h/api2/json" + path),
                response=httpx.Response(501),
            )
        return None

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, _ = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    ct = next(n for n in nodes if n["type"] == "lxc")
    assert ct["ip"] == "10.0.0.6"
    assert ct["mac"] == "bc:24:11:11:22:33"


@pytest.mark.asyncio
async def test_fetch_inventory_lxc_live_ip_overrides_stale_static() -> None:
    """When both exist, the live address wins — the config can lag a change."""
    async def fake_get_json(client, path: str):
        if path == "/nodes":
            return [{"node": "pve1", "status": "online"}]
        if path == "/nodes/pve1/qemu":
            return []
        if path == "/nodes/pve1/lxc":
            return [{"vmid": 200, "name": "ct", "status": "running"}]
        if path == "/nodes/pve1/lxc/200/config":
            return {"net0": "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:11:22:33,ip=10.0.0.6/24"}
        if path == "/nodes/pve1/lxc/200/interfaces":
            return [{"name": "eth0", "hwaddr": "bc:24:11:11:22:33", "inet": "10.0.0.60/24"}]
        return None

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, _ = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    ct = next(n for n in nodes if n["type"] == "lxc")
    assert ct["ip"] == "10.0.0.60"
    assert ct["mac"] == "bc:24:11:11:22:33"


def test_host_and_guest_node_mapping() -> None:
    host = svc._host_node({"node": "pve1", "status": "online", "maxcpu": 8, "maxmem": 16 * 1024 ** 3, "maxdisk": 500 * 1024 ** 3})
    assert host["type"] == "proxmox"
    assert host["ieee_address"] == "pve-node-pve1"
    assert host["cpu_count"] == 8
    assert host["ram_gb"] == 16.0
    assert host["status"] == "online"
    assert host["parent_ieee"] is None

    vm = svc._guest_node({"vmid": 101, "name": "web", "status": "running", "maxcpu": 2, "maxmem": 2 * 1024 ** 3, "maxdisk": 32 * 1024 ** 3}, "pve1", "qemu", "10.0.0.5")
    assert vm["type"] == "vm"
    assert vm["ieee_address"] == "pve-pve1-101"
    assert vm["ip"] == "10.0.0.5"
    assert vm["status"] == "online"
    assert vm["parent_ieee"] == "pve-node-pve1"

    ct = svc._guest_node({"vmid": 200, "name": "db", "status": "stopped"}, "pve1", "lxc", None)
    assert ct["type"] == "lxc"
    assert ct["status"] == "offline"


def test_build_properties_includes_specs() -> None:
    node = {"vmid": 101, "model": "QEMU", "cpu_count": 4, "ram_gb": 8.0, "disk_gb": 40.0}
    props = svc.build_proxmox_properties(node)
    keys = {p["key"] for p in props}
    assert {"VMID", "CPU Cores", "RAM", "Disk", "Source"} <= keys
    assert all(p["visible"] is False for p in props)


def test_parse_inventory_builds_host_guest_edges() -> None:
    hosts = [{"node": "pve1", "status": "online", "maxcpu": 4}]
    guests = {"pve1": [svc._guest_node({"vmid": 101, "name": "web", "status": "running"}, "pve1", "qemu", None)]}
    nodes, edges = svc._parse_inventory(hosts, guests)
    assert len(nodes) == 2
    assert edges == [{"source": "pve-node-pve1", "target": "pve-pve1-101"}]


def test_build_cluster_links_chains_hosts() -> None:
    nodes = [
        svc._host_node({"node": "pve-a", "status": "online"}),
        svc._guest_node({"vmid": 101, "status": "running"}, "pve-a", "qemu", None),
        svc._host_node({"node": "pve-b", "status": "online"}),
        svc._host_node({"node": "pve-c", "status": "online"}),
    ]
    pairs = svc.build_proxmox_cluster_links(nodes)
    assert pairs == [("pve-node-pve-a", "pve-node-pve-b"), ("pve-node-pve-b", "pve-node-pve-c")]


def test_build_cluster_links_single_host_is_not_a_cluster() -> None:
    nodes = [svc._host_node({"node": "pve-a", "status": "online"})]
    assert svc.build_proxmox_cluster_links(nodes) == []
    # Guests alone never form a cluster.
    guest = svc._guest_node({"vmid": 1, "status": "running"}, "pve-a", "qemu", None)
    assert svc.build_proxmox_cluster_links([guest]) == []


def test_sanitize_error_hides_credentials() -> None:
    exc = httpx.HTTPStatusError(
        "boom", request=httpx.Request("GET", "https://h/api2/json"),
        response=httpx.Response(401),
    )
    msg = svc._sanitize_proxmox_error(exc)
    assert "token" not in msg.lower() or "check the api token" in msg.lower()
    assert "Authentication failed" in msg


@pytest.mark.asyncio
async def test_fetch_inventory_happy_path() -> None:
    async def fake_get_json(client, path: str):
        if path == "/nodes":
            return [{"node": "pve1", "status": "online", "maxcpu": 8, "maxmem": 16 * 1024 ** 3}]
        if path == "/nodes/pve1/qemu":
            return [{"vmid": 101, "name": "web", "status": "running", "maxmem": 2 * 1024 ** 3}]
        if path == "/nodes/pve1/lxc":
            return [{"vmid": 200, "name": "db", "status": "stopped"}]
        if path.endswith("/agent/network-get-interfaces"):
            return {"result": [{"name": "eth0", "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "10.0.0.5"}]}]}
        if path.endswith("/config"):
            return {"net0": "name=eth0,ip=10.0.0.6/24"}
        return None

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, edges = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    by_type = {n["type"] for n in nodes}
    assert by_type == {"proxmox", "vm", "lxc"}
    vm = next(n for n in nodes if n["type"] == "vm")
    assert vm["ip"] == "10.0.0.5"
    ct = next(n for n in nodes if n["type"] == "lxc")
    assert ct["ip"] == "10.0.0.6"
    assert len(edges) == 2


@pytest.mark.asyncio
async def test_test_connection_returns_message() -> None:
    async def fake_get_json(client, path: str):
        if path == "/access/permissions":
            return {"/": {"VM.Audit": 1}}  # token has an ACL
        return {"version": "8.2.2"}

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        ok, msg = await svc.test_proxmox_connection("h", 8006, "u@pam!t", "sec")
    assert ok is True
    assert "8.2.2" in msg
    assert "warning" not in msg.lower()


@pytest.mark.asyncio
async def test_test_connection_warns_when_token_has_no_permissions() -> None:
    async def fake_get_json(client, path: str):
        if path == "/access/permissions":
            return {}  # privilege-separated token with no effective ACL
        return {"version": "8.4.19"}

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        ok, msg = await svc.test_proxmox_connection("h", 8006, "u@pam!t", "sec")
    # Auth still succeeds; the message flags the permission gap.
    assert ok is True
    assert "8.4.19" in msg
    assert "PVEAuditor" in msg


@pytest.mark.asyncio
async def test_token_has_permissions_treats_empty_as_no_perms() -> None:
    async def fake_get_json(client, path: str):
        return {}

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        assert await svc._token_has_permissions(object()) is False


@pytest.mark.asyncio
async def test_token_has_permissions_assumes_ok_on_error() -> None:
    async def boom(client, path: str):
        raise httpx.ConnectError("nope")

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=boom)):
        # Never block a valid import on a permissions-probe failure.
        assert await svc._token_has_permissions(object()) is True


def _status_error(code: int) -> httpx.HTTPStatusError:
    request = httpx.Request("GET", "https://h/api2/json")
    return httpx.HTTPStatusError("boom", request=request, response=httpx.Response(code, request=request))


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        (_status_error(403), "Authentication failed — check the API token and its permissions"),
        (_status_error(404), "Proxmox API path not found — is this a Proxmox VE host?"),
        (_status_error(500), "Proxmox API returned HTTP 500"),
        (httpx.ConnectError("[Errno -2] Name or service not known"), "Proxmox host could not be resolved"),
        (httpx.ConnectError("[Errno 111] Connection refused"), "Connection refused by Proxmox host"),
        (
            httpx.ConnectError("[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed"),
            "TLS verification failed — enable 'skip TLS verify' for self-signed certs",
        ),
        (httpx.ReadTimeout("timed out"), "Connection to Proxmox host timed out"),
        (RuntimeError("PVEAPIToken=root@pam!t=supersecret rejected"), "Proxmox connection failed"),
    ],
)
def test_sanitize_error_maps_each_failure_to_a_safe_message(exc: BaseException, expected: str) -> None:
    msg = svc._sanitize_proxmox_error(exc)
    assert msg == expected
    assert "supersecret" not in msg


@pytest.mark.asyncio
async def test_get_json_returns_the_data_envelope() -> None:
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json={"data": [{"node": "pve1"}]}))
    async with httpx.AsyncClient(transport=transport, base_url="https://h") as client:
        assert await svc._get_json(client, "/nodes") == [{"node": "pve1"}]


@pytest.mark.asyncio
async def test_get_json_raises_on_an_error_status() -> None:
    transport = httpx.MockTransport(lambda request: httpx.Response(401))
    async with httpx.AsyncClient(transport=transport, base_url="https://h") as client:
        with pytest.raises(httpx.HTTPStatusError):
            await svc._get_json(client, "/nodes")


@pytest.mark.asyncio
async def test_fetch_inventory_rejects_a_malformed_nodes_response() -> None:
    with patch.object(svc, "_get_json", new=AsyncMock(return_value={"not": "a list"})), \
            pytest.raises(ValueError, match="Malformed /nodes response"):
        await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")


@pytest.mark.asyncio
async def test_fetch_inventory_wraps_http_errors_in_a_sanitized_connection_error() -> None:
    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=_status_error(401))), \
            pytest.raises(ConnectionError, match="Authentication failed"):
        await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")


@pytest.mark.asyncio
async def test_fetch_inventory_keeps_offline_hosts_without_querying_their_guests() -> None:
    calls: list[str] = []

    async def fake_get_json(client, path: str):
        calls.append(path)
        if path == "/nodes":
            return [{"node": "pve1", "status": "offline"}, {"status": "online"}]
        return []

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, edges = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    assert calls == ["/nodes"]
    assert [n["type"] for n in nodes] == ["proxmox"]
    assert edges == []


@pytest.mark.asyncio
async def test_fetch_inventory_survives_a_failed_guest_list() -> None:
    async def fake_get_json(client, path: str):
        if path == "/nodes":
            return [{"node": "pve1", "status": "online"}]
        if path == "/nodes/pve1/qemu":
            raise _status_error(403)
        if path == "/nodes/pve1/lxc":
            return [{"vmid": 200, "name": "db", "status": "stopped"}, {"name": "no-vmid"}]
        if path == "/nodes/pve1/lxc/200/config":
            return {"net0": "name=eth0,ip=10.0.0.6/24"}
        return None

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, _ = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    guests = [n for n in nodes if n["type"] != "proxmox"]
    assert [(g["type"], g["ip"]) for g in guests] == [("lxc", "10.0.0.6")]


@pytest.mark.asyncio
async def test_fetch_inventory_ignores_a_non_list_guest_payload() -> None:
    async def fake_get_json(client, path: str):
        if path == "/nodes":
            return [{"node": "pve1", "status": "online"}]
        return {"unexpected": True}

    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=fake_get_json)):
        nodes, _ = await svc.fetch_proxmox_inventory("h", 8006, "u@pam!t", "sec")

    assert [n["type"] for n in nodes] == ["proxmox"]


@pytest.mark.asyncio
async def test_test_connection_reports_a_sanitized_http_failure() -> None:
    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=_status_error(401))):
        ok, msg = await svc.test_proxmox_connection("h", 8006, "u@pam!t", "sec")
    assert ok is False
    assert msg == "Authentication failed — check the API token and its permissions"


@pytest.mark.asyncio
async def test_test_connection_turns_an_unexpected_error_into_a_generic_message() -> None:
    with patch.object(svc, "_get_json", new=AsyncMock(side_effect=RuntimeError("token=supersecret"))):
        ok, msg = await svc.test_proxmox_connection("h", 8006, "u@pam!t", "sec")
    assert ok is False
    assert msg == "Proxmox connection failed"


def test_iface_ipv4_skips_junk_and_non_ipv4_entries() -> None:
    assert svc._iface_ipv4("eth0") is None
    iface = {
        "ip-addresses": [
            "junk",
            {"ip-address-type": "ipv6", "ip-address": "fe80::1"},
            {"ip-address-type": "ipv4", "ip-address": ""},
            {"ip-address-type": "ipv4", "ip-address": "10.0.0.9"},
        ]
    }
    assert svc._iface_ipv4(iface) == "10.0.0.9"
