"""The node ↔ Device Inventory link: matching, merging, and the 3.3.0 backfill.

The inventory row owns the device facts; a node owns how the device is drawn.
These tests pin the rules that make one device end up as one row even when it
was drawn on several canvases.
"""
import json
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy import select, text

from app.db.models import Design, InventoryDevice, Node
from app.services.inventory_sync import (
    backfill_node_devices,
    changed_facts,
    find_device_for,
    hydrated_node,
    link_facts,
    merge_facts_into_device,
    merge_properties,
    merge_services,
    normalize_view_key,
    seed_node_views,
)


def _now(offset_minutes: int = 0) -> datetime:
    return datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc) + timedelta(minutes=offset_minutes)


async def _design(db_session, name="Net") -> str:
    design = Design(id=str(uuid.uuid4()), name=name)
    db_session.add(design)
    await db_session.commit()
    return design.id


def _node(design_id: str, **kwargs) -> Node:
    payload = {
        "id": str(uuid.uuid4()),
        "label": "n",
        "type": "server",
        "pos_x": 0.0,
        "pos_y": 0.0,
        "design_id": design_id,
    }
    payload.update(kwargs)
    return Node(**payload)


# --- pure merge rules -------------------------------------------------------


class TestMergeRules:
    def test_properties_union_on_key_with_incoming_winning(self):
        base = [{"key": "Rack", "value": "A1", "icon": None, "visible": True}]
        incoming = [
            {"key": "rack", "value": "B2", "icon": None, "visible": False},
            {"key": "Owner", "value": "me", "icon": None, "visible": True},
        ]
        out = merge_properties(base, incoming)
        assert [p["value"] for p in out] == ["B2", "me"]
        # Existing keys keep their position — a user's ordering survives.
        assert out[0]["key"] == "Rack"
        assert out[0]["visible"] is False

    def test_properties_keep_established_value_when_incoming_is_blank(self):
        out = merge_properties(
            [{"key": "Rack", "value": "A1", "icon": "Server", "visible": True}],
            [{"key": "Rack", "value": "", "icon": None, "visible": True}],
        )
        assert out[0]["value"] == "A1"
        assert out[0]["icon"] == "Server"

    def test_services_union_on_port_and_protocol(self):
        base = [{"port": 22, "protocol": "tcp", "service_name": "ssh"}]
        incoming = [
            {"port": 22, "protocol": "tcp", "service_name": "SSH", "icon": "Terminal"},
            {"port": 80, "protocol": "tcp", "service_name": "http"},
        ]
        out = merge_services(base, incoming)
        assert len(out) == 2
        assert out[0]["icon"] == "Terminal"
        assert out[1]["port"] == 80

    def test_a_renamed_service_is_not_duplicated_by_the_next_scan(self):
        """Issue #469: identity is the port, not the name the scanner guessed.

        The user renamed 3001/tcp from "Uptime Kuma" to "Homepage"; the rescan
        fingerprints the same port and offers its own guess again.
        """
        base = [{"port": 3001, "protocol": "tcp", "service_name": "Homepage"}]
        incoming = [{"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"}]
        out = merge_services(base, incoming, discovered=True)
        assert len(out) == 1
        assert out[0]["service_name"] == "Homepage"

    def test_a_scan_still_names_a_service_that_never_had_one(self):
        out = merge_services(
            [{"port": 3001, "protocol": "tcp"}],
            [{"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"}],
            discovered=True,
        )
        assert len(out) == 1
        assert out[0]["service_name"] == "Uptime Kuma"

    def test_a_user_edit_still_renames_a_service(self):
        """The guard is for scanner output only — an edit is an edit."""
        out = merge_services(
            [{"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"}],
            [{"port": 3001, "protocol": "tcp", "service_name": "Homepage"}],
        )
        assert len(out) == 1
        assert out[0]["service_name"] == "Homepage"

    def test_a_scan_refreshes_facts_that_are_not_curated(self):
        """Only name, icon and category are the user's; the rest is observation."""
        out = merge_services(
            [{"port": 3001, "protocol": "tcp", "service_name": "Homepage", "path": "/old"}],
            [{"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma", "path": "/new"}],
            discovered=True,
        )
        assert out[0]["service_name"] == "Homepage"
        assert out[0]["path"] == "/new"

    def test_duplicates_already_on_the_row_collapse_on_the_next_merge(self):
        """Rows written before the #469 fix heal without a migration.

        First entry wins: the user's rename was there before the scan appended
        its guess underneath it.
        """
        base = [
            {"port": 3001, "protocol": "tcp", "service_name": "Homepage", "icon": "House"},
            {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"},
            {"port": 9090, "protocol": "tcp", "service_name": "Watchtower"},
            {"port": 9090, "protocol": "tcp", "service_name": "Prometheus"},
        ]
        out = merge_services(base, None)
        assert [s["service_name"] for s in out] == ["Homepage", "Watchtower"]
        assert out[0]["icon"] == "House"

    def test_port_less_services_still_key_on_their_name(self):
        """Nothing else tells two of them apart — they must not collapse."""
        base = [{"protocol": "tcp", "service_name": "Vaultwarden", "host": "vault.lan"}]
        incoming = [{"protocol": "tcp", "service_name": "Gitea", "host": "git.lan"}]
        out = merge_services(base, incoming)
        assert len(out) == 2
        assert [s["service_name"] for s in out] == ["Vaultwarden", "Gitea"]

    def test_the_same_port_on_udp_and_tcp_stays_two_services(self):
        out = merge_services(
            [{"port": 53, "protocol": "tcp", "service_name": "dns"}],
            [{"port": 53, "protocol": "udp", "service_name": "dns"}],
        )
        assert len(out) == 2


    def test_two_sites_on_one_port_are_two_services(self):
        """A reverse proxy serves several hosts on 443, and each is its own.

        The port was the whole of a service's identity, so the second collapsed
        into the first and was gone from the row on the next save (issue #503).
        """
        out = merge_services(
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole",
              "host": "192.168.1.3", "path": "/admin"}],
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole",
              "host": "pihole.domain.ch", "path": "/admin"}],
        )
        assert len(out) == 2
        assert [s["host"] for s in out] == ["192.168.1.3", "pihole.domain.ch"]

    def test_two_paths_on_one_host_are_two_services(self):
        """A path-routed proxy is told apart by the path alone."""
        out = merge_services(
            [{"port": 443, "protocol": "tcp", "service_name": "Photos",
              "host": "nas.lan", "path": "/photos"}],
            [{"port": 443, "protocol": "tcp", "service_name": "Files",
              "host": "nas.lan", "path": "/files"}],
        )
        assert len(out) == 2
        assert [s["service_name"] for s in out] == ["Photos", "Files"]

    def test_a_path_is_anchored_before_it_is_compared(self):
        """`admin` and `/admin` reach the same URL, so they are one service."""
        out = merge_services(
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "path": "admin"}],
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "path": "/admin"}],
        )
        assert len(out) == 1

    def test_a_host_is_compared_case_insensitively(self):
        """A hostname is a hostname however it was typed."""
        out = merge_services(
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "host": "PiHole.LAN"}],
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "host": "pihole.lan"}],
        )
        assert len(out) == 1

    def test_a_scan_never_duplicates_a_service_carrying_a_host_override(self):
        """fingerprint_ports knows a port; it never knows the site served on it."""
        out = merge_services(
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "host": "pihole.lan"}],
            [{"port": 443, "protocol": "tcp", "service_name": "https", "icon": "Globe"}],
            discovered=True,
        )
        assert len(out) == 1
        assert out[0]["host"] == "pihole.lan"
        assert out[0]["service_name"] == "Pi-hole"
        assert out[0]["icon"] == "Globe"

    def test_a_scan_lands_on_one_site_and_never_adds_a_third(self):
        """Two sites on one port, one scan hit: it refreshes one of them."""
        out = merge_services(
            [
                {"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "host": "a.lan"},
                {"port": 443, "protocol": "tcp", "service_name": "Gitea", "host": "b.lan"},
            ],
            [{"port": 443, "protocol": "tcp", "service_name": "https"}],
            discovered=True,
        )
        assert len(out) == 2
        assert [s["host"] for s in out] == ["a.lan", "b.lan"]

    def test_a_new_site_is_added_once_the_ones_on_the_port_are_taken(self):
        """The fallback hands over each entry once; what is left is a new service."""
        out = merge_services(
            [{"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "host": "a.lan"}],
            [
                {"port": 443, "protocol": "tcp", "service_name": "Pi-hole", "host": "a.lan"},
                {"port": 443, "protocol": "tcp", "service_name": "Gitea", "host": "b.lan"},
            ],
        )
        assert len(out) == 2
        assert [s["host"] for s in out] == ["a.lan", "b.lan"]

    def test_a_scan_never_repaints_an_icon_the_user_picked(self):
        """Every "Scan network" used to overwrite a hand-picked brand icon."""
        base = [
            {"port": 80, "protocol": "tcp", "service_name": "http",
             "icon": "brand:pihole", "category": "network"},
        ]
        # What fingerprint_ports returns for the same port: its own guess.
        incoming = [
            {"port": 80, "protocol": "tcp", "service_name": "http",
             "icon": "Globe", "category": "web"},
        ]
        out = merge_services(base, incoming, discovered=True)
        assert len(out) == 1
        assert out[0]["icon"] == "brand:pihole"
        assert out[0]["category"] == "network"

    def test_a_scan_still_fills_an_icon_the_service_never_had(self):
        out = merge_services(
            [{"port": 80, "protocol": "tcp", "service_name": "http"}],
            [{"port": 80, "protocol": "tcp", "service_name": "http",
              "icon": "Globe", "category": "web"}],
            discovered=True,
        )
        assert out[0]["icon"] == "Globe"
        assert out[0]["category"] == "web"

    def test_a_user_edit_still_changes_the_icon(self):
        """The guard is for scanner output only — an edit is an edit."""
        out = merge_services(
            [{"port": 80, "protocol": "tcp", "service_name": "http", "icon": "Globe"}],
            [{"port": 80, "protocol": "tcp", "service_name": "http", "icon": "brand:pihole"}],
        )
        assert out[0]["icon"] == "brand:pihole"

    def test_services_keep_an_established_icon_when_incoming_has_none(self):
        """A blank field is silence, not a reset — mirrors merge_properties."""
        out = merge_services(
            [{"port": 80, "protocol": "tcp", "service_name": "http", "icon": "brand:pihole"}],
            [{"port": 80, "protocol": "tcp", "service_name": "http", "icon": None}],
        )
        assert out[0]["icon"] == "brand:pihole"


class TestMergeLiveStatus:
    def test_none_checker_status_can_be_updated_repeatedly(self):
        device = InventoryDevice(check_method="none", status_live="online")
        for status in ("offline", "online"):
            merge_facts_into_device(device, {"status": status}, overwrite_scalars=True, replace_lists=False)
            assert device.status_live == status

    @pytest.mark.parametrize("check_method", ["ping", None, ""])
    def test_other_check_methods_keep_known_status(self, check_method):
        device = InventoryDevice(check_method=check_method, status_live="online")
        merge_facts_into_device(device, {"status": "offline"}, overwrite_scalars=True, replace_lists=False)
        assert device.status_live == "online"

    def test_gap_fill_keeps_known_status_without_checker(self):
        device = InventoryDevice(check_method="none", status_live="online")
        merge_facts_into_device(device, {"status": "offline"}, overwrite_scalars=False, replace_lists=False)
        assert device.status_live == "online"

    @pytest.mark.parametrize(
        ("initial_method", "incoming_method", "expected_status"),
        [("ping", "none", "offline"), (None, "none", "offline"), ("none", "ping", "online")],
    )
    def test_status_uses_check_method_from_same_update(self, initial_method, incoming_method, expected_status):
        device = InventoryDevice(check_method=initial_method, status_live="online")
        merge_facts_into_device(
            device,
            {"check_method": incoming_method, "status": "offline"},
            overwrite_scalars=True,
            replace_lists=False,
        )
        assert device.check_method == incoming_method
        assert device.status_live == expected_status


class TestChangedFacts:
    """What a save is allowed to write: its edit, not its whole snapshot."""

    def test_an_unchanged_snapshot_writes_nothing(self):
        device = InventoryDevice(
            id="d-1",
            label="NAS",
            type="nas",
            hostname="nas.lan",
            ip="10.0.0.5",
            notes="in the garage",
            status_live="online",
            properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
        )
        facts = {
            "label": "NAS",
            "type": "nas",
            "hostname": "nas.lan",
            "ip": "10.0.0.5",
            "notes": "in the garage",
            "status": "online",
            "properties": [{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            "services": [{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
        }
        assert changed_facts(device, facts) == {}

    def test_only_the_edited_field_survives(self):
        device = InventoryDevice(id="d-1", hostname="nas.lan", ip="10.0.0.5", notes="old")
        facts = {"hostname": "nas.lan", "ip": "10.0.0.5", "notes": "new"}
        assert changed_facts(device, facts) == {"notes": "new"}

    def test_a_blank_incoming_value_is_not_a_change(self):
        # A blank never clears an established value, so it is not an edit either.
        device = InventoryDevice(id="d-1", hostname="nas.lan", notes="keep me")
        assert changed_facts(device, {"hostname": "", "notes": None}) == {}

    def test_a_changed_list_is_sent_whole(self):
        device = InventoryDevice(
            id="d-1",
            properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
        )
        facts = {
            "properties": [],
            "services": [{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
        }
        # Replace semantics need the full list, and the untouched one stays out.
        assert changed_facts(device, facts) == {"properties": []}

    @pytest.mark.parametrize("check_method", ["ping", "none"])
    def test_live_status_only_fills_a_row_never_checked(self, check_method):
        unknown = InventoryDevice(id="d-1", status_live="unknown")
        assert changed_facts(unknown, {"status": "online"}) == {"status": "online"}
        checked = InventoryDevice(id="d-2", check_method=check_method, status_live="offline")
        # A stale canvas must not reset known status, even without a checker.
        assert changed_facts(checked, {"status": "online"}) == {}


# --- matching ---------------------------------------------------------------


class TestFindDeviceFor:
    @pytest.mark.asyncio
    async def test_prefers_ieee_over_ip_and_mac(self, db_session):
        by_ip = InventoryDevice(id="d-ip", ip="10.0.0.5")
        by_ieee = InventoryDevice(id="d-ieee", ieee_address="0xAAA")
        db_session.add_all([by_ip, by_ieee])
        await db_session.commit()

        found = await find_device_for(db_session, ip="10.0.0.5", mac=None, ieee="0xAAA")
        assert found is not None and found.id == "d-ieee"

    @pytest.mark.asyncio
    async def test_matches_one_address_out_of_a_comma_list(self, db_session):
        device = InventoryDevice(id="d-1", ip="10.0.0.5, fd00::1")
        db_session.add(device)
        await db_session.commit()

        found = await find_device_for(db_session, ip="fd00::1", mac=None, ieee=None)
        assert found is not None and found.id == "d-1"

    @pytest.mark.asyncio
    async def test_does_not_match_a_longer_address_with_the_same_prefix(self, db_session):
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.40"))
        await db_session.commit()

        assert await find_device_for(db_session, ip="10.0.0.4", mac=None, ieee=None) is None

    @pytest.mark.asyncio
    async def test_matches_a_hidden_row_rather_than_minting_a_second(self, db_session):
        db_session.add(InventoryDevice(id="d-hidden", ip="10.0.0.5", status="hidden"))
        await db_session.commit()

        found = await find_device_for(db_session, ip="10.0.0.5", mac=None, ieee=None)
        assert found is not None and found.id == "d-hidden"

    @pytest.mark.asyncio
    async def test_matches_an_ieee_written_in_another_case(self, db_session):
        """One radio, one row: `ieee_address` is UNIQUE, so a case-sensitive
        match here would mint a second row the index then refuses."""
        db_session.add(InventoryDevice(id="d-1", ieee_address="0x00124b0022334455"))
        await db_session.commit()

        found = await find_device_for(
            db_session, ip=None, mac=None, ieee="0x00124B0022334455"
        )
        assert found is not None and found.id == "d-1"


class TestIeeeCollisions:
    """`device_inventory.ieee_address` is UNIQUE — a merge must never duplicate it."""

    @pytest.mark.asyncio
    async def test_an_address_another_row_owns_is_left_where_it_is(self, db_session):
        """The node is already linked, so identity is settled — the IEEE is not
        a reason to move it, and writing it here would violate the index."""
        design = await _design(db_session)
        db_session.add_all([
            InventoryDevice(id="d-radio", ieee_address="0xAAA"),
            InventoryDevice(id="d-host", ip="10.0.0.5"),
        ])
        node = _node(design, device_id="d-host")
        db_session.add(node)
        await db_session.commit()

        device = await link_facts(
            db_session, node, {"ip": "10.0.0.5", "ieee_address": "0xAAA"}, overwrite_scalars=True
        )
        await db_session.commit()

        assert device is not None and device.id == "d-host"
        assert device.ieee_address is None
        radio = await db_session.get(InventoryDevice, "d-radio")
        assert radio is not None and radio.ieee_address == "0xAAA"

    @pytest.mark.asyncio
    async def test_the_row_that_already_holds_it_keeps_writing_it(self, db_session):
        design = await _design(db_session)
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", ieee_address="0xAAA"))
        node = _node(design)
        db_session.add(node)
        await db_session.commit()

        device = await link_facts(
            db_session, node, {"ip": "10.0.0.5", "ieee_address": "0xAAA"}, overwrite_scalars=True
        )
        await db_session.commit()

        assert device is not None and device.ieee_address == "0xAAA"




class TestStatusOnLink:
    """A row a node draws is past the pending queue."""

    @pytest.mark.asyncio
    async def test_pending_row_is_approved_once_a_node_draws_it(self, db_session):
        design = await _design(db_session)
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", status="pending"))
        node = _node(design)
        db_session.add(node)
        await db_session.commit()

        device = await link_facts(db_session, node, {"ip": "10.0.0.5"})
        await db_session.commit()

        assert device is not None and device.status == "approved"

    @pytest.mark.asyncio
    async def test_hidden_row_stays_hidden(self, db_session):
        """The user hid it on purpose — drawing it does not undo that."""
        design = await _design(db_session)
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", status="hidden"))
        node = _node(design)
        db_session.add(node)
        await db_session.commit()

        device = await link_facts(db_session, node, {"ip": "10.0.0.5"})
        await db_session.commit()

        assert device is not None and device.status == "hidden"


class TestSourcesOnLink:
    """Drawing a discovered device adds ``canvas`` to its sources, never replaces them."""

    @pytest.mark.asyncio
    async def test_a_mesh_row_keeps_its_origin_when_a_node_draws_it(self, db_session):
        """Regression for #532: the Zigbee import leaves `discovery_sources` empty,
        and linking a node turned it into `["canvas"]` alone — the device then
        dropped out of the Zigbee filter and showed a CANVAS chip."""
        design = await _design(db_session)
        db_session.add(InventoryDevice(
            id="d-zb", ieee_address="0xAAAA", status="approved",
            discovery_source="zigbee", discovery_sources=[],
        ))
        node = _node(design, device_id="d-zb")
        db_session.add(node)
        await db_session.commit()

        device = await link_facts(db_session, node, {"label": "Lidl PC"})
        await db_session.commit()

        assert device is not None and device.discovery_sources == ["zigbee", "canvas"]

    @pytest.mark.asyncio
    async def test_a_row_already_filed_under_canvas_gets_its_origin_back(self, db_session):
        """Rows the bug already rewrote to `["canvas"]` heal on their next save."""
        design = await _design(db_session)
        db_session.add(InventoryDevice(
            id="d-zb", ieee_address="0xAAAA", status="approved",
            discovery_source="zigbee", discovery_sources=["canvas"],
        ))
        node = _node(design, device_id="d-zb")
        db_session.add(node)
        await db_session.commit()

        device = await link_facts(db_session, node, {"label": "Lidl PC"})
        await db_session.commit()

        assert device is not None and set(device.discovery_sources) == {"zigbee", "canvas"}

# --- the backfill -----------------------------------------------------------


class TestBackfill:
    """The 3.3.0 migration path.

    A pre-3.3.0 database still has the device columns on `nodes`; the backfill
    reads them with raw SQL (the model no longer declares them) and folds each
    node's view into an inventory row. These tests recreate that shape.
    """

    async def _legacy_nodes_table(self, db_session) -> None:
        """Re-add the pre-3.3.0 device columns to `nodes`."""
        for column, sql_type in (
            ("hostname", "VARCHAR"), ("ip", "VARCHAR"), ("mac", "VARCHAR"), ("os", "VARCHAR"),
            ("status", "VARCHAR"), ("check_method", "VARCHAR"), ("check_target", "VARCHAR"),
            ("services", "JSON"), ("notes", "TEXT"), ("cpu_count", "INTEGER"),
            ("cpu_model", "VARCHAR"), ("ram_gb", "FLOAT"), ("disk_gb", "FLOAT"),
            ("show_hardware", "BOOLEAN"), ("properties", "JSON"), ("ieee_address", "VARCHAR"),
            ("last_seen", "DATETIME"), ("last_scan", "DATETIME"), ("response_time_ms", "INTEGER"),
        ):
            await db_session.execute(text(f"ALTER TABLE nodes ADD COLUMN {column} {sql_type}"))
        await db_session.commit()

    async def _legacy_node(self, db_session, design_id: str, *, updated_at=None, **facts) -> str:
        node_id = str(uuid.uuid4())
        columns = {
            "id": node_id,
            "label": facts.pop("label", "n"),
            "type": facts.pop("type", "server"),
            "design_id": design_id,
            "pos_x": 0.0,
            "pos_y": 0.0,
            "container_mode": 0,
            "show_port_numbers": 0,
            "bottom_handles": 1,
            "top_handles": 1,
            "left_handles": 0,
            "right_handles": 0,
            "created_at": _now(0),
            "updated_at": updated_at or _now(0),
        }
        for key in ("services", "properties"):
            if key in facts:
                facts[key] = json.dumps(facts[key])
        columns.update(facts)
        names = ", ".join(columns)
        binds = ", ".join(f":{c}" for c in columns)
        await db_session.execute(text(f"INSERT INTO nodes ({names}) VALUES ({binds})"), columns)
        await db_session.commit()
        return node_id

    @pytest.mark.asyncio
    async def test_does_nothing_when_the_columns_are_already_gone(self, db_session):
        """A second boot: there is no legacy data left to read."""
        design = await _design(db_session)
        db_session.add(_node(design))
        await db_session.commit()

        assert await backfill_node_devices(db_session) == {"linked": 0, "created": 0, "merged": 0, "skipped": 0}

    @pytest.mark.asyncio
    async def test_links_a_node_to_its_existing_row(self, db_session):
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", hostname="nas"))
        await db_session.commit()
        node_id = await self._legacy_node(db_session, design, ip="10.0.0.5", label="NAS")

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats == {"linked": 1, "created": 0, "merged": 1, "skipped": 0}
        node = await db_session.get(Node, node_id)
        assert node is not None and node.device_id == "d-1"

    @pytest.mark.asyncio
    async def test_creates_a_row_for_a_node_no_scan_ever_saw(self, db_session):
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        node_id = await self._legacy_node(
            db_session, design, label="Dumb switch", type="switch", notes="under the desk"
        )

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats == {"linked": 1, "created": 1, "merged": 0, "skipped": 0}
        node = await db_session.get(Node, node_id)
        assert node is not None
        device = await db_session.get(InventoryDevice, node.device_id)
        assert device is not None
        assert device.label == "Dumb switch"
        assert device.type == "switch"
        assert device.notes == "under the desk"
        assert device.status == "approved"
        assert device.discovery_sources == ["canvas"]

    @pytest.mark.asyncio
    async def test_two_canvases_one_device_merge_into_one_row(self, db_session):
        """The whole point: the same host drawn twice becomes one inventory row."""
        await self._legacy_nodes_table(db_session)
        design_a = await _design(db_session, "A")
        design_b = await _design(db_session, "B")
        older = await self._legacy_node(
            db_session, design_a,
            ip="10.0.0.5", label="nas-old", hostname="nas.lan", notes="older note",
            properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
            updated_at=_now(0),
        )
        newer = await self._legacy_node(
            db_session, design_b,
            ip="10.0.0.5", label="nas-new", os="TrueNAS",
            properties=[{"key": "Owner", "value": "me", "icon": None, "visible": True}],
            services=[{"port": 80, "protocol": "tcp", "service_name": "http"}],
            updated_at=_now(30),
        )

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats["linked"] == 2
        node_a = await db_session.get(Node, older)
        node_b = await db_session.get(Node, newer)
        assert node_a is not None and node_b is not None
        assert node_a.device_id == node_b.device_id
        device = await db_session.get(InventoryDevice, node_a.device_id)
        assert device is not None
        # Scalars: most recent edit wins, blanks never wipe an established value.
        assert device.label == "nas-new"
        assert device.hostname == "nas.lan"
        assert device.os == "TrueNAS"
        assert device.notes == "older note"
        # Cumulative fields: union of both canvases.
        assert {p["key"] for p in device.properties} == {"Rack", "Owner"}
        assert {s["port"] for s in device.services} == {22, 80}

    @pytest.mark.asyncio
    async def test_leaves_canvas_furniture_alone(self, db_session):
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        for kind in ("group", "groupRect", "text"):
            await self._legacy_node(db_session, design, type=kind, label=kind)

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats["linked"] == 0
        assert (await db_session.execute(select(InventoryDevice))).scalars().all() == []

    @pytest.mark.asyncio
    async def test_carries_over_timestamps_stored_as_text(self, db_session):
        """The legacy columns are read with raw SQL, so SQLite hands the DATETIME
        ones back as strings. Writing one straight into the row raises
        ``TypeError: SQLite DateTime type only accepts Python datetime and date
        objects`` — which used to abort the whole backfill (issue #347)."""
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        node_id = await self._legacy_node(
            db_session,
            design,
            ip="10.0.0.5",
            label="Dockerhost",
            status="online",
            last_seen="2026-08-15 04:10:22.123456",
            last_scan="2026-08-15 04:00:00",
        )

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats == {"linked": 1, "created": 1, "merged": 0, "skipped": 0}
        node = await db_session.get(Node, node_id)
        assert node is not None
        device = await db_session.get(InventoryDevice, node.device_id)
        assert device is not None
        assert device.last_seen == datetime(2026, 8, 15, 4, 10, 22, 123456)
        assert device.last_scan == datetime(2026, 8, 15, 4, 0, 0)
        assert device.status_live == "online"

    @pytest.mark.asyncio
    async def test_a_stamp_it_cannot_parse_costs_only_the_stamp(self, db_session):
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        await self._legacy_node(db_session, design, ip="10.0.0.5", last_seen="not a date")

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats["linked"] == 1
        device = (await db_session.execute(select(InventoryDevice))).scalars().one()
        assert device.last_seen is None
        assert device.ip == "10.0.0.5"

    @pytest.mark.asyncio
    async def test_one_unwritable_node_does_not_cost_the_others_their_link(self, db_session, monkeypatch):
        """Whatever a single node raises — not only a constraint violation — the
        rest of the canvas still gets linked."""
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        await self._legacy_node(db_session, design, ip="10.0.0.5", label="good")
        await self._legacy_node(db_session, design, ip="10.0.0.6", label="bad")

        import app.services.inventory_sync as module

        real = module.link_facts

        async def link_facts(db, node, facts, **kwargs):
            if facts.get("ip") == "10.0.0.6":
                raise TypeError("SQLite DateTime type only accepts Python datetime")
            return await real(db, node, facts, **kwargs)

        monkeypatch.setattr(module, "link_facts", link_facts)

        stats = await module.backfill_node_devices(db_session)
        await db_session.commit()

        assert stats["linked"] == 1
        assert stats["skipped"] == 1
        devices = (await db_session.execute(select(InventoryDevice))).scalars().all()
        assert [d.ip for d in devices] == ["10.0.0.5"]

    @pytest.mark.asyncio
    async def test_fills_a_blank_row_a_stuck_canvas_save_created(self, db_session):
        """A save made while an earlier migration was stuck linked the node to a
        row minted from a blank UI. Those facts only exist in the legacy columns,
        and the drop is about to remove them — so fill the row before it does."""
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        db_session.add(InventoryDevice(id="d-blank", ip="", label="Dockerhost", services=[]))
        await db_session.commit()
        node_id = await self._legacy_node(
            db_session, design, label="Dockerhost", ip="192.168.0.42", hostname="clara.lan",
            notes="in the cupboard", services=[{"port": 443, "protocol": "tcp", "service_name": "https"}],
        )
        node = await db_session.get(Node, node_id)
        node.device_id = "d-blank"
        await db_session.commit()

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats["linked"] == 1
        device = await db_session.get(InventoryDevice, "d-blank")
        assert device is not None
        assert device.ip == "192.168.0.42"
        assert device.hostname == "clara.lan"
        assert device.notes == "in the cupboard"
        assert [s["service_name"] for s in device.services] == ["https"]

    @pytest.mark.asyncio
    async def test_leaves_a_linked_row_that_already_has_the_facts_alone(self, db_session):
        """The mirror of the above: a row a user has since edited is not reverted
        to what the node's abandoned columns still say."""
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        db_session.add(InventoryDevice(
            id="d-1", ip="192.168.0.99", hostname="renamed.lan",
            label="Dockerhost", type="docker_host",
        ))
        await db_session.commit()
        node_id = await self._legacy_node(
            db_session, design, ip="192.168.0.42", hostname="clara.lan", label="Dockerhost"
        )
        node = await db_session.get(Node, node_id)
        node.device_id = "d-1"
        await db_session.commit()

        stats = await backfill_node_devices(db_session)
        await db_session.commit()

        assert stats["linked"] == 0
        device = await db_session.get(InventoryDevice, "d-1")
        assert device is not None
        assert device.ip == "192.168.0.99"
        assert device.hostname == "renamed.lan"

    @pytest.mark.asyncio
    async def test_is_a_no_op_on_a_second_run(self, db_session):
        await self._legacy_nodes_table(db_session)
        design = await _design(db_session)
        await self._legacy_node(db_session, design, ip="10.0.0.5")

        first = await backfill_node_devices(db_session)
        await db_session.commit()
        second = await backfill_node_devices(db_session)
        await db_session.commit()

        assert first["linked"] == 1
        assert second == {"linked": 0, "created": 0, "merged": 0, "skipped": 0}
        rows = (await db_session.execute(select(InventoryDevice))).scalars().all()
        assert len(rows) == 1

    @pytest.mark.asyncio
    async def test_each_canvas_keeps_showing_what_it_showed(self, db_session):
        """The upgrade must not redraw a canvas.

        Two canvases drew the same host with different service lists, and the
        scanner's row for it holds a third the user never put on either. They
        converge on one row — so each node keeps a view of the subset it drew,
        and the scanner's guess appears on neither.
        """
        await self._legacy_nodes_table(db_session)
        ssh = {"port": 22, "protocol": "tcp", "service_name": "ssh"}
        https = {"port": 443, "protocol": "tcp", "service_name": "https"}
        kuma = {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"}
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", services=[kuma]))
        await db_session.commit()

        one, two = await _design(db_session, "Net"), await _design(db_session, "Rack")
        a = await self._legacy_node(db_session, one, ip="10.0.0.5", services=[ssh])
        b = await self._legacy_node(db_session, two, ip="10.0.0.5", services=[ssh, https])

        await backfill_node_devices(db_session)
        await db_session.commit()

        device = await db_session.get(InventoryDevice, "d-1")
        assert {s["service_name"] for s in device.services} == {"Uptime Kuma", "ssh", "https"}
        drawn = {}
        for node_id in (a, b):
            node = await db_session.get(Node, node_id)
            payload = hydrated_node(node, device)
            drawn[node_id] = [s["service_name"] for s in payload["services"] if s.get("visible", True)]
        assert drawn[a] == ["ssh"]
        assert drawn[b] == ["ssh", "https"]

    @pytest.mark.asyncio
    async def test_a_node_that_drew_no_service_keeps_drawing_none(self, db_session):
        """An empty legacy list is an answer: that canvas showed no services."""
        await self._legacy_nodes_table(db_session)
        db_session.add(
            InventoryDevice(
                id="d-1", ip="10.0.0.5",
                services=[{"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"}],
            )
        )
        await db_session.commit()
        design = await _design(db_session)
        node_id = await self._legacy_node(db_session, design, ip="10.0.0.5", services=[])

        await backfill_node_devices(db_session)
        await db_session.commit()

        node = await db_session.get(Node, node_id)
        device = await db_session.get(InventoryDevice, "d-1")
        payload = hydrated_node(node, device)
        assert [s.get("visible", True) for s in payload["services"]] == [False]


# --- routes -----------------------------------------------------------------


class TestRoutesKeepTheLinkInStep:
    @pytest.mark.asyncio
    async def test_creating_a_node_joins_the_matching_row(self, client: AsyncClient, headers, db_session):
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", hostname="nas", os="TrueNAS"))
        await db_session.commit()

        res = await client.post(
            "/api/v1/nodes",
            json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "force": True},
            headers=headers,
        )
        assert res.status_code == 201
        body = res.json()
        assert body["device_id"] == "d-1"
        # Hydrated from the row: the node never carried an OS.
        assert body["os"] == "TrueNAS"

    @pytest.mark.asyncio
    async def test_creating_furniture_creates_no_row(self, client: AsyncClient, headers, db_session):
        res = await client.post(
            "/api/v1/nodes", json={"type": "groupRect", "label": "Zone"}, headers=headers
        )
        assert res.status_code == 201
        assert res.json()["device_id"] is None
        rows = (await db_session.execute(select(InventoryDevice))).scalars().all()
        assert rows == []

    @pytest.mark.asyncio
    async def test_editing_a_node_writes_through_to_the_row(self, client: AsyncClient, headers, db_session):
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", hostname="nas"))
        await db_session.commit()
        node_id = (
            await client.post(
                "/api/v1/nodes",
                json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "force": True},
                headers=headers,
            )
        ).json()["id"]

        res = await client.patch(
            f"/api/v1/nodes/{node_id}",
            json={"hostname": "nas2.lan", "notes": "moved to the garage"},
            headers=headers,
        )
        assert res.status_code == 200

        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert device.hostname == "nas2.lan"
        assert device.notes == "moved to the garage"

    @pytest.mark.asyncio
    async def test_patching_one_list_leaves_the_other_alone(self, client: AsyncClient, headers, db_session):
        """Replace applies list by list — an unsent list is not blanked."""
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
                properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            )
        )
        await db_session.commit()
        node_id = (
            await client.post(
                "/api/v1/nodes",
                json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "force": True},
                headers=headers,
            )
        ).json()["id"]

        # properties only: services must survive untouched.
        res = await client.patch(
            f"/api/v1/nodes/{node_id}",
            json={"properties": [{"key": "Owner", "value": "me", "icon": None, "visible": True}]},
            headers=headers,
        )
        assert res.status_code == 200
        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert [p["key"] for p in device.properties] == ["Owner"]
        assert [s["port"] for s in device.services] == [22]

        # services only: the properties just written must survive in turn.
        res = await client.patch(
            f"/api/v1/nodes/{node_id}",
            json={"services": [{"port": 443, "protocol": "tcp", "service_name": "https"}]},
            headers=headers,
        )
        assert res.status_code == 200
        await db_session.refresh(device)
        assert [s["port"] for s in device.services] == [443]
        assert [p["key"] for p in device.properties] == ["Owner"]

    @pytest.mark.asyncio
    async def test_patching_a_list_empty_still_clears_it(self, client: AsyncClient, headers, db_session):
        """An explicit empty list is a deletion, not an omission."""
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            )
        )
        await db_session.commit()
        node_id = (
            await client.post(
                "/api/v1/nodes",
                json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "force": True},
                headers=headers,
            )
        ).json()["id"]

        res = await client.patch(f"/api/v1/nodes/{node_id}", json={"properties": []}, headers=headers)
        assert res.status_code == 200
        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert device.properties == []

    @pytest.mark.asyncio
    async def test_a_canvas_save_does_not_revert_an_inventory_edit(
        self, client: AsyncClient, headers, db_session
    ):
        """Regression: a save carries this canvas' edit, not its stale snapshot.

        The canvas payload holds a full copy of the device, hydrated when it
        loaded. Editing the device elsewhere and then saving the still-open
        canvas — for nothing but a moved node — must not roll the row back.
        """
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                label="NAS",
                type="nas",
                notes="old note",
                status="approved",
                properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            )
        )
        await db_session.commit()
        design_id = (await client.post("/api/v1/designs", json={"name": "A"}, headers=headers)).json()["id"]

        # What the canvas loaded and still holds in memory.
        stale = {
            "id": str(uuid.uuid4()),
            "type": "nas",
            "label": "NAS",
            "status": "unknown",
            "pos_x": 0,
            "pos_y": 0,
            "ip": "10.0.0.5",
            "notes": "old note",
            "properties": [{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
        }
        res = await client.post(
            "/api/v1/canvas/save",
            json={"design_id": design_id, "nodes": [stale], "edges": [], "viewport": {}},
            headers=headers,
        )
        assert res.status_code == 200

        # Meanwhile, in the Device Inventory modal.
        res = await client.patch(
            "/api/v1/scan/pending/d-1",
            json={
                "notes": "moved to the loft",
                "properties": [
                    {"key": "Rack", "value": "A1", "icon": None, "visible": True},
                    {"key": "Owner", "value": "me", "icon": None, "visible": True},
                ],
            },
            headers=headers,
        )
        assert res.status_code == 200

        # The canvas saves again — only the node position changed, so it claims
        # no device edit at all.
        res = await client.post(
            "/api/v1/canvas/save",
            json={
                "design_id": design_id,
                "nodes": [{**stale, "pos_x": 240, "changed_facts": []}],
                "edges": [],
                "viewport": {},
            },
            headers=headers,
        )
        assert res.status_code == 200

        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert device.notes == "moved to the loft"
        assert [p["key"] for p in device.properties] == ["Rack", "Owner"]

    @pytest.mark.asyncio
    async def test_a_canvas_save_still_writes_what_that_canvas_changed(
        self, client: AsyncClient, headers, db_session
    ):
        """The narrowing must not cost the write-through: an edit still lands."""
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", label="NAS", type="nas", notes="old note"))
        await db_session.commit()
        design_id = (await client.post("/api/v1/designs", json={"name": "A"}, headers=headers)).json()["id"]
        node = {
            "id": str(uuid.uuid4()),
            "type": "nas",
            "label": "NAS",
            "status": "unknown",
            "pos_x": 0,
            "pos_y": 0,
            "ip": "10.0.0.5",
            "notes": "old note",
        }
        await client.post(
            "/api/v1/canvas/save",
            json={"design_id": design_id, "nodes": [node], "edges": [], "viewport": {}},
            headers=headers,
        )

        res = await client.post(
            "/api/v1/canvas/save",
            json={
                "design_id": design_id,
                "nodes": [
                    {
                        **node,
                        "notes": "edited on the canvas",
                        "hostname": "nas.lan",
                        "changed_facts": ["notes", "hostname"],
                    }
                ],
                "edges": [],
                "viewport": {},
            },
            headers=headers,
        )
        assert res.status_code == 200

        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert device.notes == "edited on the canvas"
        assert device.hostname == "nas.lan"

    @pytest.mark.asyncio
    async def test_an_edit_writes_without_dragging_the_rest_of_the_snapshot(
        self, client: AsyncClient, headers, db_session
    ):
        """One edited fact lands; the stale fields beside it stay out of the write."""
        db_session.add(
            InventoryDevice(id="d-1", ip="10.0.0.5", label="NAS", type="nas", notes="old note")
        )
        await db_session.commit()
        design_id = (await client.post("/api/v1/designs", json={"name": "A"}, headers=headers)).json()["id"]
        node = {
            "id": str(uuid.uuid4()),
            "type": "nas",
            "label": "NAS",
            "status": "unknown",
            "pos_x": 0,
            "pos_y": 0,
            "ip": "10.0.0.5",
            "notes": "old note",
        }
        await client.post(
            "/api/v1/canvas/save",
            json={"design_id": design_id, "nodes": [node], "edges": [], "viewport": {}},
            headers=headers,
        )
        await client.patch("/api/v1/scan/pending/d-1", json={"notes": "moved to the loft"}, headers=headers)

        # The canvas renames the node; its `notes` copy is stale but unedited.
        await client.post(
            "/api/v1/canvas/save",
            json={
                "design_id": design_id,
                "nodes": [{**node, "label": "Big NAS", "changed_facts": ["label"]}],
                "edges": [],
                "viewport": {},
            },
            headers=headers,
        )

        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert device.label == "Big NAS"
        assert device.notes == "moved to the loft"

    @pytest.mark.asyncio
    async def test_a_client_that_tracks_no_changes_still_writes_its_facts(
        self, client: AsyncClient, headers, db_session
    ):
        """Backward compatible: an import or older client omits the field entirely."""
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5", notes="old note"))
        await db_session.commit()
        design_id = (await client.post("/api/v1/designs", json={"name": "A"}, headers=headers)).json()["id"]

        await client.post(
            "/api/v1/canvas/save",
            json={
                "design_id": design_id,
                "nodes": [
                    {
                        "id": str(uuid.uuid4()),
                        "type": "nas",
                        "label": "NAS",
                        "status": "unknown",
                        "pos_x": 0,
                        "pos_y": 0,
                        "ip": "10.0.0.5",
                        "notes": "from the import",
                    }
                ],
                "edges": [],
                "viewport": {},
            },
            headers=headers,
        )

        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert device.notes == "from the import"

    @pytest.mark.asyncio
    async def test_the_second_canvas_sees_the_first_canvas_edit(self, client: AsyncClient, headers, db_session):
        """No per-node overrides: one device, one set of facts, every canvas."""
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5"))
        await db_session.commit()
        design_a = (await client.post("/api/v1/designs", json={"name": "A"}, headers=headers)).json()["id"]
        design_b = (await client.post("/api/v1/designs", json={"name": "B"}, headers=headers)).json()["id"]
        node_a = (
            await client.post(
                "/api/v1/nodes",
                json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "design_id": design_a, "force": True},
                headers=headers,
            )
        ).json()["id"]
        await client.post(
            "/api/v1/nodes",
            json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "design_id": design_b, "force": True},
            headers=headers,
        )

        await client.patch(f"/api/v1/nodes/{node_a}", json={"ip": "10.0.0.9"}, headers=headers)

        canvas_b = (await client.get(f"/api/v1/canvas?design_id={design_b}", headers=headers)).json()
        assert canvas_b["nodes"][0]["ip"] == "10.0.0.9"

    @pytest.mark.asyncio
    async def test_the_wire_shape_the_mcp_server_reads_is_unchanged(
        self, client: AsyncClient, headers, db_session
    ):
        """`mcp/app/tools.py` reads the facts flat on the node — keep it that way.

        The MCP server is a thin proxy over these routes: `_slim_canvas` keeps
        `NODE_KEEP`, `_slim_node_summary` keeps label/type/status, and `get_node`
        looks a node up by label. None of it knows the inventory row exists, so
        the split must not show on the wire.
        """
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                hostname="nas.lan",
                mac="aa:bb:cc:dd:ee:ff",
                os="TrueNAS",
                notes="in the garage",
                cpu_count=8,
                cpu_model="Xeon",
                ram_gb=32.0,
                disk_gb=4000.0,
                services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
                properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
                status_live="online",
            )
        )
        await db_session.commit()
        design_id = (await client.post("/api/v1/designs", json={"name": "Net"}, headers=headers)).json()["id"]
        created = (
            await client.post(
                "/api/v1/nodes",
                json={
                    "type": "nas", "label": "NAS", "ip": "10.0.0.5",
                    "design_id": design_id, "force": True,
                },
                headers=headers,
            )
        ).json()

        # mcp `_slim_canvas` NODE_KEEP, plus what `_slim_node_summary` reads.
        expected = {
            "type": "nas",
            "label": "NAS",
            "ip": "10.0.0.5",
            "hostname": "nas.lan",
            "mac": "aa:bb:cc:dd:ee:ff",
            "os": "TrueNAS",
            "status": "online",
            "notes": "in the garage",
            "cpu_count": 8,
            "cpu_model": "Xeon",
            "ram_gb": 32.0,
            "disk_gb": 4000.0,
        }
        for source in (
            created,
            (await client.get(f"/api/v1/nodes/{created['id']}", headers=headers)).json(),
            (await client.get("/api/v1/nodes", headers=headers)).json()[0],
            (await client.get("/api/v1/canvas", headers=headers)).json()["nodes"][0],
            # mcp `get_node` falls back to a label lookup when given no id.
            (await client.get("/api/v1/nodes?label=NAS", headers=headers)).json()[0],
        ):
            assert {k: source[k] for k in expected} == expected
            assert source["services"] == [{"port": 22, "protocol": "tcp", "service_name": "ssh"}]
            assert source["properties"] == [
                {"key": "Rack", "value": "A1", "icon": None, "visible": True}
            ]
            assert "parent_id" in source

    @pytest.mark.asyncio
    async def test_deleting_a_node_keeps_the_device(self, client: AsyncClient, headers, db_session):
        db_session.add(InventoryDevice(id="d-1", ip="10.0.0.5"))
        await db_session.commit()
        node_id = (
            await client.post(
                "/api/v1/nodes",
                json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "force": True},
                headers=headers,
            )
        ).json()["id"]

        assert (await client.delete(f"/api/v1/nodes/{node_id}", headers=headers)).status_code == 204
        assert await db_session.get(InventoryDevice, "d-1") is not None

    @pytest.mark.asyncio
    async def test_approving_a_device_links_instead_of_copying(self, client: AsyncClient, headers, db_session):
        db_session.add(
            InventoryDevice(id="d-1", ip="10.0.0.5", hostname="nas", suggested_type="nas", status="pending")
        )
        await db_session.commit()

        res = await client.post(
            "/api/v1/scan/pending/d-1/approve",
            json={"type": "nas", "label": "NAS", "ip": "10.0.0.5", "status": "unknown"},
            headers=headers,
        )
        assert res.status_code == 200
        node = await db_session.get(Node, res.json()["node_id"])
        assert node is not None and node.device_id == "d-1"


class TestPerNodeView:
    """Order and visibility belong to the node, the facts to the row.

    The same device drawn on two canvases is one inventory row, so without a
    per-node view every canvas showing it inherits every service a scan ever
    fingerprinted and every property any other canvas added.
    """

    async def _node_on(self, client, headers, design_id: str, **payload) -> dict:
        body = {"type": "nas", "label": "NAS", "ip": "10.0.0.5", "design_id": design_id, "force": True}
        body.update(payload)
        res = await client.post("/api/v1/nodes", json=body, headers=body.pop("headers", None) or headers)
        assert res.status_code == 201
        return res.json()

    @pytest.mark.asyncio
    async def test_a_new_node_shows_what_the_row_already_holds(
        self, client: AsyncClient, headers, db_session
    ):
        """An empty payload list means "I have nothing to say", not "hide it all"."""
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
                properties=[{"key": "Rack", "value": "A1", "icon": None, "visible": True}],
            )
        )
        await db_session.commit()
        design = await _design(db_session)

        node = await self._node_on(client, headers, design)
        assert [s["service_name"] for s in node["services"]] == ["ssh"]
        assert all(s.get("visible", True) for s in node["services"])
        assert node["properties"][0]["visible"] is True

    @pytest.mark.asyncio
    async def test_hiding_a_service_on_one_node_leaves_the_other_alone(
        self, client: AsyncClient, headers, db_session
    ):
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                services=[
                    {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                    {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"},
                ],
            )
        )
        await db_session.commit()
        one, two = await _design(db_session, "Net"), await _design(db_session, "Rack")
        node_a = await self._node_on(client, headers, one)
        node_b = await self._node_on(client, headers, two)

        hidden = [
            {"port": 22, "protocol": "tcp", "service_name": "ssh"},
            {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma", "visible": False},
        ]
        res = await client.patch(
            f"/api/v1/nodes/{node_a['id']}", json={"services": hidden}, headers=headers
        )
        assert res.status_code == 200
        assert [(s["service_name"], s.get("visible", True)) for s in res.json()["services"]] == [
            ("ssh", True), ("Uptime Kuma", False),
        ]

        other = (await client.get(f"/api/v1/nodes/{node_b['id']}", headers=headers)).json()
        assert [s.get("visible", True) for s in other["services"]] == [True, True]
        # The service itself is untouched — hiding is not deleting.
        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert len(device.services) == 2

    @pytest.mark.asyncio
    async def test_the_order_is_per_node_too(self, client: AsyncClient, headers, db_session):
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                properties=[
                    {"key": "Rack", "value": "A1", "icon": None, "visible": True},
                    {"key": "Owner", "value": "me", "icon": None, "visible": True},
                ],
            )
        )
        await db_session.commit()
        one, two = await _design(db_session, "Net"), await _design(db_session, "Rack")
        node_a = await self._node_on(client, headers, one)
        node_b = await self._node_on(client, headers, two)

        flipped = [
            {"key": "Owner", "value": "me", "icon": None, "visible": True},
            {"key": "Rack", "value": "A1", "icon": None, "visible": True},
        ]
        res = await client.patch(
            f"/api/v1/nodes/{node_a['id']}", json={"properties": flipped}, headers=headers
        )
        assert [p["key"] for p in res.json()["properties"]] == ["Owner", "Rack"]

        other = (await client.get(f"/api/v1/nodes/{node_b['id']}", headers=headers)).json()
        assert [p["key"] for p in other["properties"]] == ["Rack", "Owner"]

    @pytest.mark.asyncio
    async def test_a_service_the_row_gains_later_stays_off_the_canvas(
        self, client: AsyncClient, headers, db_session
    ):
        """The leak this column exists to stop: a scan must not redraw every canvas."""
        db_session.add(
            InventoryDevice(
                id="d-1", ip="10.0.0.5",
                services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
            )
        )
        await db_session.commit()
        design = await _design(db_session)
        node = await self._node_on(client, headers, design)

        device = await db_session.get(InventoryDevice, "d-1")
        device.services = [
            *device.services,
            {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"},
        ]
        await db_session.commit()

        after = (await client.get(f"/api/v1/nodes/{node['id']}", headers=headers)).json()
        assert [(s["service_name"], s.get("visible", True)) for s in after["services"]] == [
            ("ssh", True), ("Uptime Kuma", False),
        ]

    @pytest.mark.asyncio
    async def test_removing_a_service_removes_it_from_the_device(
        self, client: AsyncClient, headers, db_session
    ):
        """Delete is device-wide — hiding is what a single canvas does."""
        db_session.add(
            InventoryDevice(
                id="d-1", ip="10.0.0.5",
                services=[
                    {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                    {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"},
                ],
            )
        )
        await db_session.commit()
        one, two = await _design(db_session, "Net"), await _design(db_session, "Rack")
        node_a = await self._node_on(client, headers, one)
        node_b = await self._node_on(client, headers, two)

        await client.patch(
            f"/api/v1/nodes/{node_a['id']}",
            json={"services": [{"port": 22, "protocol": "tcp", "service_name": "ssh"}]},
            headers=headers,
        )
        other = (await client.get(f"/api/v1/nodes/{node_b['id']}", headers=headers)).json()
        assert [s["service_name"] for s in other["services"]] == ["ssh"]

    @pytest.mark.asyncio
    async def test_a_canvas_save_records_the_view_even_when_no_fact_changed(
        self, client: AsyncClient, headers, db_session
    ):
        """`changed_facts` guards the shared row, not the node's own view.

        A canvas save reporting no edited fact is exactly what hiding a service
        looks like from the row's side — nothing about the device changed. The
        view still has to land, or the toggle would not survive the save.
        """
        db_session.add(
            InventoryDevice(
                id="d-1", ip="10.0.0.5",
                services=[
                    {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                    {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"},
                ],
            )
        )
        await db_session.commit()
        design = await _design(db_session)
        node = await self._node_on(client, headers, design)

        res = await client.post(
            "/api/v1/canvas/save",
            json={
                "design_id": design,
                "nodes": [{
                    "id": node["id"], "type": "nas", "label": "NAS", "ip": "10.0.0.5",
                    "device_id": "d-1", "changed_facts": [], "pos_x": 10.0, "pos_y": 20.0,
                    "services": [
                        {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma", "visible": False},
                        {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                    ],
                }],
                "edges": [],
                "viewport": {"x": 0, "y": 0, "zoom": 1},
            },
            headers=headers,
        )
        assert res.status_code == 200

        loaded = (await client.get(f"/api/v1/canvas?design_id={design}", headers=headers)).json()
        assert [(s["service_name"], s.get("visible", True)) for s in loaded["nodes"][0]["services"]] == [
            ("Uptime Kuma", False), ("ssh", True),
        ]
        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert [s["service_name"] for s in device.services] == ["ssh", "Uptime Kuma"]

    @pytest.mark.asyncio
    async def test_seeding_freezes_what_a_pre_upgrade_node_showed(self, db_session):
        """`display_view` arrives NULL on every existing node; the seed fills it."""
        design = await _design(db_session)
        db_session.add(
            InventoryDevice(
                id="d-1", ip="10.0.0.5",
                services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
            )
        )
        node = _node(design, device_id="d-1")
        db_session.add(node)
        await db_session.commit()

        assert await seed_node_views(db_session) == 1
        await db_session.commit()
        assert node.display_view == {
            "services": [{"key": "22|tcp||", "visible": True}],
            "properties": [],
        }
        # Idempotent: a second boot finds nothing without a view.
        assert await seed_node_views(db_session) == 0

    @pytest.mark.asyncio
    async def test_a_node_whose_device_was_deleted_does_not_keep_the_seed_alive(self, db_session):
        """Deleting a device leaves `nodes.device_id` dangling — foreign keys are off.

        Such a node can be seeded from nothing, so it must not keep matching the
        query: it would re-open the pre-upgrade backup on every single boot and
        log a recovery that recovers nothing.
        """
        design = await _design(db_session)
        db_session.add(_node(design, device_id="d-gone"))
        await db_session.commit()

        reads = []

        def drawn():
            reads.append(1)
            return {}

        assert await seed_node_views(db_session, drawn=drawn) == 0
        assert reads == []  # the backup was never opened

    @pytest.mark.asyncio
    async def test_seeding_leaves_furniture_alone(self, db_session):
        design = await _design(db_session)
        node = _node(design, type="groupRect")
        db_session.add(node)
        await db_session.commit()

        assert await seed_node_views(db_session) == 0
        assert node.display_view is None

    @pytest.mark.asyncio
    async def test_a_view_matching_nothing_left_on_the_row_shows_the_row(self, db_session):
        """The row was replaced wholesale under the node — don't draw a blank node.

        A view whose every key is gone tells us nothing about the list that
        replaced it, and hiding all of it leaves a node showing no service while
        "Show services" is on (#347). An *empty* view is a real answer and still
        hides everything — that case is covered below.
        """
        device = InventoryDevice(
            id="d-1",
            services=[
                {"port": 8080, "protocol": "tcp", "service_name": "HTTP Alt"},
                {"port": 5001, "protocol": "tcp", "service_name": "Synology DSM HTTPS"},
            ],
        )
        node = _node(
            await _design(db_session),
            device_id="d-1",
            display_view={"services": [{"key": "9000|tcp|portainer", "visible": True}]},
        )
        assert [s["service_name"] for s in hydrated_node(node, device)["services"]] == [
            "HTTP Alt", "Synology DSM HTTPS",
        ]
        assert all(s.get("visible", True) for s in hydrated_node(node, device)["services"])

    @pytest.mark.asyncio
    async def test_an_empty_view_still_hides_everything(self, db_session):
        """"This canvas draws none of them" is an answer, not a missing view."""
        device = InventoryDevice(
            id="d-1", services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}]
        )
        node = _node(await _design(db_session), device_id="d-1", display_view={"services": []})
        assert hydrated_node(node, device)["services"] == [
            {"port": 22, "protocol": "tcp", "service_name": "ssh", "visible": False}
        ]

    @pytest.mark.asyncio
    async def test_seeding_keeps_a_property_added_after_the_backup(self, db_session):
        """The backup is 3.2.0-era: it cannot know a property added since.

        Adding one while on 3.3.0-3.3.2 wrote it to the row, and every canvas
        drew it. Seeding strictly from the backup would take it off all of them
        at once (#347), so it is appended visible after what the backup places.
        """
        design = await _design(db_session)
        db_session.add(
            InventoryDevice(
                id="d-1", ip="10.0.0.5",
                properties=[
                    {"key": "Rack", "value": "A", "icon": None, "visible": True},
                    {"key": "Ports", "value": "8", "icon": None, "visible": True},
                ],
            )
        )
        node = _node(design, device_id="d-1")
        db_session.add(node)
        await db_session.commit()

        # The backup only knew "Rack", and this canvas had it hidden.
        drawn = {node.id: {
            "services": [],
            "properties": [{"key": "Rack", "value": "A", "icon": None, "visible": False}],
        }}
        assert await seed_node_views(db_session, drawn=lambda: drawn) == 1
        await db_session.commit()

        assert node.display_view["properties"] == [
            {"key": "rack", "visible": False},   # recovered, still hidden here
            {"key": "ports", "visible": True},   # added since the backup, kept
        ]

    @pytest.mark.asyncio
    async def test_seeding_still_holds_back_a_service_found_since_the_backup(self, db_session):
        """Services are not treated that way: a scan's find stays off the canvas."""
        design = await _design(db_session)
        db_session.add(
            InventoryDevice(
                id="d-1", ip="10.0.0.5",
                services=[
                    {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                    {"port": 5001, "protocol": "tcp", "service_name": "Synology DSM HTTPS"},
                ],
            )
        )
        node = _node(design, device_id="d-1")
        db_session.add(node)
        await db_session.commit()

        drawn = {node.id: {
            "services": [{"port": 22, "protocol": "tcp", "service_name": "ssh"}],
            "properties": [],
        }}
        assert await seed_node_views(db_session, drawn=lambda: drawn) == 1
        await db_session.commit()

        assert node.display_view["services"] == [{"key": "22|tcp||", "visible": True}]

    @pytest.mark.asyncio
    async def test_a_node_without_a_view_still_shows_everything(self, db_session):
        """No view — furniture, or a node an older version linked — is not "hide all"."""
        device = InventoryDevice(
            id="d-1", services=[{"port": 22, "protocol": "tcp", "service_name": "ssh"}]
        )
        node = _node(await _design(db_session), device_id="d-1")
        assert hydrated_node(node, device)["services"] == [
            {"port": 22, "protocol": "tcp", "service_name": "ssh"}
        ]

    @pytest.mark.asyncio
    async def test_renaming_a_service_does_not_hide_it_on_canvases(
        self, client: AsyncClient, headers, db_session
    ):
        """Issue #469, the view half.

        The view addressed a service by a key carrying its name, so renaming one
        from the inventory modal left every canvas already drawing it addressing
        a key the row no longer held — and `apply_view` appends an unlisted fact
        hidden, so the service vanished from the canvas.
        """
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                services=[
                    {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                    {"port": 3001, "protocol": "tcp", "service_name": "Uptime Kuma"},
                ],
            )
        )
        await db_session.commit()
        node = await self._node_on(client, headers, await _design(db_session))

        res = await client.patch(
            "/api/v1/scan/pending/d-1",
            json={"services": [
                {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                {"port": 3001, "protocol": "tcp", "service_name": "Homepage"},
            ]},
            headers=headers,
        )
        assert res.status_code == 200

        drawn = (await client.get(f"/api/v1/nodes/{node['id']}", headers=headers)).json()
        assert [(s["service_name"], s.get("visible", True)) for s in drawn["services"]] == [
            ("ssh", True), ("Homepage", True),
        ]

    @pytest.mark.asyncio
    async def test_a_view_written_before_the_fix_still_addresses_its_service(
        self, client: AsyncClient, headers, db_session
    ):
        """Old keys are narrowed on read, so nothing needs migrating.

        The hidden one stays hidden even though the row has since renamed it —
        the point of the key being the port.
        """
        db_session.add(
            InventoryDevice(
                id="d-1",
                ip="10.0.0.5",
                services=[
                    {"port": 22, "protocol": "tcp", "service_name": "ssh"},
                    {"port": 3001, "protocol": "tcp", "service_name": "Homepage"},
                ],
            )
        )
        node = _node(await _design(db_session), device_id="d-1")
        node.display_view = {
            "services": [
                {"key": "22|tcp|ssh", "visible": True},
                {"key": "3001|tcp|uptime kuma", "visible": False},
            ],
            "properties": [],
        }
        db_session.add(node)
        await db_session.commit()

        drawn = (await client.get(f"/api/v1/nodes/{node.id}", headers=headers)).json()
        assert [(s["service_name"], s.get("visible", True)) for s in drawn["services"]] == [
            ("ssh", True), ("Homepage", False),
        ]

    @pytest.mark.asyncio
    async def test_a_port_less_service_keeps_its_name_in_the_view_key(self, db_session):
        """Its name is its identity, so the key keeps the form it always had."""
        device = InventoryDevice(
            id="d-1", services=[{"protocol": "tcp", "service_name": "Vaultwarden"}]
        )
        node = _node(await _design(db_session), device_id="d-1")
        node.display_view = {
            "services": [{"key": "None|tcp|vaultwarden", "visible": False}],
            "properties": [],
        }
        assert hydrated_node(node, device)["services"] == [
            {"protocol": "tcp", "service_name": "Vaultwarden", "visible": False}
        ]

    @pytest.mark.asyncio
    async def test_a_port_less_key_stored_with_an_empty_port_still_matches(self, db_session):
        """`port: ""` used to render an empty first segment, `None` renders it now.

        Both spell the same absent port, so the older one is narrowed to today's
        rather than missing and dragging the service back into view.
        """
        device = InventoryDevice(
            id="d-1", services=[{"port": "", "protocol": "tcp", "service_name": "Vaultwarden"}]
        )
        node = _node(await _design(db_session), device_id="d-1")
        node.display_view = {
            "services": [{"key": "|tcp|vaultwarden", "visible": False}],
            "properties": [],
        }
        assert hydrated_node(node, device)["services"] == [
            {"port": "", "protocol": "tcp", "service_name": "Vaultwarden", "visible": False}
        ]


class TestSeveralSitesOnOnePort:
    """Two services on one port are two services (issue #503).

    A node behind a reverse proxy serves several sites on 443. The port was the
    whole of a service's identity, so the second collapsed into the first on
    read, and the canvas then saved back the shortened list the node drew —
    deleting it from the inventory row for good.
    """

    _SITES = [
        {"port": 443, "protocol": "tcp", "service_name": "Pi-hole",
         "host": "192.168.1.3", "path": "/admin"},
        {"port": 443, "protocol": "tcp", "service_name": "Pi-hole",
         "host": "pihole.domain.ch", "path": "/admin"},
    ]

    async def _device_and_design(self, db_session) -> str:
        db_session.add(
            InventoryDevice(id="d-1", ip="192.168.1.3", services=[dict(s) for s in self._SITES])
        )
        await db_session.commit()
        return await _design(db_session)

    async def _node_on(self, client, headers, design_id: str) -> dict:
        res = await client.post(
            "/api/v1/nodes",
            json={"type": "nas", "label": "Pi-hole", "ip": "192.168.1.3",
                  "design_id": design_id, "force": True},
            headers=headers,
        )
        assert res.status_code == 201
        return res.json()

    @pytest.mark.asyncio
    async def test_both_survive_the_canvas_save_that_used_to_delete_one(
        self, client: AsyncClient, headers, db_session
    ):
        """The reported scenario end to end: draw the device, save, look again."""
        design = await self._device_and_design(db_session)
        node = await self._node_on(client, headers, design)
        assert [s["host"] for s in node["services"]] == ["192.168.1.3", "pihole.domain.ch"]

        # A canvas save sends what the node draws, and the write-through takes
        # the list wholesale — a service missing from it is a service deleted.
        res = await client.patch(
            f"/api/v1/nodes/{node['id']}", json={"services": node["services"]}, headers=headers
        )
        assert res.status_code == 200
        assert [s["host"] for s in res.json()["services"]] == [
            "192.168.1.3", "pihole.domain.ch",
        ]

        device = await db_session.get(InventoryDevice, "d-1")
        await db_session.refresh(device)
        assert [s["host"] for s in device.services] == ["192.168.1.3", "pihole.domain.ch"]

    @pytest.mark.asyncio
    async def test_one_site_can_be_hidden_without_taking_the_other_with_it(
        self, client: AsyncClient, headers, db_session
    ):
        """The view addresses each site in its own right, not the port they share."""
        design = await self._device_and_design(db_session)
        node = await self._node_on(client, headers, design)

        hidden = [dict(self._SITES[0]), {**self._SITES[1], "visible": False}]
        res = await client.patch(
            f"/api/v1/nodes/{node['id']}", json={"services": hidden}, headers=headers
        )
        assert res.status_code == 200
        assert [(s["host"], s.get("visible", True)) for s in res.json()["services"]] == [
            ("192.168.1.3", True), ("pihole.domain.ch", False),
        ]

        again = (await client.get(f"/api/v1/nodes/{node['id']}", headers=headers)).json()
        assert [(s["host"], s.get("visible", True)) for s in again["services"]] == [
            ("192.168.1.3", True), ("pihole.domain.ch", False),
        ]

    @pytest.mark.asyncio
    async def test_a_view_written_before_the_fix_draws_one_and_brings_the_other_in_hidden(
        self, client: AsyncClient, headers, db_session
    ):
        """Upgrading must not hide a canvas' services, nor unhide what it hid.

        A stored view addresses both sites as ``443|tcp`` — it predates the
        site being part of a service's address, so it can only speak for one.
        The first is drawn as it was, and the second arrives the way any service
        the row gained since does: hidden, one toggle away.
        """
        design = await self._device_and_design(db_session)
        node = await self._node_on(client, headers, design)
        stored = await db_session.get(Node, node["id"])
        stored.display_view = {
            "services": [{"key": "443|tcp", "visible": True}],
            "properties": [],
        }
        await db_session.commit()

        drawn = (await client.get(f"/api/v1/nodes/{node['id']}", headers=headers)).json()
        assert [(s["host"], s.get("visible", True)) for s in drawn["services"]] == [
            ("192.168.1.3", True), ("pihole.domain.ch", False),
        ]

    @pytest.mark.asyncio
    async def test_editing_a_site_does_not_drop_it_from_the_canvas(
        self, client: AsyncClient, headers, db_session
    ):
        """The site is identity, so an edit rewrites the key a view holds.

        Without the fallback to the port the node would lose track of the entry
        and redraw it hidden — which is what #468 was, in a new field.
        """
        design = await self._device_and_design(db_session)
        node = await self._node_on(client, headers, design)

        device = await db_session.get(InventoryDevice, "d-1")
        device.services = [
            {**self._SITES[0], "host": "pihole.lan"},
            dict(self._SITES[1]),
        ]
        await db_session.commit()

        drawn = (await client.get(f"/api/v1/nodes/{node['id']}", headers=headers)).json()
        assert [(s["host"], s.get("visible", True)) for s in drawn["services"]] == [
            ("pihole.lan", True), ("pihole.domain.ch", True),
        ]


class TestNormalizeViewKey:
    """Stored view keys, narrowed to the identity the row is addressed by."""

    def test_a_key_naming_a_port_drops_the_name(self):
        assert normalize_view_key("3001|tcp|uptime kuma", "services") == "3001|tcp"

    def test_a_key_already_in_todays_form_is_left_alone(self):
        assert normalize_view_key("3001|tcp", "services") == "3001|tcp"

    def test_a_port_less_key_keeps_its_name(self):
        assert normalize_view_key("None|tcp|vaultwarden", "services") == "None|tcp|vaultwarden"

    def test_an_empty_port_is_spelled_the_way_it_is_rendered_today(self):
        assert normalize_view_key("|tcp|vaultwarden", "services") == "None|tcp|vaultwarden"

    def test_a_name_carrying_a_pipe_survives_the_split(self):
        assert normalize_view_key("None|tcp|a|b", "services") == "None|tcp|a|b"

    def test_a_key_naming_a_site_is_left_alone(self):
        """Today's form: the port, the protocol, then the host and the path."""
        assert normalize_view_key("443|tcp|pihole.lan|/admin", "services") == (
            "443|tcp|pihole.lan|/admin"
        )

    def test_a_key_naming_no_site_is_left_alone(self):
        """The site is empty rather than absent — both segments are still there."""
        assert normalize_view_key("3001|tcp||", "services") == "3001|tcp||"

    def test_a_port_less_key_in_todays_form_keeps_its_name_and_its_site(self):
        assert normalize_view_key("None|tcp|vaultwarden|vault.lan|", "services") == (
            "None|tcp|vaultwarden|vault.lan|"
        )

    def test_a_property_key_is_never_touched(self):
        assert normalize_view_key("rack", "properties") == "rack"
