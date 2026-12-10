"""The one rule for an importer's server-configured secret.

A credential typed in the request is used as is, for any target. Else the env
credential is used, **but only for the env's own target**: a request naming any
other host must bring its own, or the secret could be sent to a host of the
caller's choosing. A request leaning on the env secret may verify TLS more
strictly than the env does, never less.

Each importer keeps the shape of its secret (a token pair, a key, a login dict)
and its own wording; :func:`resolve_credential` only decides which secret goes
out and with which ``verify_tls``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Generic, Literal, NamedTuple, TypeVar

from fastapi import HTTPException

T = TypeVar("T")

# What to do with a request using the env secret with TLS verification off
# while the env keeps it on: refuse it, or verify anyway.
WeakerTls = Literal["refuse", "raise"]


class CredentialErrors(NamedTuple):
    """An importer's 400 details."""

    other_target: str
    missing: str
    weaker_tls: str = ""


@dataclass(frozen=True)
class Credential(Generic[T]):
    secret: T
    verify_tls: bool
    from_env: bool


def resolve_credential(
    request_secret: T | None,
    *,
    env_secret: T | None,
    env_configured: bool,
    for_env_target: bool,
    verify_tls: bool,
    env_verify_tls: bool,
    weaker_tls: WeakerTls,
    errors: CredentialErrors,
) -> Credential[T]:
    """The secret to send and the ``verify_tls`` to send it with.

    ``request_secret`` is the complete credential typed in the request, or None;
    ``env_secret`` is the env's credential for this target, or None.
    ``env_configured`` says whether the env holds a credential for any target,
    so a request on a server with none is told so rather than told to pick
    the env's host. Raises a 400 with the importer's wording otherwise.
    """
    if request_secret:
        return Credential(request_secret, verify_tls, from_env=False)
    if not for_env_target:
        raise HTTPException(
            status_code=400, detail=errors.other_target if env_configured else errors.missing
        )
    if not env_secret:
        raise HTTPException(status_code=400, detail=errors.missing)
    if env_verify_tls and not verify_tls:
        if weaker_tls == "refuse":
            raise HTTPException(status_code=400, detail=errors.weaker_tls)
        verify_tls = True
    return Credential(env_secret, verify_tls, from_env=True)
