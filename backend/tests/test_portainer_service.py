"""Unit tests for the read-only Portainer inventory importer."""

from __future__ import annotations

import json

import httpx
import pytest

from app.core.config import PortainerInstance
from app.services import portainer_service as svc


def test_portainer_instance_requires_https_origin_without_path_or_userinfo() -> None:
    valid = PortainerInstance(name="lab", url="https://portainer.lan:9443/", api_key="ptr_secret")
    assert valid.url == "https://portainer.lan:9443"

    for url in (
        "http://portainer.lan:9000",
        "https://user:pass@portainer.lan",
        "https://portainer.lan/api",
        "https://portainer.lan/?key=value",
        "https://portainer.lan:bad",
    ):
        with pytest.raises(ValueError):
            PortainerInstance(name="lab", url=url, api_key="ptr_secret")


def test_only_docker_endpoint_types_are_imported() -> None:
    assert svc._is_docker_environment({"Type": 1})
    assert svc._is_docker_environment({"Type": 2})
    assert not svc._is_docker_environment({"Type": 4})
    assert svc._is_docker_environment({"Type": 4, "ContainerEngine": "docker"})
    assert not svc._is_docker_environment({"Type": 3})
    assert not svc._is_docker_environment({"Type": 5})
    assert not svc._is_docker_environment({"Type": 6})
    assert not svc._is_docker_environment({"Type": 7})
    assert not svc._is_docker_environment({"Type": 5, "ContainerEngine": "docker"})
    assert not svc._is_docker_environment({"Type": 1, "ContainerEngine": "podman"})


def test_inventory_builds_environment_stack_and_container_relationships_without_secrets() -> None:
    endpoints = [{"Id": 3, "Name": "Pi Docker", "Type": 2, "ContainerEngine": "docker", "URL": "tcp://pi.lan:9001"}]
    stacks = [{
        "Id": 12, "EndpointId": 3, "Name": "monitoring", "Type": 2,
        "Status": 1, "EntryPoint": "compose.yaml",
        "Env": [{"name": "TOKEN", "value": "do-not-store"}],
        "GitConfig": {"Authentication": {"Password": "do-not-store"}},
    }]
    containers = [{
        "Id": "abcdef0123456789",
        "Names": ["/prometheus"],
        "Image": "prom/prometheus:latest",
        "State": "running",
        "Ports": [{"PrivatePort": 9090, "PublicPort": 9090, "Type": "tcp", "IP": "0.0.0.0"}],
        "Labels": {
            "com.docker.compose.project": "monitoring",
            "com.docker.compose.service": "prometheus",
            "sensitive.example/token": "do-not-store",
        },
        "Mounts": [{"Source": "/secret/path"}],
    }]
    devices, links, stack_count, container_count = svc.build_inventory(
        "Pi 4", endpoints, stacks, {3: containers}
    )

    assert [row["type"] for row in devices] == ["docker_host", "generic", "docker_container"]
    assert stack_count == 1
    assert container_count == 1
    assert links == [
        ("portainer-pi-4-endpoint-3", "portainer-pi-4-endpoint-3-stack-12"),
        ("portainer-pi-4-endpoint-3-stack-12", "portainer-pi-4-endpoint-3-container-prometheus"),
    ]
    serialized = repr(devices)
    assert "do-not-store" not in serialized
    assert "sensitive.example/token" not in serialized
    assert "prometheus" in serialized

    # A recreated Docker container has a new ID but should refresh the same
    # inventory item when its environment-scoped name remains unchanged.
    recreated = [{**containers[0], "Id": "new-container-id"}]
    recreated_devices, _, _, _ = svc.build_inventory("Pi 4", endpoints, stacks, {3: recreated})
    assert recreated_devices[2]["ieee_address"] == devices[2]["ieee_address"]
    assert any(p["key"] == "Container ID" and p["value"] == "new-container-id" for p in recreated_devices[2]["properties"])


async def test_fetch_uses_api_key_and_only_read_only_allowlisted_paths(monkeypatch) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/api/endpoints":
            assert request.url.params.get("excludeSnapshots") == "true"
            return httpx.Response(200, json=[{
                "Id": 2, "Name": "Docker host", "Type": 1, "ContainerEngine": "docker",
                "AzureCredentials": {"AuthenticationKey": "must-not-persist"},
                "EdgeKey": "must-not-persist",
            }])
        if request.url.path == "/api/stacks":
            filters = json.loads(request.url.params["filters"])
            assert filters == {"EndpointID": 2}
            return httpx.Response(200, json=[{
                "Id": 5, "EndpointId": 2, "Name": "monitoring", "Type": 2, "Status": 1,
                "Env": [{"name": "TOKEN", "value": "must-not-persist"}],
                "GitConfig": {"Authentication": {"Password": "must-not-persist"}},
            }])
        if request.url.path == "/api/endpoints/2/docker/containers/json":
            assert request.url.params.get("all") == "1"
            return httpx.Response(200, json=[{
                "Id": "container-id-123",
                "Names": ["/prometheus"],
                "Image": "prom/prometheus:latest",
                "State": "running",
                "Labels": {
                    "com.docker.compose.project": "monitoring",
                    "com.docker.compose.service": "prometheus",
                    "private.token": "must-not-persist",
                },
                "Ports": [{"PrivatePort": 9090, "PublicPort": 9090, "Type": "tcp"}],
            }])
        raise AssertionError(f"Unexpected Portainer API path: {request.url.path}")

    original_client = httpx.AsyncClient

    def mock_client(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return original_client(**kwargs)

    monkeypatch.setattr(svc.httpx, "AsyncClient", mock_client)
    instance = PortainerInstance(
        name="lab", url="https://portainer.lan:9443", api_key="ptr-unit-test", verify_tls=True
    )
    snapshot = await svc.fetch_portainer_inventory([instance])

    assert snapshot.instance_count == 1
    assert snapshot.environment_count == 1
    assert snapshot.stack_count == 1
    assert snapshot.container_count == 1
    assert all(request.headers.get("X-API-Key") == "ptr-unit-test" for request in seen)
    assert {request.url.path for request in seen} == {
        "/api/endpoints",
        "/api/stacks",
        "/api/endpoints/2/docker/containers/json",
    }
    assert "must-not-persist" not in repr(snapshot.devices)
    assert "private.token" not in repr(snapshot.devices)
