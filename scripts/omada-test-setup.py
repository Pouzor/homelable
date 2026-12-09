#!/usr/bin/env python3
"""Configure a fresh local Omada software controller for the Omada import tests.

Companion of ``scripts/omada-test-controller.sh``: run it once the controller
answers. It does headlessly what the web wizard does, through the controller's
own (internal, undocumented) v2 API, so the browser never has to accept the
self-signed certificate:

1. create the admin account   POST /{omadacId}/api/v2/anon/register
2. finish the setup wizard     POST /{omadacId}/api/v2/anon/cmd/wizardConfig
                               (one site, named by OMADA_TEST_SITE)
3. log in                      POST /{omadacId}/api/v2/login
4. create a client-mode Open API application with the Viewer role on every
   site                        POST /{omadacId}/api/v2/open-api/applications

Each step is skipped when already done, so it is safe to run twice. It prints
what Homelable's Import > Omada form needs (URL, Omada ID, client ID/secret)
and writes the same as JSON to OMADA_TEST_OUT.

Stdlib only. Checked against controller 5.15; the internal API may move in
another version.
"""
from __future__ import annotations

import http.cookiejar
import json
import os
import ssl
import sys
import urllib.request
from typing import Any

BASE = os.environ.get("OMADA_TEST_URL", "https://localhost:8043").rstrip("/")
# Throwaway test values for a local container — not a real account.
ADMIN_USER = os.environ.get("OMADA_TEST_ADMIN", "homelable")
ADMIN_PASS = os.environ.get("OMADA_TEST_PASSWORD", "Homelable-Test-2026!")
SITE = os.environ.get("OMADA_TEST_SITE", "Homelab")
APP = os.environ.get("OMADA_TEST_APP", "homelable")
ROLE = os.environ.get("OMADA_TEST_ROLE", "viewer_id")  # viewer_id | admin_id | super_admin_id
OUT = os.environ.get("OMADA_TEST_OUT", os.path.join(os.environ.get("TMPDIR", "/tmp"), "omada-test-app.json"))

_ctx = ssl._create_unverified_context()  # the controller's certificate is self-signed
_opener = urllib.request.build_opener(
    urllib.request.HTTPSHandler(context=_ctx),
    urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
)
_headers: dict[str, str] = {}


def call(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    for k, v in _headers.items():
        req.add_header(k, v)
    with _opener.open(req, timeout=60) as r:
        return json.loads(r.read().decode())


def ok(res: dict[str, Any], what: str) -> Any:
    if res.get("errorCode") != 0:
        sys.exit(f"{what} failed: {res.get('msg')} (error {res.get('errorCode')})")
    return res.get("result")


def main() -> None:
    info = ok(call("GET", "/api/info"), "controller info")
    oid = info["omadacId"]
    print(f"Controller {info.get('controllerVer')} — Omada ID {oid}")

    if not info.get("configured"):
        ok(call("POST", f"/{oid}/api/v2/anon/register", {
            "username": ADMIN_USER, "password": ADMIN_PASS, "email": "",
            "allowRemoteBinding": False, "language": 1,
        }), "admin creation")
        ok(call("POST", f"/{oid}/api/v2/anon/cmd/wizardConfig", {
            "language": 1, "controllerName": "Homelable Test", "timeZone": "UTC",
            "region": "United States", "controllerNotification": False,
            "cloudFirmwareDetection": False, "expImprove": False, "type": 0, "msp": False,
            "site": {"siteName": SITE, "scenario": "Home", "timeZone": "UTC",
                     "region": "United States", "type": 0, "supportES": False, "supportL2": True},
            "deviceAccountSetting": {"username": ADMIN_USER, "password": ADMIN_PASS},
        }), "setup wizard")
        print(f"Setup done: admin '{ADMIN_USER}', site '{SITE}'")
    else:
        print("Already configured — skipping the wizard")

    token = ok(call("POST", f"/{oid}/api/v2/login",
                    {"username": ADMIN_USER, "password": ADMIN_PASS}), "login")["token"]
    _headers["Csrf-Token"] = token

    apps = ok(call("GET", f"/{oid}/api/v2/open-api/applications"), "application list") or []
    app = next((a for a in apps if a.get("name") == APP), None)
    if app is None:
        ok(call("POST", f"/{oid}/api/v2/open-api/applications", {
            "name": APP, "mode": 1, "permission": {"roleId": ROLE, "sitePrivilege": 0},
        }), "Open API application")
        apps = ok(call("GET", f"/{oid}/api/v2/open-api/applications"), "application list")
        app = next(a for a in apps if a.get("name") == APP)
        print(f"Created client-mode application '{APP}' (role {ROLE}, all sites)")
    else:
        print(f"Application '{APP}' already exists")

    creds = {"url": BASE, "omada_id": oid, "client_id": app["clientId"],
             "client_secret": app["clientSecret"], "site": SITE}
    with open(OUT, "w") as f:
        json.dump(creds, f, indent=2)
    os.chmod(OUT, 0o600)
    print(f"\nHomelable > Import > Omada (credentials also in {OUT}):")
    for k in ("url", "omada_id", "client_id", "client_secret", "site"):
        print(f"  {k:14} {creds[k]}")


if __name__ == "__main__":
    main()
