"""Per-node status checks: ping, http, https, tcp, ssh, prometheus, health, none."""
import asyncio
import logging
import re
import socket
import sys
import time
from typing import Any

import httpx

logger = logging.getLogger(__name__)


async def check_node(check_method: str, target: str | None, ip: str | None) -> dict[str, Any]:
    """Run the check; returns {status: online|offline|unknown, response_time_ms}."""
    if check_method == "none":
        return {"status": "online", "response_time_ms": None}

    # Use only the first IP when the field contains comma-separated addresses
    raw_ip = ip.split(",")[0].strip() if ip else None
    host = target or raw_ip
    if not host:
        return {"status": "unknown", "response_time_ms": None}
    # A target like "-O" would be read as a ping option.
    if host.startswith("-"):
        logger.warning("Rejecting check target that starts with '-': %r", host)
        return {"status": "unknown", "response_time_ms": None}

    start = time.monotonic()
    rtt_ms: int | None = None
    try:
        match check_method:
            case "ping":
                ok, rtt_ms = await _ping(host)
            case "http":
                url = host if host.startswith("http") else f"http://{host}"
                ok = await _http_get(url)
            case "https":
                url = host if host.startswith("https") else f"https://{host}"
                ok = await _http_get(url, verify=True)
            case "tcp":
                host_part, _, port_str = host.rpartition(":")
                port = int(port_str) if port_str.isdigit() else 80
                ok = await _tcp_connect(host_part or host, port)
            case "ssh":
                ok = await _tcp_connect(host, 22)
            case "prometheus":
                url = host if host.startswith("http") else f"http://{host}/metrics"
                ok = await _http_get(url)
            case "health":
                url = host if host.startswith("http") else f"http://{host}/health"
                ok = await _http_get(url)
            case _:
                ok, rtt_ms = await _ping(host)

        elapsed_ms = int((time.monotonic() - start) * 1000)
        return {
            "status": "online" if ok else "offline",
            "response_time_ms": rtt_ms if rtt_ms is not None else elapsed_ms,
        }

    except Exception as exc:
        logger.debug("Check failed for %s (%s): %s", host, check_method, exc)
        return {"status": "offline", "response_time_ms": None}


def _is_ipv6(host: str) -> bool:
    """True if host is a literal IPv6 address (bracketed or bare)."""
    try:
        socket.inet_pton(socket.AF_INET6, host.strip("[]"))
        return True
    except OSError:
        return False


# Per-probe RTT ("time=0.344 ms", "time<1ms", localized "Zeit=1ms"); never the
# Linux summary line, whose digits are followed by "/".
_RTT_RE = re.compile(r"[=<]\s*([\d.,]+)\s*ms")


def _parse_rtt_ms(output: str) -> int | None:
    """Smallest per-probe RTT in ms (the first probe often pays for ARP), or None."""
    values: list[float] = []
    for raw in _RTT_RE.findall(output):
        try:
            values.append(float(raw.replace(",", ".")))
        except ValueError:
            continue
    if not values:
        return None
    return round(min(values))


async def _ping(host: str) -> tuple[bool, int | None]:
    """Ping host: (reachable, rtt_ms). The RTT is parsed from ping's output, not timed.

    Two probes, so one dropped packet does not flap a node offline. -W is in
    seconds on Linux and milliseconds on macOS; IPv6 uses ping6 or -6.
    """
    ipv6 = _is_ipv6(host)
    if sys.platform == "win32":
        family = ["-6"] if ipv6 else ["-4"]
        args = ["ping", *family, "-n", "2", "-w", "2000", host]
    elif sys.platform == "darwin":
        args = ["ping6", "-c", "2", host] if ipv6 else ["ping", "-c", "2", "-W", "2000", host]
    else:
        family = ["-6"] if ipv6 else []
        args = ["ping", *family, "-c", "2", "-W", "2", host]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    # communicate(): wait() deadlocks once the stdout pipe fills.
    stdout, _ = await proc.communicate()
    if proc.returncode != 0:
        return False, None
    return True, _parse_rtt_ms((stdout or b"").decode(errors="replace"))


async def _http_get(url: str, verify: bool = False) -> bool:
    # stream(): only the status line matters, and an endless body (MJPEG, log
    # tail) would OOM a plain get() — the timeout is per read, not total.
    async with (
        httpx.AsyncClient(verify=verify, timeout=5) as client,
        client.stream("GET", url, follow_redirects=True) as resp,
    ):
        return resp.status_code < 500


async def _tcp_connect(host: str, port: int) -> bool:
    try:
        _, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=3
        )
        writer.close()
        await writer.wait_closed()
        return True
    except (TimeoutError, OSError, socket.gaierror):
        return False


# Non-HTTP ports: never checked, they stay grey rather than flap red. 515 and
# 9100-9107 especially — a printer prints any bytes sent to them.
_PRINTER_PORTS = frozenset({515, *range(9100, 9108)})
_NON_HTTP_PORTS = frozenset({
    22, 21, 23, 25, 465, 587, 53, 110, 143, 993, 995, 389, 636, 445, 514,
    1433, 3306, 5432, 5672, 6379, 9092, 11211, 27017, 27018,
}) | _PRINTER_PORTS
_HTTPS_PORTS = frozenset({443, 8443})


def _service_host(svc: dict[str, Any], host: str) -> str:
    """Bracket bare IPv6 literals for use in a URL."""
    return f"[{host}]" if _is_ipv6(host) else host


def _parse_override(raw: str) -> tuple[str, str | None, int | None]:
    """Split a service `host` override into (hostname, scheme, port), first host only.

    Mirrors the frontend `parseHostParts` / `splitFirstHost`.
    """
    rest = raw.split(",")[0].strip()
    scheme: str | None = None
    for prefix in ("https://", "http://"):
        if rest.lower().startswith(prefix):
            scheme = prefix[:-3]
            rest = rest[len(prefix):]
            break
    rest = rest.split("/", 1)[0]

    if rest.startswith("["):
        closing = rest.find("]")
        if closing == -1:
            return rest, scheme, None
        hostname = rest[1:closing]
        remainder = rest[closing + 1:]
        port = remainder[1:] if remainder.startswith(":") else ""
        return hostname, scheme, int(port) if port.isdigit() else None

    if rest.count(":") == 1:
        hostname, _, port = rest.partition(":")
        if hostname and port.isdigit():
            return hostname, scheme, int(port)

    return rest, scheme, None


async def check_service(svc: dict[str, Any], host: str | None) -> str:
    """Check one service: an HTTP GET for web services, 'unknown' for everything else."""
    override = str(svc.get("host") or "").strip()
    override_scheme: str | None = None
    override_port: int | None = None
    if override:
        host, override_scheme, override_port = _parse_override(override)

    if not host or host.startswith("-"):
        return "unknown"
    if str(svc.get("protocol", "")).lower() == "udp":
        return "unknown"

    port = svc.get("port")
    port = int(port) if isinstance(port, int) or (isinstance(port, str) and port.isdigit()) else None
    if port is None:
        port = override_port

    if port is not None and port in _NON_HTTP_PORTS:
        return "unknown"

    name = str(svc.get("service_name", "")).lower()
    is_web = port is not None or "http" in name or override_scheme is not None
    if not is_web:
        return "unknown"

    try:
        scheme = override_scheme or ("https" if (
            port in _HTTPS_PORTS or "https" in name or "ssl" in name or "tls" in name
        ) else "http")
        url_host = _service_host(svc, host)
        # Behind a reverse proxy the scanned port is internal: only the override's own port counts.
        url_port = override_port if override else port
        url = f"{scheme}://{url_host}" + (f":{url_port}" if url_port is not None else "")
        return "online" if await _http_get(url, verify=False) else "offline"
    except Exception as exc:
        logger.debug("Service check failed for %s:%s (%s)", host, port, exc)
        return "offline"


async def check_services(
    host: str | None, services: list[dict[str, Any]], concurrency: int = 10
) -> list[dict[str, Any]]:
    """Check every service against host concurrently (bounded).

    Returns a list of {port, protocol, status} dicts, one per input service.
    """
    sem = asyncio.Semaphore(concurrency)

    async def _one(svc: dict[str, Any]) -> dict[str, Any]:
        async with sem:
            status = await check_service(svc, host)
        # Several vhosts can share one port.
        return {
            "port": svc.get("port"),
            "protocol": svc.get("protocol"),
            "host": svc.get("host"),
            "status": status,
        }

    return await asyncio.gather(*[_one(s) for s in services]) if services else []
