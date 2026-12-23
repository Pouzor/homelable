"""Read-only Portainer API client and normalization for the Device Inventory.

The importer reads environment metadata, stack metadata, and the Docker
containers-list endpoint only. It never requests stack files, container
inspect data, environment variables, secrets, or management endpoints.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from typing import Any

import httpx

from app.core.config import PortainerInstance

logger = logging.getLogger(__name__)
_TIMEOUT = httpx.Timeout(20.0, connect=8.0)


class PortainerApiError(ConnectionError):
    """Sanitized Portainer connection or permission error."""


@dataclass(frozen=True)
class PortainerInventory:
    devices: list[dict[str, Any]]
    links: list[tuple[str, str]]
    instance_count: int
    environment_count: int
    stack_count: int
    container_count: int
    notice: str | None = None


def _slug(value: str) -> str:
    value = re.sub(r"[^a-z0-9._-]+", "-", value.casefold()).strip("-")
    return value or "portainer"


def _property(key: str, value: Any) -> dict[str, Any]:
    # Inventory properties are hidden by default, as for the other importers.
    return {"key": key, "value": str(value), "visible": False}


def _rows(body: Any, label: str) -> list[dict[str, Any]]:
    if isinstance(body, list):
        return [row for row in body if isinstance(row, dict)]
    raise PortainerApiError(f"Portainer returned an unexpected {label} response")


def _int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _is_docker_environment(endpoint: dict[str, Any]) -> bool:
    engine = str(endpoint.get("ContainerEngine") or "").casefold()
    endpoint_type = _int(endpoint.get("Type"))
    # 1 is local Docker, 2 is Docker Agent and 4 is Edge Agent. Type 4 can
    # also represent an Edge Kubernetes endpoint, so require ContainerEngine.
    if endpoint_type not in {1, 2, 4}:
        return False
    if endpoint_type == 4 and not engine:
        return False
    if engine:
        return engine == "docker"
    return endpoint_type in {1, 2}


def _project_endpoint(endpoint: dict[str, Any]) -> dict[str, Any]:
    """Discard endpoint response fields not needed for an inventory record."""
    allowed = ("Id", "Name", "Type", "ContainerEngine", "Status")
    return {key: endpoint[key] for key in allowed if key in endpoint}


def _project_stack(stack: dict[str, Any]) -> dict[str, Any]:
    """Keep only non-secret stack metadata; never retain Env or GitConfig."""
    allowed = ("Id", "EndpointId", "Name", "Type", "Status", "EntryPoint")
    return {key: stack[key] for key in allowed if key in stack}


def _project_container(container: dict[str, Any]) -> dict[str, Any]:
    """Keep only selected container-list fields and Compose/Portainer labels."""
    allowed_labels = (
        "com.docker.compose.project",
        "com.docker.compose.service",
        "com.docker.stack.namespace",
        "io.portainer.stack.name",
    )
    labels = container.get("Labels")
    safe_labels = (
        {key: labels[key] for key in allowed_labels if key in labels}
        if isinstance(labels, dict)
        else {}
    )
    allowed_fields = ("Id", "Names", "Image", "State", "Ports")
    projected = {key: container[key] for key in allowed_fields if key in container}
    projected["Labels"] = safe_labels
    return projected


def _container_name(container: dict[str, Any]) -> str:
    names = container.get("Names")
    if isinstance(names, list) and names:
        return str(names[0]).lstrip("/") or str(container.get("Id", ""))[:12]
    return str(container.get("Id", ""))[:12]


def _ports(container: dict[str, Any]) -> str | None:
    rows = container.get("Ports")
    if not isinstance(rows, list):
        return None
    formatted: list[str] = []
    for row in rows:
        if not isinstance(row, dict) or not row.get("PrivatePort"):
            continue
        private = str(row["PrivatePort"])
        protocol = str(row.get("Type") or "tcp")
        public = row.get("PublicPort")
        if public:
            host = str(row.get("IP") or "0.0.0.0")
            formatted.append(f"{host}:{public}->{private}/{protocol}")
        else:
            formatted.append(f"{private}/{protocol}")
    return ", ".join(dict.fromkeys(formatted)) or None


def build_inventory(
    instance_name: str,
    endpoints: list[dict[str, Any]],
    stacks: list[dict[str, Any]],
    containers_by_endpoint: dict[int, list[dict[str, Any]]],
) -> tuple[list[dict[str, Any]], list[tuple[str, str]], int, int]:
    """Normalize endpoints, stacks and containers into stable inventory records."""
    prefix = _slug(instance_name)
    devices: list[dict[str, Any]] = []
    links: list[tuple[str, str]] = []
    stack_count = 0
    container_count = 0

    for endpoint in endpoints:
        endpoint_id = _int(endpoint.get("Id"))
        if endpoint_id is None:
            continue
        endpoint_name = str(endpoint.get("Name") or f"Environment {endpoint_id}")
        engine = str(endpoint.get("ContainerEngine") or "docker").casefold()
        host_ieee = f"portainer-{prefix}-endpoint-{endpoint_id}"
        devices.append({
            "ieee_address": host_ieee,
            "hostname": endpoint_name,
            "label": f"{instance_name} / {endpoint_name}",
            "type": "docker_host",
            "vendor": "Portainer",
            "model": engine,
            "properties": [
                _property("Portainer instance", instance_name),
                _property("Endpoint ID", endpoint_id),
                _property("Environment type", engine),
            ],
        })

        endpoint_stacks = [
            stack for stack in stacks
            if _int(stack.get("EndpointId")) == endpoint_id and _int(stack.get("Id")) is not None
        ]
        stacks_by_name: dict[str, str] = {}
        for stack in endpoint_stacks:
            stack_id = _int(stack.get("Id"))
            stack_name = str(stack.get("Name") or f"Stack {stack_id}")
            stack_ieee = f"portainer-{prefix}-endpoint-{endpoint_id}-stack-{stack_id}"
            status_value = _int(stack.get("Status"))
            status = {1: "active", 2: "inactive"}.get(status_value or -1, str(status_value or "unknown"))
            props = [
                _property("Portainer instance", instance_name),
                _property("Stack ID", stack_id),
                _property("Stack type", stack.get("Type", "unknown")),
                _property("Stack status", status),
            ]
            if stack.get("EntryPoint"):
                props.append(_property("Compose entry point", stack["EntryPoint"]))
            devices.append({
                "ieee_address": stack_ieee,
                "hostname": stack_name,
                "label": stack_name,
                "type": "generic",
                "vendor": "Portainer",
                "model": "Stack",
                "properties": props,
            })
            links.append((host_ieee, stack_ieee))
            stacks_by_name[stack_name.casefold()] = stack_ieee
            stack_count += 1

        for container in containers_by_endpoint.get(endpoint_id, []):
            container_id = str(container.get("Id") or "")
            if not container_id:
                continue
            name = _container_name(container)
            labels = container.get("Labels")
            labels = labels if isinstance(labels, dict) else {}
            project = (
                labels.get("com.docker.compose.project")
                or labels.get("com.docker.stack.namespace")
                or labels.get("io.portainer.stack.name")
            )
            compose_service = labels.get("com.docker.compose.service")
            # Container IDs change when Docker recreates a container. Its name is
            # unique within an environment and is the more useful inventory key.
            container_ieee = f"portainer-{prefix}-endpoint-{endpoint_id}-container-{_slug(name)}"
            image = str(container.get("Image") or "")
            state = str(container.get("State") or "unknown")
            props = [
                _property("Portainer instance", instance_name),
                _property("Container ID", container_id),
                _property("Image", image),
                _property("State", state),
            ]
            ports = _ports(container)
            if ports:
                props.append(_property("Ports", ports))
            if compose_service:
                props.append(_property("Compose service", compose_service))
            if project:
                props.append(_property("Compose project", project))
            devices.append({
                "ieee_address": container_ieee,
                "hostname": name,
                "label": name,
                "type": "docker_container",
                "vendor": "Docker",
                "model": image or None,
                "properties": props,
            })
            parent = stacks_by_name.get(str(project).casefold()) if project else None
            links.append((parent or host_ieee, container_ieee))
            container_count += 1

    return devices, list(dict.fromkeys(links)), stack_count, container_count


async def _get(
    client: httpx.AsyncClient,
    base_url: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    instance_name: str,
) -> Any:
    try:
        response = await client.get(f"{base_url}{path}", params=params)
    except httpx.TimeoutException as exc:
        raise PortainerApiError(f"Portainer '{instance_name}' timed out") from exc
    except httpx.ConnectError as exc:
        if "CERTIFICATE_VERIFY_FAILED" in str(exc):
            raise PortainerApiError(
                f"TLS certificate verification failed for Portainer '{instance_name}'"
            ) from exc
        raise PortainerApiError(f"Cannot reach Portainer '{instance_name}' over HTTPS") from exc
    except httpx.HTTPError as exc:
        raise PortainerApiError(f"HTTP transport error talking to Portainer '{instance_name}'") from exc

    if response.status_code == 204:
        return []
    if response.status_code == 401:
        raise PortainerApiError(f"Portainer '{instance_name}' rejected the API key")
    if response.status_code == 403:
        raise PortainerApiError(
            f"Portainer '{instance_name}' denied read access to {path}; check the API user's permissions"
        )
    if response.status_code == 404:
        raise PortainerApiError(f"Portainer '{instance_name}' does not expose API path {path}")
    if response.status_code != 200:
        raise PortainerApiError(f"Portainer '{instance_name}' answered HTTP {response.status_code} to {path}")
    try:
        return response.json()
    except ValueError as exc:
        raise PortainerApiError(f"Portainer '{instance_name}' returned invalid JSON for {path}") from exc


async def fetch_portainer_inventory(instances: list[PortainerInstance]) -> PortainerInventory:
    """Read each configured Portainer server and its accessible Docker environments."""
    devices: list[dict[str, Any]] = []
    links: list[tuple[str, str]] = []
    notices: list[str] = []
    environment_count = stack_count = container_count = 0
    connected_instances = 0

    for instance in instances:
        base_url = instance.url.rstrip("/")
        try:
            async with httpx.AsyncClient(
                headers={"X-API-Key": instance.api_key},
                verify=instance.verify_tls,
                timeout=_TIMEOUT,
                follow_redirects=False,
            ) as client:
                raw_endpoints = _rows(
                    await _get(
                        client,
                        base_url,
                        "/api/endpoints",
                        params={"excludeSnapshots": "true"},
                        instance_name=instance.name,
                    ),
                    "environment list",
                )
                # The endpoint response may contain Edge keys, TLS material or
                # Azure credentials. Project immediately to the required fields.
                endpoints = [_project_endpoint(row) for row in raw_endpoints]
                del raw_endpoints
                connected_instances += 1
                usable_endpoints: list[dict[str, Any]] = []
                stacks_for_endpoints: list[dict[str, Any]] = []
                containers_by_endpoint: dict[int, list[dict[str, Any]]] = {}
                for endpoint in endpoints:
                    endpoint_id = _int(endpoint.get("Id"))
                    if endpoint_id is None or not _is_docker_environment(endpoint):
                        continue
                    usable_endpoints.append(endpoint)

                    # Only query stacks for endpoints returned by the caller-authorized
                    # /api/endpoints list. Stack responses can contain Env and GitConfig
                    # secrets; avoid an unfiltered instance-wide stack-list request.
                    try:
                        raw_endpoint_stacks = _rows(
                            await _get(
                                client,
                                base_url,
                                "/api/stacks",
                                params={"filters": json.dumps({"EndpointID": endpoint_id})},
                                instance_name=instance.name,
                            ),
                            "stack list",
                        )
                        # Stack responses may include Env and GitConfig secrets.
                        stacks_for_endpoints.extend(_project_stack(row) for row in raw_endpoint_stacks)
                        del raw_endpoint_stacks
                    except PortainerApiError as exc:
                        notices.append(
                            f"{instance.name} / {endpoint.get('Name') or endpoint_id}: stacks could not be read ({exc})"
                        )

                    try:
                        raw_containers = _rows(
                            await _get(
                                client,
                                base_url,
                                f"/api/endpoints/{endpoint_id}/docker/containers/json",
                                params={"all": 1},
                                instance_name=instance.name,
                            ),
                            "container list",
                        )
                        containers_by_endpoint[endpoint_id] = [
                            _project_container(row) for row in raw_containers
                        ]
                        del raw_containers
                    except PortainerApiError as exc:
                        notices.append(f"{instance.name} / {endpoint.get('Name') or endpoint_id}: {exc}")
                        containers_by_endpoint[endpoint_id] = []

                built, built_links, endpoint_stacks, endpoint_containers = build_inventory(
                    instance.name, usable_endpoints, stacks_for_endpoints, containers_by_endpoint
                )
                devices.extend(built)
                links.extend(built_links)
                environment_count += len(usable_endpoints)
                stack_count += endpoint_stacks
                container_count += endpoint_containers
        except PortainerApiError as exc:
            notices.append(str(exc))

    if not devices:
        details = "; ".join(notices[:3])
        suffix = f" Details: {details}" if details else ""
        raise PortainerApiError(
            "No accessible Portainer Docker environments were found. Check HTTPS URLs, API keys "
            "and read permissions." + suffix
        )

    return PortainerInventory(
        devices=devices,
        links=list(dict.fromkeys(links)),
        instance_count=connected_instances,
        environment_count=environment_count,
        stack_count=stack_count,
        container_count=container_count,
        notice="; ".join(notices) if notices else None,
    )
