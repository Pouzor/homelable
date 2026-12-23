"""Network scanner: ARP sweep + nmap service detection + mDNS discovery."""
import asyncio
import ipaddress
import logging
import os
import re
import socket
import subprocess
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.models import InventoryDevice, ScanRun
from app.services.device_merge import distinct_ieees, merge_devices, reconcile_duplicates
from app.services.discovery_sources import add_source
from app.services.fingerprint import fingerprint_ports, suggest_node_type
from app.services.http_probe import probe_open_ports
from app.services.inventory_sync import ip_tokens, merge_services
from app.services.mac_utils import normalize_mac
from app.services.status_broadcast import broadcast_scan_update

logger = logging.getLogger(__name__)


def _normalized_ip(value: str) -> str | None:
    try:
        return str(ipaddress.ip_address(value.strip()))
    except ValueError:
        return None

# Run IDs that have been requested to cancel (thread-safe via lock)
_cancelled_runs: set[str] = set()
_cancelled_lock = threading.Lock()

# Port list for service detection (Phase 2)
_EXTRA_PORTS = (
    "80,443,22,21,23,25,53,110,143,161,162,179,389,445,548,"
    "554,636,873,1883,1880,1935,2020,2375,2376,3000,3001,3306,"
    "3389,4711,4915,5000,5001,5432,5601,5683,5684,5900,5984,"
    "6052,6379,6432,6443,6767,6789,6800,7878,8000,8006,8080,"
    "8081,8086,8088,8090,8096,8112,8123,8200,8291,8428,8443,"
    "8554,8686,8789,8843,8880,8883,8971,8989,9000,9001,9090,"
    "9091,9092,9093,9100,9117,9200,9300,9411,9443,9696,10051,"
    "16686,34567,37777,51413,64738"
)

# nmap -p accepts "N" or "N-M"; user ranges are validated against this.
_PORT_RANGE_RE = re.compile(r"^\d{1,5}(-\d{1,5})?$")


@dataclass
class DeepScanOptions:
    """Per-scan deep-scan settings (None/empty → standard scan, today's behaviour)."""

    http_ranges: list[str] = field(default_factory=list)
    http_probe_enabled: bool = False
    verify_tls: bool = False


def _valid_port_range(spec: str) -> bool:
    if not _PORT_RANGE_RE.match(spec):
        return False
    parts = [int(p) for p in spec.split("-")]
    if any(p < 1 or p > 65535 for p in parts):
        return False
    return len(parts) == 1 or parts[0] <= parts[1]


# Every TCP port, for the per-device deep rescan.
_FULL_PORTS = "1-65535"

# The deep rescan runs in slices: an overrun costs one slice, not every port
# found, and each slice boundary checks for a stop request and the time budget.
_DEEP_CHUNK_SIZE = 8192

# A /16. The ping sweep holds every address of a range in memory at once.
MAX_RANGE_ADDRESSES = 65536


def _parse_port_spec(spec: str) -> list[tuple[int, int]]:
    """Parse ``80``, ``8000-9000`` or a comma list into merged ranges; ``[]`` when invalid."""
    ranges: list[tuple[int, int]] = []
    for token in (t.strip() for t in spec.split(",")):
        if not token or not _valid_port_range(token):
            return []
        parts = [int(p) for p in token.split("-")]
        ranges.append((parts[0], parts[-1]))
    if not ranges:
        return []
    ranges.sort()
    merged = [ranges[0]]
    for start, end in ranges[1:]:
        last_start, last_end = merged[-1]
        if start <= last_end + 1:
            merged[-1] = (last_start, max(last_end, end))
        else:
            merged.append((start, end))
    return merged


def _valid_port_spec(spec: str) -> bool:
    """True when ``spec`` is a usable comma list of ports/ranges."""
    return bool(_parse_port_spec(spec))


def _port_chunks(spec: str, size: int = _DEEP_CHUNK_SIZE) -> list[str]:
    """Pack a port spec into nmap ``-p`` chunks of at most ``size`` ports (``80,443`` is one)."""
    chunks: list[str] = []
    current: list[str] = []
    budget = size
    for start, end in _parse_port_spec(spec):
        cursor = start
        while cursor <= end:
            take = min(budget, end - cursor + 1)
            stop = cursor + take - 1
            current.append(f"{cursor}-{stop}" if stop > cursor else str(cursor))
            budget -= take
            cursor = stop + 1
            if budget == 0:
                chunks.append(",".join(current))
                current = []
                budget = size
    if current:
        chunks.append(",".join(current))
    return chunks


def _deep_port_chunks(size: int = _DEEP_CHUNK_SIZE) -> list[str]:
    """Slice the whole TCP range into nmap ``-p`` specs of ``size`` ports."""
    return _port_chunks(_FULL_PORTS, size)


def _build_port_spec(http_ranges: list[str] | None, full: bool = False) -> str:
    """The default port list plus validated user ranges, or every port when ``full``."""
    if full:
        return _FULL_PORTS
    if not http_ranges:
        return _EXTRA_PORTS
    extra = [r.strip() for r in http_ranges if _valid_port_range(r.strip())]
    if not extra:
        return _EXTRA_PORTS
    return _EXTRA_PORTS + "," + ",".join(extra)

_MDNS_SERVICE_TYPES = [
    "_http._tcp.local.",
    "_shelly._tcp.local.",
    "_esphomelib._tcp.local.",
    "_hap._tcp.local.",        # HomeKit Accessory Protocol
    "_mqtt._tcp.local.",
    "_device-info._tcp.local.",
]

try:
    import nmap
    _NMAP_AVAILABLE = True
except ImportError:
    _NMAP_AVAILABLE = False
    logger.warning("python-nmap not available — scanner will run in mock mode")

try:
    from zeroconf import ServiceStateChange
    from zeroconf.asyncio import AsyncServiceBrowser, AsyncServiceInfo, AsyncZeroconf
    _ZEROCONF_AVAILABLE = True
except ImportError:
    _ZEROCONF_AVAILABLE = False
    logger.warning("zeroconf not available — mDNS discovery disabled")


def request_cancel(run_id: str) -> None:
    """Signal a running scan to stop early."""
    with _cancelled_lock:
        _cancelled_runs.add(run_id)


def _is_cancelled(run_id: str) -> bool:
    with _cancelled_lock:
        return run_id in _cancelled_runs


def _resolve_hostname(ip: str) -> str | None:
    try:
        return socket.gethostbyaddr(ip)[0]
    except (OSError, UnicodeError):
        return None


def _extract_os(nm: object, host: str) -> str | None:
    try:
        osmatch = nm[host].get("osmatch", [])  # type: ignore[index]
        if osmatch:
            return str(osmatch[0]["name"])
    except (KeyError, IndexError, TypeError, AttributeError):
        pass
    return None


def _arp_table_hosts(network: str) -> dict[str, dict[str, Any]]:
    """
    Read the OS ARP cache for recently-seen hosts in the target network.
    Works without root on both Linux (/proc/net/arp) and macOS (arp -a).
    Supplements nmap discovery — catches IoT and devices with all ports filtered.
    """
    try:
        net = ipaddress.ip_network(network, strict=False)
        found: dict[str, dict[str, Any]] = {}

        # Linux: parse /proc/net/arp — present on any Linux kernel (including Docker)
        proc_arp = "/proc/net/arp"
        try:
            with open(proc_arp) as f:
                for line in f.readlines()[1:]:  # skip header row
                    parts = line.split()
                    if len(parts) >= 4:
                        ip, mac = parts[0], parts[3]
                        if mac == "00:00:00:00:00:00":
                            continue
                        try:
                            if ipaddress.ip_address(ip) in net:
                                found[ip] = {
                                    "ip": ip, "mac": mac,
                                    "hostname": _resolve_hostname(ip),
                                    "os": None, "open_ports": [],
                                }
                        except ValueError:
                            pass
            return found
        except FileNotFoundError:
            pass  # Not Linux: try `arp -a`

        # macOS: parse `arp -a` output
        result = subprocess.run(["arp", "-a"], capture_output=True, text=True, timeout=5)
        for line in result.stdout.splitlines():
            m = re.search(r"\((\d+\.\d+\.\d+\.\d+)\)\s+at\s+([0-9a-f:]+)", line)
            if not m:
                continue
            ip, mac = m.group(1), m.group(2)
            if mac in ("(incomplete)", "ff:ff:ff:ff:ff:ff"):
                continue
            try:
                if ipaddress.ip_address(ip) in net:
                    found[ip] = {"ip": ip, "mac": mac, "hostname": _resolve_hostname(ip), "os": None, "open_ports": []}
            except ValueError:
                pass
        return found
    except Exception as exc:
        logger.warning("[Phase 1] ARP cache lookup failed: %s", exc)
        return {}


async def _ping_sweep(target: str, run_id: str | None = None) -> dict[str, dict[str, Any]]:
    """
    Phase 1: Concurrent ICMP ping sweep + ARP cache.
    Pings all IPs in the CIDR in parallel (up to 50 at once, 1s timeout each).
    Supplements with the OS ARP cache to catch devices that block ICMP.
    Works in Docker with CAP_NET_RAW — no nmap, no false positives.
    """
    net = ipaddress.ip_network(target, strict=False)
    all_ips = [str(ip) for ip in net.hosts()]
    logger.info("[Phase 1] Pinging %d hosts in %s ...", len(all_ips), target)

    sem = asyncio.Semaphore(50)

    async def _ping(ip: str) -> str | None:
        async with sem:
            try:
                proc = await asyncio.create_subprocess_exec(
                    "ping", "-c", "1", "-W", "1", ip,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                await proc.wait()
                return ip if proc.returncode == 0 else None
            except OSError:
                return None

    ping_results = await asyncio.gather(*[_ping(ip) for ip in all_ips])
    alive_ips: set[str] = {ip for ip in ping_results if ip is not None}
    logger.info("[Phase 1] %d/%d hosts responded to ping", len(alive_ips), len(all_ips))

    # Cancelled: return nothing so phase 2 never starts.
    if run_id is not None and _is_cancelled(run_id):
        logger.info("[Phase 1] %s — scan cancelled, skipping hostname/ARP enrichment", target)
        return {}

    # ARP cache: hosts that block ICMP, and MACs for the ones that answered.
    arp_cache = await asyncio.to_thread(_arp_table_hosts, target)

    alive: dict[str, dict[str, Any]] = {}

    for ip in alive_ips:
        mac = arp_cache.get(ip, {}).get("mac")
        hostname = await asyncio.to_thread(_resolve_hostname, ip)
        logger.info("[Phase 1] %s  mac=%s  hostname=%s  (ping)", ip, mac or "n/a", hostname or "n/a")
        alive[ip] = {"ip": ip, "mac": mac, "hostname": hostname, "os": None, "open_ports": []}

    for ip, host in arp_cache.items():
        if ip not in alive:
            logger.info(
                "[Phase 1] %s  mac=%s  hostname=%s  (ARP cache only)",
                ip, host.get("mac") or "n/a", host.get("hostname") or "n/a",
            )
            alive[ip] = host

    return alive


def _nmap_scan_single(
    host_dict: dict[str, Any], port_spec: str = _EXTRA_PORTS, bounded: bool = False
) -> dict[str, Any]:
    """Phase 2 for one IP (blocking, run in a thread): ``host_dict`` plus ``open_ports``.

    Pass A finds open ports (authoritative). Pass B runs ``-sV`` on those only,
    under ``--host-timeout``; if it fails the ports are kept without banners.
    """
    raw_ip = host_dict.get("ip")
    if not isinstance(raw_ip, str):
        logger.warning("[Phase 2] refusing invalid single-IP target %r", raw_ip)
        return host_dict
    try:
        ip = str(ipaddress.ip_address(raw_ip))
    except ValueError:
        logger.warning("[Phase 2] refusing invalid single-IP target %r", raw_ip)
        return host_dict
    logger.info("[Phase 2] Scanning %s ...", ip)

    if not _NMAP_AVAILABLE:
        logger.warning("[Phase 2] nmap not available, skipping %s", ip)
        return host_dict

    # -sS needs root; -sT works without it.
    scan_type = "-sS" if os.geteuid() == 0 else "-sT"

    # Pass A. No --host-timeout: on timeout nmap discards every port it found;
    # the caller bounds runtime by slicing instead. ``bounded`` (deep rescan)
    # drops retries, which halves the time against a host that drops packets.
    discovery_args = f"{scan_type} --open -T4 -Pn -p {port_spec}"
    if bounded:
        discovery_args += " --max-retries 0 --min-rate 2000"
    logger.debug("[Phase 2] %s discovery args: %s", ip, discovery_args)
    nm_disc = nmap.PortScanner()
    try:
        nm_disc.scan(hosts=ip, arguments=discovery_args)
    except Exception as exc:
        logger.warning("[Phase 2] nmap discovery FAILED for %s (%s: %s) — skipping port scan",
                       ip, type(exc).__name__, exc)
        return host_dict

    if ip not in nm_disc.all_hosts():
        logger.info("[Phase 2] %s — no open ports found (all closed/filtered or nmap had no results)", ip)
        return host_dict

    open_ports = []
    for proto in nm_disc[ip].all_protocols():
        for port, info in nm_disc[ip][proto].items():
            if info["state"] == "open":
                open_ports.append({"port": port, "protocol": proto, "banner": ""})

    if not open_ports:
        logger.info("[Phase 2] %s — 0 open ports detected", ip)
        host_dict["open_ports"] = []
        if not host_dict["mac"]:
            host_dict["mac"] = nm_disc[ip].get("addresses", {}).get("mac")
        return host_dict

    # Pass B: version detection, best-effort.
    port_list = ",".join(str(p["port"]) for p in open_ports)
    timeout = settings.scanner_version_host_timeout
    version_args = f"{scan_type} -sV -T4 -Pn --host-timeout {timeout}s -p {port_list}"
    logger.debug("[Phase 2] %s version args: %s", ip, version_args)
    nm_ver = nmap.PortScanner()
    banners: dict[tuple[str, int], str] = {}
    ver_os = None
    ver_mac = None
    try:
        nm_ver.scan(hosts=ip, arguments=version_args)
        if ip in nm_ver.all_hosts():
            for proto in nm_ver[ip].all_protocols():
                for port, info in nm_ver[ip][proto].items():
                    banner = (info.get("product", "") + " " + info.get("version", "")).strip()
                    if banner:
                        banners[(proto, port)] = banner
            ver_os = _extract_os(nm_ver, ip)
            ver_mac = nm_ver[ip].get("addresses", {}).get("mac")
        else:
            logger.info("[Phase 2] %s — version detection returned no results, keeping %d port(s) without banners",
                        ip, len(open_ports))
    except Exception as exc:
        logger.info("[Phase 2] %s — version detection failed (%s: %s), keeping %d port(s) without banners",
                    ip, type(exc).__name__, exc, len(open_ports))

    for p in open_ports:
        p["banner"] = banners.get((p["protocol"], p["port"]), "")

    port_summary = ", ".join(
        f"{p['port']}/{p['protocol']} ({p['banner'] or 'unknown'})" for p in open_ports
    )
    logger.info("[Phase 2] %s — %d open port(s): %s", ip, len(open_ports), port_summary)

    host_dict["open_ports"] = open_ports
    if not host_dict["mac"]:
        host_dict["mac"] = ver_mac or nm_disc[ip].get("addresses", {}).get("mac")
    host_dict["os"] = ver_os
    return host_dict


async def _nmap_port_scan(
    alive: dict[str, dict[str, Any]], port_spec: str = _EXTRA_PORTS,
    run_id: str | None = None,
) -> list[dict[str, Any]]:
    """Phase 2 for every alive host, one thread per host, 10 at a time."""
    if not alive:
        return []

    logger.info("[Phase 2] Starting per-IP port scan for %d host(s)", len(alive))
    semaphore = asyncio.Semaphore(10)

    async def _scan_with_sem(host_dict: dict[str, Any]) -> dict[str, Any]:
        async with semaphore:
            # Cancelled: hosts still queued return unscanned so the stop is quick.
            if run_id is not None and _is_cancelled(run_id):
                return host_dict
            return await asyncio.to_thread(_nmap_scan_single, host_dict, port_spec)

    raw = await asyncio.gather(*[_scan_with_sem(h) for h in alive.values()], return_exceptions=True)
    results = []
    for item in raw:
        if isinstance(item, BaseException):
            logger.warning("[Phase 2] Unexpected error in gather: %s", item)
        else:
            results.append(item)
    logger.info("[Phase 2] Completed — %d/%d host(s) scanned", len(results), len(alive))
    return results


async def _nmap_scan(
    target: str, port_spec: str = _EXTRA_PORTS, run_id: str | None = None
) -> list[dict[str, Any]]:
    """Ping sweep, then nmap on alive hosts. ``run_id`` lets both phases see a stop request."""
    logger.info("[Scan] Starting scan for %s — nmap available: %s", target, _NMAP_AVAILABLE)
    if run_id is not None and _is_cancelled(run_id):
        logger.info("[Scan] %s — cancelled before start, skipping", target)
        return []
    if not _NMAP_AVAILABLE:
        logger.warning("[Scan] nmap not available — returning mock data")
        return _mock_scan(target)
    try:
        alive = await _ping_sweep(target, run_id=run_id)
        logger.info("[Phase 1] Found %d alive host(s) in %s: %s",
                    len(alive), target, ", ".join(sorted(alive.keys())))
    except Exception as exc:
        logger.error("Phase 1 ping sweep failed: %s", exc)
        raise RuntimeError(str(exc)) from exc
    return await _nmap_port_scan(alive, port_spec, run_id=run_id)


async def _mdns_discover(timeout: float = 4.0) -> list[dict[str, Any]]:
    """Passive mDNS sweep for ``timeout`` seconds (Shelly, ESPHome, HomeKit…)."""
    if not _ZEROCONF_AVAILABLE:
        return []

    import ipaddress

    found_services: list[tuple[str, str]] = []

    def _on_change(
        zeroconf: Any,
        service_type: str,
        name: str,
        state_change: Any,
    ) -> None:
        if state_change == ServiceStateChange.Added:
            found_services.append((service_type, name))

    discovered: dict[str, dict[str, Any]] = {}

    try:
        async with AsyncZeroconf() as azc:
            browser = AsyncServiceBrowser(
                azc.zeroconf, _MDNS_SERVICE_TYPES, handlers=[_on_change]
            )
            await asyncio.sleep(timeout)
            await browser.async_cancel()

            for service_type, name in found_services:
                try:
                    info = AsyncServiceInfo(service_type, name)
                    await info.async_request(azc.zeroconf, 3000)
                    if not info.addresses:
                        continue
                    ip = str(ipaddress.IPv4Address(info.addresses[0]))
                    if ip in discovered:
                        continue
                    discovered[ip] = {
                        "ip": ip,
                        # Drop the root dot: "shelly1.local." → "shelly1.local".
                        "hostname": (info.server or "").rstrip(".") or None,
                        "mac": None,
                        "os": None,
                        "open_ports": (
                            [{"port": info.port, "protocol": "tcp", "banner": ""}]
                            if info.port else []
                        ),
                    }
                except Exception as exc:
                    logger.debug("mDNS resolution failed for %s: %s", name, exc)
    except Exception as exc:
        logger.warning("mDNS discovery error: %s", exc)

    logger.info("mDNS discovery found %d device(s)", len(discovered))
    return list(discovered.values())


def _mock_scan(target: str) -> list[dict[str, Any]]:
    """Return fake results for dev/test environments without nmap."""
    return [
        {
            "ip": "192.168.1.99",
            "hostname": "unknown-device.lan",
            "mac": "AA:BB:CC:DD:EE:FF",
            "os": None,
            "open_ports": [
                {"port": 80, "protocol": "tcp", "banner": "nginx"},
                {"port": 22, "protocol": "tcp", "banner": "OpenSSH 9.0"},
            ],
        }
    ]


def _group_by_shared_ip(rows: list[InventoryDevice]) -> list[list[InventoryDevice]]:
    """Group rows sharing at least one address, transitively; input order is kept per group."""
    # Union-find over row indices, keyed by the addresses they carry.
    parent = list(range(len(rows)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    owner: dict[str, int] = {}
    for i, row in enumerate(rows):
        for tok in ip_tokens(row.ip):
            first = owner.setdefault(tok, i)
            root_a, root_b = find(first), find(i)
            if root_a != root_b:
                parent[max(root_a, root_b)] = min(root_a, root_b)

    groups: dict[int, list[InventoryDevice]] = {}
    for i, row in enumerate(rows):
        groups.setdefault(find(i), []).append(row)
    return list(groups.values())


def _collapse_targets(
    group: list[InventoryDevice],
) -> tuple[InventoryDevice, list[InventoryDevice]]:
    """The row a duplicate group folds into, and the rows that may fold into it.

    The approved row wins. With two approved rows, only pending ones collapse:
    a background scan must not decide which canvas-linked device loses its links.
    A group with two distinct IEEEs is two devices and is left alone.
    """
    approved = [row for row in group if row.status == "approved"]
    keep = approved[0] if approved else group[0]
    if len(distinct_ieees(group)) > 1:
        logger.info(
            "Inventory collapse: leaving %d row(s) sharing an address alone — "
            "their IEEE says they are different devices (%s)",
            len(group), ", ".join(row.id for row in group),
        )
        return keep, []
    if len(approved) > 1:
        dups = [row for row in group if row.status != "approved"]
    else:
        dups = [row for row in group if row is not keep]
    return keep, _mac_compatible(keep, dups)


def _mac_compatible(
    keep: InventoryDevice, dups: list[InventoryDevice],
) -> list[InventoryDevice]:
    """The ``dups`` that may fold into ``keep``: two known, different MACs are two devices on one DHCP lease."""
    claimed = normalize_mac(keep.mac)
    mergeable = []
    for dup in dups:
        dup_mac = normalize_mac(dup.mac)
        if dup_mac and claimed and dup_mac != claimed:
            continue
        claimed = claimed or dup_mac
        mergeable.append(dup)
    return mergeable


async def _dedupe_pending_by_ip(db: AsyncSession) -> int:
    """Collapse non-hidden rows sharing an address into one (approved, else oldest). Returns the count removed."""
    rows = (await db.execute(
        select(InventoryDevice)
        .where(InventoryDevice.status != "hidden", InventoryDevice.ip.isnot(None))
        .order_by(InventoryDevice.discovered_at)
    )).scalars().all()

    deleted = 0
    for group in _group_by_shared_ip(list(rows)):
        if len(group) < 2:
            continue
        keep, dups = _collapse_targets(group)
        if dups:
            # Merge, not delete: whatever drew the duplicate follows it into `keep`.
            await merge_devices(db, keep, dups)
            deleted += len(dups)
    if deleted:
        await db.commit()
    return deleted


async def fill_missing_hostname(db: AsyncSession, ip: str, hostname: str | None) -> bool:
    """Give a nameless, non-hidden row at ``ip`` the mDNS hostname (no PTR records). Does not commit."""
    if not hostname:
        return False
    candidates = (await db.execute(
        select(InventoryDevice).where(
            InventoryDevice.ip.contains(ip),
            InventoryDevice.status != "hidden",
        )
    )).scalars().all()
    changed = False
    for row in candidates:
        # `contains` only narrows: "10.0.0.4" is a substring of "10.0.0.40".
        if ip in ip_tokens(row.ip) and not row.hostname:
            row.hostname = hostname
            changed = True
    return changed


async def process_host(
    db: AsyncSession,
    host: dict[str, Any],
    *,
    hidden_ips: set[str],
    deep_scan: DeepScanOptions,
    discovery_source: str = "arp",
) -> str:
    """Fold one scanned host into ``device_inventory`` and commit: ``"skipped"``, ``"created"`` or ``"updated"``."""
    ip = host["ip"]

    if ip in hidden_ips:
        logger.debug("Skipping %s — hidden by user", ip)
        return "skipped"

    open_ports = host["open_ports"]
    # HTTP probe: title/header signals confirm services on custom ports.
    if deep_scan.http_probe_enabled and open_ports:
        open_ports = await probe_open_ports(
            ip, open_ports, verify_tls=deep_scan.verify_tls
        )

    norm_mac = normalize_mac(host.get("mac"))
    services = fingerprint_ports(open_ports)
    suggested_type = suggest_node_type(open_ports, norm_mac)

    # One row per device: match by IP (per token) or MAC, pending or approved.
    # `contains` only narrows — "10.0.0.4" is a substring of "10.0.0.40".
    match_cond = [InventoryDevice.ip.contains(ip)]
    if norm_mac:
        match_cond.append(InventoryDevice.mac == norm_mac)
    candidates = (await db.execute(
        select(InventoryDevice)
        .where(or_(*match_cond), InventoryDevice.status != "hidden")
        .order_by(InventoryDevice.discovered_at)
    )).scalars().all()
    existing_rows = [
        row for row in candidates
        # Normalize the stored side too: older rows lack zero-padding ("2:c4:…").
        if (norm_mac is not None and normalize_mac(row.mac) == norm_mac)
        or (
            ip in ip_tokens(row.ip)
            # A reused DHCP lease: an IP match never claims a row with another MAC.
            and (not row.mac or norm_mac is None)
        )
    ]

    if existing_rows:
        keep, dups = _collapse_targets(existing_rows)
        # Merge, not delete: foreign keys are off, so references must be re-pointed.
        if dups:
            await merge_devices(db, keep, dups)
        keep.ip = keep.ip or ip  # fill an IP a Proxmox import lacked
        keep.mac = norm_mac or keep.mac
        keep.hostname = host.get("hostname") or keep.hostname
        keep.os = host.get("os") or keep.os
        # Union, never replace: the row is the only copy of hand-added services.
        keep.services = merge_services(keep.services, services, discovered=True)
        # The importer's vm/lxc/container type beats the scan's guess.
        if not (keep.ieee_address or "").startswith(("pve-", "unraid-")):
            keep.suggested_type = suggested_type
        keep.discovery_sources = add_source(keep.discovery_sources, discovery_source)
        keep.last_scan = datetime.now(timezone.utc)
        outcome = "updated"
    else:
        db.add(InventoryDevice(
            ip=ip,
            mac=norm_mac,
            hostname=host.get("hostname"),
            os=host.get("os"),
            services=services,
            suggested_type=suggested_type,
            status="pending",
            discovery_source=discovery_source,
            discovery_sources=[discovery_source],
            last_scan=datetime.now(timezone.utc),
        ))
        outcome = "created"

    await db.commit()
    return outcome


async def run_scan(
    ranges: list[str],
    db: AsyncSession,
    run_id: str,
    deep_scan: DeepScanOptions | None = None,
) -> None:
    """Execute scan for given CIDR ranges and populate device_inventory."""
    deep_scan = deep_scan or DeepScanOptions()
    port_spec = _build_port_spec(deep_scan.http_ranges)

    devices_found = 0
    mdns_task: asyncio.Task[list[dict[str, Any]]] | None = None
    try:
        for r in ranges:
            try:
                net = ipaddress.ip_network(r, strict=False)
            except ValueError:
                raise ValueError(f"Invalid CIDR range: {r!r}") from None
            if net.num_addresses > MAX_RANGE_ADDRESSES:
                raise ValueError(f"CIDR range too large (max {MAX_RANGE_ADDRESSES} addresses): {r!r}")

        # Hidden addresses, fetched once.
        hidden_ips_result = await db.execute(
            select(InventoryDevice.ip).where(InventoryDevice.status == "hidden")
        )
        hidden_ips: set[str] = {
            tok for row in hidden_ips_result.fetchall() for tok in ip_tokens(row[0])
        }

        # Also collapses duplicates of devices this run will not see (offline).
        await _dedupe_pending_by_ip(db)

        mdns_task = asyncio.create_task(_mdns_discover())

        nmap_ips: set[str] = set()

        async def _process_host(host: dict[str, Any], discovery_source: str = "arp") -> None:
            nonlocal devices_found
            outcome = await process_host(
                db,
                host,
                hidden_ips=hidden_ips,
                deep_scan=deep_scan,
                discovery_source=discovery_source,
            )
            if outcome == "skipped":
                return
            if outcome == "created":
                devices_found += 1
            await broadcast_scan_update(run_id=run_id, devices_found=devices_found)

        for cidr in ranges:
            if _is_cancelled(run_id):
                break
            hosts = await _nmap_scan(cidr, port_spec, run_id=run_id)
            for host in hosts:
                if _is_cancelled(run_id):
                    break
                nmap_ips.add(host["ip"])
                await _process_host(host)

        run = await db.get(ScanRun, run_id)
        if run:
            run.devices_found = devices_found
            await db.commit()

        if not _is_cancelled(run_id):
            mdns_hosts = await mdns_task

            named = False
            for host in mdns_hosts:
                if _is_cancelled(run_id):
                    break
                if host["ip"] in nmap_ips:
                    # nmap already has it; mDNS may still supply the name.
                    if host["ip"] not in hidden_ips:
                        named = await fill_missing_hostname(
                            db, host["ip"], host.get("hostname"),
                        ) or named
                    continue
                await _process_host(host, discovery_source="mdns")
            if named:
                await db.commit()
        else:
            mdns_task.cancel()

        # Newly learnt MACs can prove two rows are one device.
        merged = await reconcile_duplicates(db)
        if merged:
            await db.commit()
            logger.info("Scan %s: merged %d duplicate inventory row(s)", run_id, merged)

        run = await db.get(ScanRun, run_id)
        if run:
            run.status = "cancelled" if _is_cancelled(run_id) else "done"
            run.devices_found = devices_found
            run.finished_at = datetime.now(timezone.utc)
            await db.commit()

    except Exception as exc:
        logger.error("Scan failed: %s", exc)
        if mdns_task is not None and not mdns_task.done():
            mdns_task.cancel()
        run = await db.get(ScanRun, run_id)
        if run:
            run.status = "error"
            run.error = str(exc)
            run.finished_at = datetime.now(timezone.utc)
            await db.commit()
    finally:
        with _cancelled_lock:
            _cancelled_runs.discard(run_id)


async def run_device_scan(
    device_id: str,
    db: AsyncSession,
    run_id: str,
    deep_scan: DeepScanOptions | None = None,
    full_ports: bool = True,
    ports: str | None = None,
) -> None:
    """Deep-rescan one known device (phase 2 only, ``-Pn``) and refresh its row.

    ``full_ports`` sweeps all 65535 ports (minutes, cancellable); ``ports``, a
    user spec, wins over it.
    """
    deep_scan = deep_scan or DeepScanOptions()
    port_spec = (
        ports if ports else _build_port_spec(deep_scan.http_ranges, full=full_ports)
    )

    try:
        device = await db.get(InventoryDevice, device_id)
        if device is None or not device.ip:
            raise ValueError("Device has no IP to scan")

        device_ip = next(
            (
                normalized
                for candidate in ip_tokens(device.ip)
                if (normalized := _normalized_ip(candidate)) is not None
            ),
            None,
        )
        if device_ip is None:
            raise ValueError("Device has no valid IP to scan")
        host: dict[str, Any] = {
            "ip": device_ip,
            "mac": device.mac,
            "hostname": device.hostname,
            "os": device.os,
            "open_ports": [],
        }
        # A rescan keeps the device's own source; it is not a network discovery.
        source = device.discovery_source or "arp"

        if ports:
            chunks = _port_chunks(ports)
        elif full_ports:
            chunks = _deep_port_chunks()
        else:
            chunks = [port_spec]
        # Retry-free timing only pays off over thousands of ports.
        total_ports = sum(end - start + 1 for start, end in _parse_port_spec(port_spec))
        bounded = total_ports > _DEEP_CHUNK_SIZE
        deadline = time.monotonic() + settings.scanner_deep_host_timeout
        found: list[dict[str, Any]] = []
        seen: set[tuple[str, int]] = set()
        skipped = 0

        for i, chunk in enumerate(chunks):
            if _is_cancelled(run_id):
                skipped = len(chunks) - i
                break
            if i and time.monotonic() > deadline:
                skipped = len(chunks) - i
                logger.warning(
                    "[Deep scan] %s — budget of %ds spent, %d port range(s) not scanned",
                    host["ip"], settings.scanner_deep_host_timeout, skipped,
                )
                break
            scanned = await asyncio.to_thread(
                _nmap_scan_single, dict(host), chunk, bounded
            )
            for port in scanned.get("open_ports") or []:
                key = (port["protocol"], port["port"])
                if key not in seen:
                    seen.add(key)
                    found.append(port)
            host["mac"] = host["mac"] or scanned.get("mac")
            host["os"] = scanned.get("os") or host["os"]

        host["open_ports"] = found
        # A partial sweep still says what it saw; the row unions it in.
        partial = (
            f"Scanned {len(chunks) - skipped}/{len(chunks)} port ranges "
            f"({len(found)} open) — the rest was not reached"
            if skipped
            else None
        )

        devices_found = 0
        if not _is_cancelled(run_id):
            outcome = await process_host(
                db, host, hidden_ips=set(), deep_scan=deep_scan, discovery_source=source
            )
            if outcome == "created":
                devices_found = 1
            await broadcast_scan_update(run_id=run_id, devices_found=devices_found)

        run = await db.get(ScanRun, run_id)
        if run:
            run.status = "cancelled" if _is_cancelled(run_id) else "done"
            run.devices_found = devices_found
            # Done, with an advisory: a partial sweep must not read as complete.
            if partial and run.status == "done":
                run.error = partial
            run.finished_at = datetime.now(timezone.utc)
            await db.commit()

    except Exception as exc:
        logger.error("Device scan failed: %s", exc)
        await db.rollback()
        run = await db.get(ScanRun, run_id)
        if run:
            run.status = "error"
            run.error = str(exc)
            run.finished_at = datetime.now(timezone.utc)
            await db.commit()
    finally:
        with _cancelled_lock:
            _cancelled_runs.discard(run_id)


async def reconcile_orphan_runs(db: AsyncSession) -> int:
    """Mark runs still `running` at boot as errored; they died with the previous process.

    Left alone they would block new scans of the same range forever. Returns the count.
    """
    orphans = (
        await db.execute(select(ScanRun).where(ScanRun.status == "running"))
    ).scalars().all()
    if not orphans:
        return 0
    now = datetime.now(timezone.utc)
    for run in orphans:
        run.status = "error"
        run.error = "Interrupted: the backend restarted while this scan was running"
        run.finished_at = now
    await db.commit()
    logger.warning("Reconciled %d scan run(s) left running by a previous process", len(orphans))
    return len(orphans)
