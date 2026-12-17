#!/usr/bin/env python3
"""API key and test fixtures from the OPNsense test VM.

Companion of ``scripts/opnsense-test-vm.sh``; runs on your machine, through the
tunnel ``opnsense-test-vm.sh tunnel`` prints (https://localhost:8443).

  key     Log in to the web GUI as root and create an API key for it, through
          the endpoint the user manager itself calls
          (POST /api/auth/user/add_api_key/<user>). The key and secret are
          printed and written to ~/.homelable-opnsense-test.json (mode 600),
          outside the repo. If the GUI login cannot be scripted on this
          release, create the key by hand (System > Access > Users > key icon)
          and pass it as OPNSENSE_TEST_KEY / OPNSENSE_TEST_SECRET.

  record  Call every endpoint the importer may read, with the API key, and
          write each answer (HTTP status included: a 404 says that DHCP server
          is not running) to backend/tests/fixtures/opnsense/<version>/.
          MAC addresses are replaced by stable fakes (02:00:5e:...), the same
          real MAC always giving the same fake, so ARP and leases still join.

Environment: OPNSENSE_TEST_URL (default https://localhost:8443),
OPNSENSE_TEST_USER / OPNSENSE_TEST_PASSWORD (root / opnsense).

Stdlib only. The GUI login (form fields, CSRF token) follows OPNsense 26.7.
"""
from __future__ import annotations

import base64
import http.cookiejar
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

URL = os.environ.get("OPNSENSE_TEST_URL", "https://localhost:8443").rstrip("/")
USER = os.environ.get("OPNSENSE_TEST_USER", "root")
PASSWORD = os.environ.get("OPNSENSE_TEST_PASSWORD", "opnsense")
CREDS_FILE = Path.home() / ".homelable-opnsense-test.json"
FIXTURES = Path(__file__).resolve().parent.parent / "backend" / "tests" / "fixtures" / "opnsense"

# Every endpoint the importer may read. Several DHCP servers coexist across
# releases (ISC, Kea, dnsmasq); recording all of them shows which answer.
ENDPOINTS: dict[str, str] = {
    "firmware_status": "/api/core/firmware/status",
    "arp": "/api/diagnostics/interface/get_arp",
    "ndp": "/api/diagnostics/interface/get_ndp",
    "interface_names": "/api/diagnostics/interface/get_interface_names",
    "interfaces_info": "/api/interfaces/overview/interfaces_info",
    "vlans": "/api/interfaces/vlan_settings/search_item",
    "leases_dnsmasq": "/api/dnsmasq/leases/search",
    "leases_kea": "/api/kea/leases4/search",
    "leases_kea_alt": "/api/kea/leases/search",
    "leases_isc": "/api/dhcpv4/leases/search_lease",
}

# The test VM's certificate is self-signed and lives on an isolated lab bridge.
_TLS = ssl.create_default_context()
_TLS.check_hostname = False
_TLS.verify_mode = ssl.CERT_NONE


def _die(msg: str) -> None:
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(1)


# --- key -------------------------------------------------------------------

def _session() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
        urllib.request.HTTPSHandler(context=_TLS),
    )


def _get_text(opener: urllib.request.OpenerDirector, path: str) -> str:
    with opener.open(URL + path, timeout=20) as resp:
        return str(resp.read().decode(errors="replace"))


def _login_form_token(page: str) -> tuple[str, str]:
    """The login form's hidden CSRF field: a random name and its value."""
    for name, value in re.findall(r'<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"', page):
        if name not in ("usernamefld", "passwordfld", "login"):
            return name, value
    _die("no CSRF field on the login page; create the key by hand (see --help)")
    raise AssertionError


def _ajax_token(page: str) -> str | None:
    """The token the GUI sends as X-CSRFToken on its own API calls."""
    m = re.search(r"""X-CSRFToken["']\s*,\s*["']([^"']+)""", page)
    return m.group(1) if m else None


def cmd_key() -> None:
    opener = _session()
    page = _get_text(opener, "/")
    field, token = _login_form_token(page)
    form = urllib.parse.urlencode({
        field: token, "usernamefld": USER, "passwordfld": PASSWORD, "login": "1",
    }).encode()
    with opener.open(urllib.request.Request(URL + "/", data=form), timeout=20) as resp:
        after = resp.read().decode(errors="replace")
    if 'name="usernamefld"' in after:
        _die(f"GUI login refused for {USER}; check OPNSENSE_TEST_USER / OPNSENSE_TEST_PASSWORD")

    csrf = _ajax_token(after) or _ajax_token(_get_text(opener, "/ui/core/dashboard"))
    if not csrf:
        _die("logged in, but found no X-CSRFToken; create the key by hand (see --help)")
    req = urllib.request.Request(
        f"{URL}/api/auth/user/add_api_key/{urllib.parse.quote(USER)}",
        data=b"{}",
        headers={"Content-Type": "application/json", "X-CSRFToken": csrf},
        method="POST",
    )
    try:
        with opener.open(req, timeout=20) as resp:
            body: dict[str, Any] = json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as exc:
        _die(f"add_api_key answered HTTP {exc.code}: {exc.read()[:300]!r}")
    key, secret = body.get("key"), body.get("secret")
    if not (key and secret):
        _die(f"add_api_key gave no key/secret: {body!r}")

    CREDS_FILE.write_text(json.dumps({"url": URL, "key": key, "secret": secret}, indent=2))
    CREDS_FILE.chmod(0o600)
    print(f"API key for {USER} created; saved to {CREDS_FILE}\n")
    print(f"  URL         {URL}   (Verify TLS off)")
    print(f"  API key     {key}")
    print(f"  API secret  (in {CREDS_FILE.name}, not printed)")


# --- record ----------------------------------------------------------------

def _credentials() -> tuple[str, str]:
    key, secret = os.environ.get("OPNSENSE_TEST_KEY"), os.environ.get("OPNSENSE_TEST_SECRET")
    if key and secret:
        return key, secret
    if CREDS_FILE.exists():
        saved = json.loads(CREDS_FILE.read_text())
        return saved["key"], saved["secret"]
    _die("no API key: run `key` first, or set OPNSENSE_TEST_KEY / OPNSENSE_TEST_SECRET")
    raise AssertionError


def _api_get(path: str, key: str, secret: str) -> tuple[int, Any]:
    auth = base64.b64encode(f"{key}:{secret}".encode()).decode()
    req = urllib.request.Request(URL + path, headers={"Authorization": f"Basic {auth}"})
    try:
        with urllib.request.urlopen(req, timeout=30, context=_TLS) as resp:
            raw = resp.read()
            status = resp.status
    except urllib.error.HTTPError as exc:
        raw, status = exc.read(), exc.code
    try:
        return status, json.loads(raw)
    except ValueError:
        return status, raw.decode(errors="replace")[:2000]


_MAC = re.compile(r"\b([0-9A-Fa-f]{2})([:-])((?:[0-9A-Fa-f]{2}\2){4}[0-9A-Fa-f]{2})\b")


# An IPv6 interface id derived from a MAC (EUI-64), e.g. be24:11ff:fecb:4a4 for
# bc:24:11:cb:04:a4: b0b1 (b0 with bit 1 flipped) : b2 ff : fe b3 : b4b5.
_EUI64 = re.compile(r"\b([0-9a-f]{1,4}):([0-9a-f]{1,2})ff:fe([0-9a-f]{2}):([0-9a-f]{1,4})\b", re.I)


class MacScrubber:
    """Replace each real MAC by a stable fake, keeping its separator and case.

    An EUI-64 IPv6 address (``fe80::be24:11ff:fecb:4a4``) carries its MAC too:
    it is rewritten from the same fake, so both still match."""

    def __init__(self) -> None:
        self.seen: dict[str, str] = {}

    def fake(self, mac: str) -> str:
        sep = ":" if ":" in mac else "-"
        canon = mac.lower().replace("-", ":")
        if canon not in self.seen:
            n = len(self.seen) + 1
            self.seen[canon] = f"02:00:5e:{(n >> 16) & 0xFF:02x}:{(n >> 8) & 0xFF:02x}:{n & 0xFF:02x}"
        out = self.seen[canon].replace(":", sep)
        return out.upper() if mac.isupper() else out

    def _eui64(self, m: re.Match[str]) -> str:
        b01, b2, b3, b45 = (int(g, 16) for g in m.groups())
        real = f"{(b01 >> 8) ^ 0x02:02x}:{b01 & 0xFF:02x}:{b2:02x}:{b3:02x}:{b45 >> 8:02x}:{b45 & 0xFF:02x}"
        f = [int(x, 16) for x in self.fake(real).split(":")]
        return f"{(f[0] ^ 0x02) << 8 | f[1]:x}:{f[2]:x}ff:fe{f[3]:02x}:{f[4] << 8 | f[5]:x}"

    def text(self, value: str) -> str:
        return _MAC.sub(lambda m: self.fake(m.group(0)), _EUI64.sub(self._eui64, value))

    def walk(self, value: Any) -> Any:
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, list):
            return [self.walk(v) for v in value]
        if isinstance(value, dict):
            return {self.text(k): self.walk(v) for k, v in value.items()}
        return value


def cmd_record() -> None:
    key, secret = _credentials()
    status, firmware = _api_get(ENDPOINTS["firmware_status"], key, secret)
    if status in (401, 403):
        _die(f"API key refused (HTTP {status})")
    version = "unknown"
    if isinstance(firmware, dict):
        version = str(firmware.get("product_version") or firmware.get("product", {}).get("product_version") or version)
    version = re.sub(r"[^0-9A-Za-z._-]", "_", version.split()[0] if version else "unknown")
    out = FIXTURES / version
    out.mkdir(parents=True, exist_ok=True)

    scrub = MacScrubber()
    for name, path in ENDPOINTS.items():
        status, body = _api_get(path, key, secret)
        (out / f"{name}.json").write_text(
            json.dumps({"path": path, "status": status, "body": scrub.walk(body)}, indent=2, sort_keys=True) + "\n"
        )
        print(f"  {status}  {path}")
    print(f"\n{len(ENDPOINTS)} answers ({len(scrub.seen)} MACs replaced) in {out}")
    print("Review them before committing: hostnames and addresses are kept as recorded.")


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "key":
        cmd_key()
    elif cmd == "record":
        cmd_record()
    else:
        print(__doc__)
        sys.exit(0 if cmd in ("-h", "--help") else 1)


if __name__ == "__main__":
    main()
