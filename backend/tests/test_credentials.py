"""The env-credential rule shared by the importers (services/credentials.py).

Unit tests for ``resolve_credential``, then one route test per rule run against
every importer that sends a server-configured secret to a host: Proxmox, UniFi,
Omada and Unraid. Tailscale is left out: it only ever calls Tailscale's API.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from httpx import AsyncClient

from app.core.config import settings
from app.services.credentials import CredentialErrors, WeakerTls, resolve_credential

_ERRORS = CredentialErrors(other_target="other", missing="missing", weaker_tls="weaker")


def _resolve(request: str | None = None, **over: Any):
    kwargs: dict[str, Any] = {
        "env_secret": "env",
        "env_configured": True,
        "for_env_target": True,
        "verify_tls": True,
        "env_verify_tls": True,
        "weaker_tls": "refuse",
        "errors": _ERRORS,
    }
    kwargs.update(over)
    return resolve_credential(request, **kwargs)


# ── resolve_credential ────────────────────────────────────────────────────────

@pytest.mark.parametrize("for_env_target", [True, False])
def test_a_typed_secret_goes_anywhere_with_its_own_tls(for_env_target: bool) -> None:
    cred = _resolve("mine", for_env_target=for_env_target, verify_tls=False)
    assert (cred.secret, cred.verify_tls, cred.from_env) == ("mine", False, False)


def test_the_env_secret_goes_to_the_env_target() -> None:
    cred = _resolve()
    assert (cred.secret, cred.verify_tls, cred.from_env) == ("env", True, True)


@pytest.mark.parametrize(
    ("over", "detail"),
    [
        ({"for_env_target": False}, "other"),
        # Nothing configured anywhere: say so, rather than "use the env's host".
        ({"for_env_target": False, "env_configured": False}, "missing"),
        ({"env_secret": ""}, "missing"),
        ({"env_secret": None}, "missing"),
    ],
)
def test_the_env_secret_is_refused(over: dict[str, Any], detail: str) -> None:
    with pytest.raises(HTTPException) as exc:
        _resolve(**over)
    assert (exc.value.status_code, exc.value.detail) == (400, detail)


def test_weaker_tls_is_refused() -> None:
    with pytest.raises(HTTPException) as exc:
        _resolve(verify_tls=False, weaker_tls="refuse")
    assert exc.value.detail == "weaker"


def test_weaker_tls_is_raised_to_the_env_setting() -> None:
    assert _resolve(verify_tls=False, weaker_tls="raise").verify_tls is True


@pytest.mark.parametrize("weaker_tls", ["refuse", "raise"])
def test_stricter_tls_than_the_env_is_kept(weaker_tls: WeakerTls) -> None:
    assert _resolve(env_verify_tls=False, weaker_tls=weaker_tls).verify_tls is True


# ── the rule, route by route ──────────────────────────────────────────────────

@dataclass(frozen=True)
class _Case:
    name: str
    env: dict[str, Any]
    body: dict[str, Any]  # names the env's own target
    other_hosts: list[dict[str, Any]]  # overrides naming another target
    probe: str
    probe_result: tuple
    secret_kwarg: str
    weaker_tls: WeakerTls
    tls_env: dict[str, Any] = field(default_factory=dict)  # extra env for the TLS case


_CASES = [
    _Case(
        name="proxmox",
        env={
            "proxmox_host": "pve.lan", "proxmox_port": 8006, "proxmox_token_id": "id@pam!t",
            "proxmox_token_secret": "ENV-SECRET", "proxmox_verify_tls": False, "proxmox_endpoints": [],
        },
        body={"host": "pve.lan", "port": 8006},
        other_hosts=[{"host": "attacker.example"}, {"port": 443}],
        probe="app.api.routes.proxmox.test_proxmox_connection",
        probe_result=(True, "ok"),
        secret_kwarg="token_secret",
        weaker_tls="refuse",
        tls_env={"proxmox_verify_tls": True},
    ),
    _Case(
        name="unifi",
        env={
            "unifi_url": "", "unifi_host": "192.168.1.1", "unifi_port": 443, "unifi_api_key": "ENV-SECRET",
            "unifi_username": "", "unifi_password": "", "unifi_verify_tls": False,
        },
        body={"host": "192.168.1.1"},
        other_hosts=[{"host": "attacker.example"}, {"port": 8443}],
        probe="app.api.routes.unifi.test_unifi_connection",
        probe_result=(True, "ok", {}),
        secret_kwarg="api_key",
        weaker_tls="raise",
        tls_env={"unifi_verify_tls": True},
    ),
    _Case(
        name="omada",
        env={
            "omada_url": "https://omada.lan:8043", "omada_id": "cid", "omada_client_id": "client",
            "omada_client_secret": "ENV-SECRET", "omada_verify_tls": False,
        },
        body={"url": "https://omada.lan:8043"},
        other_hosts=[{"url": "https://attacker.example:8043"}, {"url": "https://omada.lan:443"}],
        probe="app.api.routes.omada.test_omada_connection",
        probe_result=(True, "ok", {}),
        secret_kwarg="client_secret",
        weaker_tls="raise",
        tls_env={"omada_verify_tls": True},
    ),
    _Case(
        name="unraid",
        env={
            "unraid_host": "pearl", "unraid_port": None, "unraid_api_key": "ENV-SECRET",
            "unraid_use_https": True, "unraid_verify_tls": False,
        },
        body={"host": "pearl", "use_https": True},
        other_hosts=[{"host": "attacker.example"}, {"port": 8443}],
        probe="app.api.routes.unraid.test_unraid_connection",
        probe_result=(True, "ok"),
        secret_kwarg="api_key",
        weaker_tls="refuse",
        tls_env={"unraid_verify_tls": True},
    ),
]


def _configure(monkeypatch: pytest.MonkeyPatch, env: dict[str, Any]) -> None:
    for name, value in env.items():
        monkeypatch.setattr(settings, name, value)


async def _test_connection(client: AsyncClient, headers: dict, case: _Case, body: dict[str, Any]):
    probe = AsyncMock(return_value=case.probe_result)
    with patch(case.probe, new=probe):
        res = await client.post(f"/api/v1/{case.name}/test-connection", json=body, headers=headers)
    return res, probe


@pytest.mark.asyncio
@pytest.mark.parametrize("case", _CASES, ids=lambda c: c.name)
async def test_the_env_secret_reaches_the_env_target(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, case: _Case
) -> None:
    _configure(monkeypatch, case.env)
    res, probe = await _test_connection(client, headers, case, {**case.body, "verify_tls": False})
    assert res.status_code == 200, res.text
    assert probe.call_args.kwargs[case.secret_kwarg] == "ENV-SECRET"


@pytest.mark.asyncio
@pytest.mark.parametrize("case", _CASES, ids=lambda c: c.name)
async def test_the_env_secret_is_never_sent_to_another_target(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, case: _Case
) -> None:
    _configure(monkeypatch, case.env)
    for override in case.other_hosts:
        res, probe = await _test_connection(client, headers, case, {**case.body, **override})
        assert res.status_code == 400, (override, res.text)
        probe.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", _CASES, ids=lambda c: c.name)
async def test_a_request_cannot_lower_tls_for_the_env_secret(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, case: _Case
) -> None:
    _configure(monkeypatch, {**case.env, **case.tls_env})
    res, probe = await _test_connection(client, headers, case, {**case.body, "verify_tls": False})
    if case.weaker_tls == "refuse":
        assert res.status_code == 400
        assert "TLS verification" in res.json()["detail"]
        probe.assert_not_called()
    else:
        assert res.status_code == 200, res.text
        assert probe.call_args.kwargs[case.secret_kwarg] == "ENV-SECRET"
        assert probe.call_args.kwargs["verify_tls"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize("case", _CASES, ids=lambda c: c.name)
async def test_a_typed_secret_goes_to_any_target(
    client: AsyncClient, headers: dict, monkeypatch: pytest.MonkeyPatch, case: _Case
) -> None:
    _configure(monkeypatch, {**case.env, **case.tls_env})
    typed = {
        "proxmox": {"token_id": "me@pam!t", "token_secret": "MINE"},
        "unifi": {"api_key": "MINE"},
        "omada": {"client_id": "me", "client_secret": "MINE"},
        "unraid": {"api_key": "MINE"},
    }[case.name]
    body = {**case.body, **case.other_hosts[0], **typed, "verify_tls": False}
    res, probe = await _test_connection(client, headers, case, body)
    assert res.status_code == 200, res.text
    assert probe.call_args.kwargs[case.secret_kwarg] == "MINE"
    assert probe.call_args.kwargs["verify_tls"] is False
