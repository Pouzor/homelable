# Changelog

All notable changes to **Homelable** are documented here.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [4.0.0] - 2026-12-21

### Features

- Import the firewall, DHCP clients and ARP hosts from OPNsense. (#690)
- SNMP / LLDP import: switches, neighbours, hosts on their ports, auto-sync and link review. (#689)
- A radial view, per design. (#687)
- Proxmox import brings in bridges, VLAN tags and storage (opt-in). (#686)
- A legend box on the canvas. (#685)
- Restore from the git sync repository. (#683)
- Git sync backs up inventory, document history and settings. (#682)
- The UniFi import draws the uplinks the controller reports. (#678, fixes #639)
- Import tailnet devices from Tailscale into the Device Inventory. Thanks @kroegha! (#627)
- Import devices and clients from a TP-Link Omada controller. Thanks @officialasishkumar! (#613)
- `delete_document` and `edit_document` MCP tools, compact document replies, and an orphaned documents filter. (#656)
- A warning when the default credentials are still in use. (#676)

### Fixes

- A node stays in its zone when it is edited. Thanks @officialasishkumar! (#663)
- A finished device deep scan applies to the modal and the canvas. Thanks @officialasishkumar! (#665)
- Unraid placeholder System UUIDs fall back to the hostname. Thanks @kevonob! (#626)
- Z-Wave import timeouts caused by the broker's packet size limit are explained. Thanks @jmiller0! (#628)
- A canvas save no longer mints an inventory row per save. (#680, fixes #622)
- A running LXC's IP is read from `/interfaces` for `ip=dhcp` containers. (#675)
- A description on a device node is refused instead of silently dropped. (#674)
- A UniFi client's IP is read from `last_ip` on Network 10.x. (#673)
- A node keeps its manual height when it is edited. (#661)
- The Unraid import keeps partial data when the API reports a field-level error. (#660)
- Switching designs saves only when the design has unsaved edits. (#659)
- Missing hostnames of nmap-found hosts are filled from mDNS. (#658)
- Document search honours OR/AND/NOT, phrases and `prefix*`. (#657)

### Refactors

- Frontend audit cleanup: honest coverage, test pruning, `App.tsx` split. (#677)
- Backend audit cleanup. (#676)
- Shared importer modals, credential rule, sync plumbing and API client. (#672)

## [3.8.0] - 2026-11-24

### Features

- Interface themes and a sortable Device Inventory table. (#609)
- The UniFi import authenticates with an API key. (#623, fixes #612)

### Fixes

- Node properties and styling survive a YAML export/import. (#610, fixes #608)
- UniFi env config defaults to port 443 and accepts `host:port`. (#611, fixes #551)
- Documentation pages use the full pane width. (#620)
- A rack canvas fits its racks into view on load. (#621, fixes #619)
- Approving mesh devices keeps their user properties. (#624, fixes #617)

## [3.7.1] - 2026-11-15

### Features

- Rack cable labels can be dragged off the cable, a header Labels toggle hides them, and the port editor zooms. (#606)

### Fixes

- `/stats/summary` counts each device once. (#603, fixes #562) — thanks @officialasishkumar
- Canvas switcher row actions no longer truncate canvas names. (#605)

## [3.7.0] - 2026-11-07

### Features

- Push documentation and diagrams to a git repository. (#592, refs #579)
- A documentation homepage. (#583)
- Emoji icons for documents in the documentation tree. (#584)
- Right-to-left documents render in their own direction. (#586, closes #572)
- Sync several Proxmox servers, each with an optional name. (#588, closes #502)
- Import VMs and containers from an Unraid server. Thanks @Teknicallity! (#556)
- Custom node and service icons, from a link or an upload. (#595, closes #383)
- Position nodes by X/Y coordinates. (#594, closes #593)
- Custom labels for connection points. (#568, closes #495)
- Hover highlight: unconnected nodes and edges dim while hovering a node. Thanks @slmingol! (#537)
- Reorder the canvas list with up/down arrows. (#597, fixes #461)
- New AI / LLM server node type. (#585)

### Fixes

- Subnets are named after the configured scan ranges, not a /24. (#596, fixes #581)
- The read-only documentation is served at `/documentation`. (#591, closes #589)
- Ports 5000/5001 are no longer flagged as Synology. (#585, fixes #582)
- Pages and folders can be created inside a Library folder. (#577, fixes #574)
- Removed handles are remapped to a surviving side, so edges stay attached. Thanks @monsterlag! (#570, closes #445)
- A bare IP match no longer overwrites a row's MAC when a DHCP lease is reused. Thanks @coddipm! (#545, fixes #466)
- Dependency-audit and Dependabot findings cleared (follow-redirects, authlib, frontend deps). (#576, #587)

### Docs

- RepoCloud one-click deploy button. Thanks @cosark! (#567)
- `ACCESS_TOKEN_EXPIRE_MINUTES` documented. (#566)

## [3.6.0] - 2026-10-07

### Features

- A device document can be updated from its device without losing what was written by hand. **Update from device** runs a three-way merge between the last generated baseline, the current body and the fresh device facts: device-only changes apply on their own, user-owned sections are preserved, and only true conflicts are shown, each with two choices — keep the actual documentation or take the new device information. A document is flagged as out of date only when the update has something to offer. Thanks @kreativmonkey! (#489, part of #484)
- A documentation page takes uploaded media: pick a file from the `/` insert menu, drop it on the editor, or paste a screenshot. PNG, JPEG, WebP and SVG are inserted as images, a PDF as a link that opens in a new tab. Full mode only. (#548, closes #541)
- **Duplicate** in the Device Inventory detail modal, so the second unit of a redundant pair starts as a copy of the first — type, model, hardware fields, properties and the full front panel, ports included. IP, MAC, IEEE address, hostname and services stay behind, since they identify one physical box. (#553, closes #481)
- Each edge type can set its own animation speed (0.25x to 4x) and highlight colour in the Custom Style Editor. Both apply at once to every edge of that type. (#555, refs #396)
- `STATUS_CHECKER_ENABLED`, an env-only master switch for status and service checks, for homelabs where another system already owns monitoring. It defaults to `true`; set to `false`, no probe is sent, approving a device no longer gives it a default ping, and Settings shows that checks are disabled server-side. Thanks @Tomvis! (#535)
- Every MCP tool carries `readOnlyHint` / `destructiveHint` / `openWorldHint` annotations, so a client can let reads through without a prompt and ask before a delete or a network scan. Thanks @Tomvis! (#536)

### Fixes

- Status checks regularly failed with `database is locked` on larger inventories, and each affected device lost that cycle's status. A cycle now saves every result in one commit, and each result is broadcast as soon as its probe answers, independently of the save. (#557, closes #539)
- Importing a second Proxmox server, Zigbee2MQTT instance or Z-Wave controller erased the links of the one imported before. A Proxmox guest could also be filed as a second inventory row after a host rename or a migration, because a MAC without leading zeros (`2:c4:…`) never matched its padded form. (#558, refs #502)
- A failed UniFi login always reported "invalid credentials or unreachable host". It now names the cause — host unreachable or wrong port, timeout, MFA-enabled UI.com account, rate limit, rejected credentials — and a `*.ui.com` host is refused before any request. (#554, closes #551)
- Once any settings section had been saved, `UNIFI_HOST` / `UNIFI_PORT` from `.env` were ignored and UniFi re-sync stayed unavailable. The UniFi connection config is now env-only; stale keys in an existing `scan_config.json` are ignored, so affected installs recover on upgrade. (#543, closes #538)
- A Zigbee device placed twice on the same canvas sometimes left the new card without its mesh link, and an approved card could lose the link to its inventory row on the next save. (#542, closes #532)
- Global keyboard shortcuts detect a focused field through a shadow root, so they no longer fire while typing when the app is embedded in one. (#547, refs #546)
- Security: the two regexes behind "Update from device" backtracked polynomially on long runs of spaces and are replaced by linear-time parsers; frontend development dependencies flagged by Dependabot are bumped, along with axios 1.20.0 and PyJWT 2.15.0. (#559)

## [3.5.1] - 2026-09-25

### Features

- Auto Layout can sort devices into zones before arranging the canvas, by device type (one zone per type-picker family) or by subnet (one zone per /24). The Auto Layout button becomes a split button; only top-level devices move, an existing zone with the same label is reused so a second run changes nothing, and a single undo reverts the whole pass. Nothing is saved automatically. (#516, closes #326)
- Zigbee auto-sync and **Re-sync now** can import mesh links, not just the parent tree. A new **Import mesh links** toggle under Settings → Zigbee auto-sync, off by default, so an existing setup keeps importing the parent tree only. (#527, closes #519)

### Fixes

- Security hardening of the network and MCP boundaries: MCP identifier path segments reject traversal and unsafe separators, the Proxmox token from `.env` is bound to the configured host and port instead of being reused for a caller-chosen endpoint (only a TLS downgrade is refused), a deep rescan accepts a single validated IP, and `.dockerignore` keeps databases, uploads and virtualenvs out of the images. Thanks @syscod3! (#513)
- With the backend on `network_mode: host`, the frontend container restart-looped on `host not found in upstream "backend"`. The nginx upstream is now a runtime setting, `BACKEND_UPSTREAM` (default `backend:8000`); a user-mounted `default.conf` or a read-only `conf.d` still works. (#517, closes #512)
- The bare-metal installer fails fast, before anything is installed, on Python 3.14 (set `PYTHON=python3.13`) and when RAM + swap is below `BUILD_MEMORY_MB` (default 1536), instead of dying mid-build with a bare `Killed` and no service or nginx site. A venv built by another Python version is rebuilt. (#528, refs #511)
- In the read-only live view, nodes inside a zone lost their parent and piled up near the top-left of the canvas. (#525, closes #524)
- Device Inventory search now matches the name shown on the card (the curated label) and the device type. (#526, closes #522)
- Clearing pending scan results could strip the documents of a device approved at the same moment. (#509, closes #444)
- OIDC error handling moved from the deprecated `authlib.jose` to `joserfc`, silencing the deprecation warning on every boot. Thanks @slmingol! (#515)

## [3.5.0] - 2026-09-21

### Features

- UniFi Network Controller integration. A new backend service and router fetch access points and switches from the UniFi Network API and upsert them into the Device Inventory as `unifi` devices, with STP priority and uplink MAC resolution; known and active clients come in alongside the infrastructure. Host, site and credentials are configured in a UniFi panel in Settings, with an optional scheduled sync. An existing device is matched on its IEEE address first and only falls back to a MAC when the candidate carries none, so a client is merged into the row another source already owns rather than duplicated. Thanks @slmingol! (#433)
- The documentation space can be shared read-only with people who have no account, the way Live View already shares a canvas. One new `DOCS_VIEW_KEY` in `.env` turns it on — unset, every public route answers 403 before the key is compared — and the page at `/docs?key=` renders the tree, the filter and the viewer with the app's own components. The public router declares no write route at all, the payload is built field by field so nothing the key does not grant leaks, and the store behind the page is separate from the authenticated one rather than a flag on it. A **Share link** button appears in the Documentation footer when the server says the key is set. Anyone holding the URL reads every document. (#501)
- The OpenAPI schema, Swagger UI and ReDoc are reachable in a packaged install. `/docs`, `/redoc` and `/openapi.json` sit outside `/api/`, so until now they fell through to the SPA fallback and returned the React app; nginx proxies all three in the Docker, subpath and bare-metal configs. A new `docs/api.md` covers the bearer-token login flow, an endpoint table, worked examples for creating, updating and linking nodes, and the security caveats — the three paths are not authenticated, and expose the API's shape, not homelab data. (#500)
- Zigbee LQI is carried on the link instead of the device, and the mesh links the parent tree drops can be imported on demand. A new `edges.lqi` column and a read-only row in the edge modal show the measurement where it belongs; `device_inventory_links.lqi` is finally populated. The opt-in `include_mesh_links` import adds a `zigbee_mesh` edge type with its own colour in all six themes, off by default and excluded from the scheduled sync — a 37-device network goes from roughly 36 edges to 115. The Scan History icon spins while a scan runs. (#498)
- The MCP server reaches the documentation space: nine tools covering full-text search, listing, reading, revisions and backlinks, plus create, update and restore. There is no delete tool — destroying documentation stays a human action. Every AI edit is recorded in the document's history under a `mcp` reason the client cannot forge, and the history rail labels it "Saved by an AI client". (#497)
- Every import lives behind one **Import from…** picker in the left rail. One tile per source with its logo, what it brings in and a rough duration, so a fifth integration costs a tile instead of another sidebar link. The source modals themselves are untouched. (#505)

### Fixes

- A patch panel port on the rack canvas accepted a single cable, so a panel could never show both halves of the run it exists to carry. It now takes two — every other port kind still takes exactly one, since a switch jack really is one cable. Two bugs sat behind the limit: a cable's hit area painted above the plates and swallowed the release, so the second patch could not be drawn at all, and a refused patch vanished on release with no explanation. A patched socket now takes the colour of the first cable on it rather than the last. (#507)
- Two services on the same port — a node behind a reverse proxy serving several sites — collapsed into one, and the canvas then saved back the shortened list, deleting the service for good. A service's identity is now the port, protocol, host and path, with older view keys migrated forward on read and a port-only fallback kept for scanner input, which reports a port and never the site served on it. This was a regression from the #468 / #469 identity fixes meeting the per-service host override that shipped a month earlier. (#506)
- An uninitialized MCP backend client leaked an `AttributeError`; it now answers a clear `BackendError` with status 503. Thanks @kreativmonkey! (#483)
- Setting a tag on a document could silently destroy unsaved work. Tags live in the body's frontmatter, so clicking a chip writes the whole body and moves `updated_at`, which the locally mirrored draft is keyed on — the next open dropped it as stale. The draft is now re-based onto the new `updated_at` with the same tag rewrite applied, and is still never sent to the server. Thanks @slmingol! (#459)
- A manual UniFi import left no trace in Scan History. UniFi is the only importer that runs inline rather than as a background job, so no "running" row was ever written; both the manual import and sync-now now record a terminal `scan_runs` row, and a failed import is recorded as an `error` run rather than staying silent. (#505)
- The API advertised version `1.9.0` — a hard-coded literal frozen in April 2026, ten releases ago. FastAPI now reads `APP_VERSION` from the `VERSION` file, and a new test pins every link in that chain. (#500)
- Bumped vitest to 4.1.11 for the mocker path traversal advisory. (#500)

## [3.4.2] - 2026-09-13

### Features

- Documentation can be exported. A document's viewer carries a **Download** button that writes the markdown it already holds, frontmatter included, and **Export all** builds a zip of the whole space server-side. The archive mirrors the sidebar: Library folders become directories with their own body as `index.md`, and device, node and design documents are placed by their link, each under a directory named for its kind. Colliding slugs are numbered rather than overwritten and every path segment is sanitised. (#437)
- The MCP server can edit a canvas' connection points and style its edges. `create_node`/`update_node` take the per-side handle counts and `show_port_numbers`; `create_edge` and a new `update_edge` take `source_handle`/`target_handle` plus the styling the UI already had — `animated`, `custom_color`, `path_style`, `line_style`, `width_mult`, `marker_start`, `marker_end`, `vlan_id` and `speed`. A new `list_edges` exposes the handles an edge sits on, which `get_canvas` slims away. Handle counts are clamped to 0..64 on every write path. (#436)
- The Getting Started tour walks through the Documentation section — the section itself, the template picker with wiki-links and history, and the device tree with its pivots — in three steps between the rack and styling ones. Backend-only, since a standalone build has nowhere to store a document. (#428)

### Fixes

- Renaming a service made the next scan append its own guess as a second entry on the same port, and the duplicate reached every canvas drawing the device. Service identity is now the port and protocol, not the name; a port-less service still keys on its name, because nothing else tells two of those apart. The client's `deviceFacts.keyOf` was keying the same service the old way, so a rename gave it a key the node had never seen and the corrected service was dropped from the canvas as hidden — the two now render the same identity. A merge collision keeps the survivor's curated name instead of letting a background scan's guess overwrite it. (#474, #478)
- `check_node` timed ping's whole subprocess, and since ping paces its two probes a second apart, every ping-checked device reported ~1000ms whatever its real latency. The RTT is read out of ping's own stdout across platforms and locales, the wall-clock kept only as a fallback for unparseable output. (#477)
- The `device_inventory` rebuild migration recreated the table with a `properties` column but left it out of the `INSERT...SELECT`, silently dropping every row's Zigbee/Z-Wave attributes. It now carries whatever columns the old table actually has. Thanks @NorthIsUp! (#471)
- A device parented in a canvas text annotation had that annotation's content written as its `zone_label`, and the generated document printed it as the zone. The parent walk now stops at `group`/`groupRect` only. (#464)
- One failed FTS5 probe — usually `database is locked`, from the boot reindex or a scanner thread holding a write — was cached as "this build has no FTS5" and cost the process every ranked search until a restart. A negative answer is now re-asked after a delay; a success is still final. (#463)
- The scanner's shared-IP collapse could pick an IEEE-less survivor and destroy the addresses the other rows held, after which the next scan no longer found the device and minted a fresh duplicate. It now refuses such a group, the way `reconcile_duplicates` already did. (#462)
- `POST /documents` with `kind='design'` accepted a nonexistent `design_id` with a 201 and stored a permanently orphaned row; `design_id` is now validated alongside `device_id` and `node_id` and answers 404. Thanks @slmingol! (#458)
- A row with a null `discovered_at` raised `TypeError` and aborted the merge transaction, and `dedupe_nodes_by_device` ran a full node-table scan per merged group instead of once per reconcile batch. Thanks @slmingol! (#454)
- An edge whose handle names a slot its node has no connection point for draws nothing and persists invisibly. `POST /edges` and `PATCH /edges/{id}` answer 422 for one, now that MCP can supply handles. MCP also carries the backend's error detail through to the client instead of a generic failure. (#436)
- Bumped js-yaml to 4.3.2 for GHSA-2883-xcg3-v3hh. (#436)

## [3.4.1] - 2026-09-07

### Features

- Duplicate Device Inventory rows can be merged. A **Merge** action in the inventory's select mode lets you pick the survivor — the only way to collapse rows that share no address at all, since a name is not an identity — and `reconcile_duplicates` now runs at the end of a Proxmox import and of a scan to collapse what a shared MAC proves (never a shared IP alone, never across two distinct IEEEs). Merging keeps everything: the survivor fills its gaps from the others, addresses, services, properties and sources union, and canvas nodes, rack mounts, documents and mesh links are re-pointed before the extra rows go. (#424)

### Fixes

- `dedupe_nodes_by_device` deleted duplicate nodes while `rack_devices.node_id` and `documents.node_id` still named them; SQLite runs with foreign keys off, so the declared `ON DELETE SET NULL` never fired. (#424)
- The scanner's duplicate collapse merges instead of deleting inventory rows outright, which lost their facts and orphaned whatever drew them. Its guard against removing a second approved row is unchanged. (#424)
- The merge dialog is wide enough to read an IEEE. The addresses are what the choice is made on, and a long name was clipped at the edge of the dialog; the address line now wraps instead of truncating, and the list grows with the viewport. (#424)

## [3.4.0] - 2026-09-07

### Features

- **Documentation** — a real document space for the homelab, beside the canvases. Markdown documents attached to a device, a node, a canvas, or standing on their own; a Library of folders, a Devices tree pivoted by zone, group, type, subnet, rack, vendor or tag, wiki-links between documents, full-text search (FTS5, with a `LIKE` fallback where SQLite ships without it), up to 50 revisions per document with a line diff and restore, backlinks under every body, tags, and a "needs attention" bucket driven by a per-document review interval. A device document is scaffolded once from the scan facts and then belongs to you — nothing rewrites it — with an explicit "device data changed" banner and a per-block regenerate when you want the new facts. The old `device_inventory.notes` are migrated in verbatim and left in place. (#418, #421)
- Documents are reachable from where you already are: a node's detail panel, a device's inventory modal, and the canvas search modal, which now finds documents too. Wiki-links are written from a picker instead of from memory. (#418, #421)
- The rack faceplate is a real, editable object, and the **Device Inventory owns it**: plate, U height, column span, colour and the port list — with each port placed by hand — are carried by the device, so it wears the same panel in every rack it is mounted in. Only placement, pinned status and label stay per canvas. A device's front panel can also be drawn and edited straight from its inventory row. (#405)
- A rack mount chooses when it shows its ports — `auto`, `always` or `hover` — and a cable can no longer end on a plate drawing no socket. (#407)
- Proxmox guests can be nested inside their host on the canvas instead of sitting beside it on virtual edges. Both entry points ask: the import modal and adding a Proxmox host from the Device Inventory. (#399)
- Homelable can be served under a subpath. One build-time knob, `VITE_BASE_PATH`, becomes Vite's `base` and is threaded through every hand-built URL, the status WebSocket, the OIDC login and callback, and both shipped nginx configs. Defaults to `/`, where nothing changes. (#412)
- The MCP server covers the rack canvas and the Device Inventory writes — 24 tools to 47. Racks, mounts, accessories, moves, faceplates and cables, plus create/edit/delete on inventory entries. (#414)
- The Homelable logo is in the brand icon picker, first in the catalog, for both node and service icons. (#411)

### Fixes

- The scanner and the status checker no longer send an HTTP `GET` to TCP/9100. A printer speaking JetDirect printed that request as a page of plaintext — once a minute, forever, for an approved node. LPD (515) and JetDirect (9100-9107) are now on the non-HTTP denylist. Trade-off: Prometheus Node Exporter on 9100 loses its status check and shows grey. (#406)
- A device declaring several IPs is matched on every one of them instead of coming back as a new pending row on each scan. Hiding it hides it at all of its addresses, and the deduplication collapses the duplicates an extra address had already spawned — never deleting a second approved row. (#416)
- A Proxmox import no longer overwrites one guest's inventory row with another's facts. Identity is now the synthetic per-guest ieee first, then NIC MAC, then IP — and the IP fallback skips rows already claimed by a guest, since a shared VIP, a re-used lease or a CNI bridge address describes several machines. A migrated or renamed guest keeps its row. (#420)
- Coming back to the canvas from Documentation keeps the pan and zoom you left it at, instead of remounting zoomed in at the origin. (#422)
- Switching back to a rack canvas restores its saved pan and zoom instead of shrinking the racks into a corner until a hard reload. (#409)
- The basic edge animation runs the same way whichever direction the nodes were dragged in; the dash direction was derived from the source and target's on-screen geometry. (#402)
- Login works under `podman-compose`. Quoted `AUTH_PASSWORD_HASH`, `SECRET_KEY` and `OIDC_CLIENT_SECRET` values arrive with their quotes attached, which Docker Compose strips and podman-compose does not; a matched pair of surrounding quotes is now unwrapped in the backend, so one `.env` works under either runtime. (#413)
- A zone or group description is kept on save. (#418)
- MCP node properties are keyed on `key`, not `name`, so they no longer collapse silently. (#414)
- Eight Dependabot advisories cleared in the frontend lockfile (`fast-uri`, `@humanfs/node`, `qs`, `nanoid`); all dev-only, `npm audit` reports zero. (#417)
- The npm and pip audit CI jobs retry a registry outage instead of failing the run. (#409)

### Docs

- README and FEATURES.md cover the Documentation section, and `docs/documentation.md` documents the tree, wiki-links, search, history, backlinks and the API. (#421)
- `.env.example` notes that quoting a secret is optional and works either way. (#413)

## [3.3.5] - 2026-08-21

### Features

- Deep-scan a single device from its inventory detail: the Services section gets a **Deep scan** button that sweeps the device over a port range you pick, prefilled with the full 1-65535 range and narrowable when you know where the service lives. The run is a normal Scan Run, so stop, progress and Scan History work as usual, and the fresh services are merged in — never replacing what you added by hand. (#363)

### Fixes

- A deep rescan of a slow host no longer comes back empty. The run hit its timeout and nmap discarded every port it had already found; the full range is now scanned in slices, a partial sweep is reported as partial instead of passed off as complete, and the timeout is a total budget between slices rather than an nmap flag. (#363)
- A scan no longer repaints the service icons you picked by hand: the fingerprint's guess overwrote your choice, and cleared it outright on a port no signature covers. Since 3.3.0 the inventory row is the only copy, so one scan changed the service on every canvas at once. (#363)
- A rescan finishing while you edit a device no longer throws the edit away, and it no longer tags every device it touches as network-discovered — a Proxmox guest, a rack mount or a hand-added host keeps its own source. A failed run is also recorded as `error`, the status Scan History filters and colours. (#363)
- A property with no value gets the full node width for its label instead of being truncated against empty space. (#362)
- A same-origin OIDC deployment behind a reverse proxy no longer answers 403 to every write. The CSRF check validated the browser's `Origin` against `CORS_ORIGINS` alone; the app's own origin, taken from `OIDC_REDIRECT_URI`, is accepted too, and startup warns when `CORS_ORIGINS` omits it. (#360)

## [3.3.4] - 2026-08-17

### Fixes

- A network scan no longer deletes the services you added by hand. The scanner replaced a device's whole service list with what it fingerprinted, so one scan wiped manual entries on every canvas at once and brought back the ones you had deleted. It merges now. (#347)
- A node whose services were all replaced under it no longer renders empty: when nothing a node's view names is left on the device, the device's own list is drawn instead of hiding everything. (#347)
- Properties added while running 3.3.0–3.3.2 survive the 3.3.3 upgrade. The view recovered from the pre-3.3.0 backup could not know about them, so they were hidden on every canvas; they are kept visible, and the per-canvas arrangement the backup does know is still restored. (#347)

## [3.3.3] - 2026-08-17

### Features

- Each node now keeps its own view of a device's services and properties: order and visibility are per node, so a service the scanner fingerprinted no longer appears on every canvas drawing that device, and a property added on one schematic stays there. The facts still live on the inventory row — hiding is per node, deleting is device-wide. Upgrades keep what each canvas showed today. (#357)

### Fixes

- The one-off view seed no longer re-opens the pre-upgrade backup on every boot: a node pointing at a deleted device kept matching the seed query and logged a recovery that recovered nothing. (#357)

## [3.3.2] - 2026-08-17

### Fixes

- Devices upgraded from 3.2.0 keep their ip, services, hostname, notes and hardware. The 3.3.0 migration aborted on timestamps SQLite returns as text, so nothing was carried across to the Device Inventory and every device read back blank. (#347, #348)
- A canvas saved while an earlier migration was stuck no longer loses its device facts: the migration now fills the blank inventory row that save created, instead of skipping the node and dropping the columns holding its only copy. (#347)

## [3.3.1] - 2026-08-17

### Fixes

- Approving a device no longer fails after an upgrade from 3.2.0: a node the 3.3.0 inventory backfill could not link kept the old device columns on `nodes`, and their NOT NULL constraint rejected every new node. (#352)

## [3.3.0] - 2026-08-15

### Features

- The Device Inventory is now the source of truth for device data: a node reads and edits its facts from its inventory row, and the device sheet is grouped by what a reader is after. (#339)
- Per-service host override, so a service can point at a host other than the node's own. (#338)
- A zone now parents the nodes dropped inside it. (#343)
- Node properties accept an empty value. (#345)
- Nodes can be given 0 connection points on top and bottom. (#336)
- KVM switch added as a device type. (#335)
- The sidebar version row links to the public changelog.

### Fixes

- Alignment guides show for nodes inside groups and containers. (#337)
- The status check interval is applied to the running scheduler. Thanks @JaG-v2. (#319)
- Bumped undici and ip-address to patch high severity advisories. (#342)

### Docs

- The pre-built GHCR images are documented in the install guide.

## [3.2.0] - 2026-08-10

### Features

- Rack canvas: a third design type, next to network and electrical, with racks, mounted devices and port-to-port patching. (#315)
- Declarative SVG faceplates picked from a visual catalog, including desktop NAS enclosures in 2, 4 and 5 bays. (#315)
- Rack gear is filed in the Device Inventory, and a mount can be picked from the rackable entries. (#315)
- Cables carry a type, colour, label and properties, printed on the canvas at the midpoint of the run. (#315)
- Mounted devices follow the status check of the logical node they match, and links can be imported from the logical canvas. (#315)
- Getting Started walkthrough covers the rack canvas. (#315)
- Show the logical view of a mounted device, and link a mount to any Device Inventory entry. (#323)

### Fixes

- Guard rack rows against cross-design saves and half-applied faceplates. (#315)
- A rack height edit no longer orphans its mounts; height and colour commit on blur, and a blanked field no longer shrinks the rack. (#315)
- Import links is idempotent, and stays usable after a run that matched nothing. (#315)
- Stop the device modal losing cables, status and inventory rows. (#315)
- Name rack inventory entries the way the Device Inventory does. (#315)
- Stamp the linked node's last-seen with an offset. (#323)
- Bump js-yaml to 4.3.1 for CVE-2026-59870. (#315)
- CI: stop the secret scan reporting pytest names as Lob keys. (#315)

### Docs

- Document the rack canvas for users. (#315)

## [3.1.2] - 2026-08-01

### Features

- Generic OIDC authentication: backend sessions and browser login flow. Thanks @autogpt-elendir. (#306)
- Brand icon picker for services, in a dedicated add/edit modal. (#313)
- MCP: lightweight node lookup tools. Thanks @Nebesz. (#312)

### Fixes

- Sync the MCP node and edge type enums with the frontend, gated in CI against drift. Thanks @Nebesz. (#311)
- Harden OIDC callback validation. (#306)
- Use the official Homelable logo on the login page. (#306)
- Clear the seven open dependabot alerts and refresh vulnerable frontend packages. (#317, #306)

### Docs

- Document OIDC setup and configuration. (#306)

## [3.1.1] - 2026-07-19

### Features

- Drag to reorder services in the node detail panel. Thanks @Isilla. (#302)
- Getting Started walkthrough tour with first-run canvas detection. (#300)

### Fixes

- Round-trip Show Port Numbers on YAML export/import. (#301)
- Render error toasts on a red surface. (#300)

### Docs

- Rework README header with logo, badges, and nav links. (#300)

## [3.1.0] - 2026-07-18

### Features

- Drag to reorder node properties. (#296)
- Search for nodes and properties. Thanks @Floyddotnet. (#294)
- Widen zone modal into two columns. (#293)
- Autosave canvas after a configurable inactivity delay (opt-in). Thanks @nicolabottini. (#289)
- MCP: `design_id` on approve_device + `delete_design` tool. Thanks @nicolabottini. (#281)

### Fixes

- Scanner: decouple port discovery from version detection. (#295, #277)
- Allow undo after Auto Layout and YAML import. (#290)
- Move edge waypoints when the connected node or its container is dragged. (#288)
- Keep container host height when editing an unrelated field. (#287)
- Keep container children in place when editing a host node. Thanks @nicolabottini. (#286)
- `list_pending_devices` MCP tool leaked approved/hidden inventory rows. Thanks @MikeSviblov. (#273)

### Docs

- Fix MCP client transport to http (was sse). (#275)

## [3.0.0] - 2026-07-10

### Added

- Proxmox VE import: pull hosts, VMs and LXC into inventory, with optional scheduled auto-sync and a manual re-sync button (connection config is now env-only). (#253, #259)
- Scheduled auto-sync for Zigbee & Z-Wave imports. (#270)
- Floor plan map background, LQI-based edge coloring, and Zigbee path highlighting. Thanks @pranjal-joshi. (#207)
- Customizable connection points per node side. (#249)
- Configurable edge line style + width per type and per edge, plus selectable endpoint marker shapes. (#250, #252)
- Create a new canvas by copying an existing one. (#257)
- Prompt on duplicate device instead of silently blocking/merging on approve. (#261)
- Active design synced to URL for refresh/share. (#263)
- MCP can target a specific design/canvas, create canvases, and auto-position nodes with auto-assigned edge handles. Thanks @nicolabottini. (#266)

### Fixed

- Mesh (Zigbee/Z-Wave) import: duplicate-node crash and coordinator now routed to pending. (#247)
- Keep mesh/cluster links so edges resolve onto a second canvas. (#254)
- Preserve edge connection points in YAML export/import. (#255, #208)
- Harden media path handling against path injection. (#256)
- Match scanned devices to canvas nodes by ip-token and MAC. (#262, #258)
- Record ScanRun for scheduled Proxmox auto-sync. (#269)

### Docs

- User-facing FEATURES.md. (#248)
- CHANGELOG with full release history. (#264)

## [2.6.1] - 2026-06-30

### Added

- Z-Wave nodes can be added/edited manually. A Z-Wave group (Controller / Router / End Device) is now in the Add/Edit node type selector, matching Zigbee. Mesh-radio nodes default to no status check.

### Fixed

- Standalone (frontend-only) multi-canvas (designs) support, originally merged in #244 after the 2.6.0 tag with no version bump.

## [2.6.0] - 2026-06-28

Device Pending is gone — replaced by **Device Inventory**: devices stay in an inventory, can be placed in multiple canvases, rescanned and updated. New **Z-Wave** section: scan, import and store Z-Wave devices like Zigbee.

### Added

- SVG export option in the canvas export modal, alongside PNG (#238).
- Deep-scan HTTP probe + Device Inventory: scans probe HTTP services and surface a per-device inventory (#222, closes #195).
- Z-Wave network scan via the MQTT bridge (#224).
- Inventory timestamps on nodes — nodes show when their inventory was last collected (#233).
- New nodes drop at the centre of the visible canvas instead of off-screen (#234).
- Expanded MAC OUI database: router, switch, AP, NAS and camera vendor prefixes (#220).

### Fixed

- Optional white background on export and working downloads in Firefox (#239, closes #165).
- MCP-created nodes/edges attach to the active design instead of floating (#237, closes #225).
- Stopping a scan interrupts the running nmap range immediately (#236, closes #218).
- Auto-layout orders Proxmox children by parent port number (#235).
- Copy-to-clipboard for Markdown works on non-secure HTTP origins (#219).

### Docs

- Documented the `SCANNER_HTTP_RANGES` port-spec format (#232).

## [2.5.1] - 2026-06-18

### Fixed

- Manually resized nodes — including VM/LXC nodes nested inside a Proxmox container — keep their size on reload instead of snapping back to content-fit.
- Node detail panel has a Size section for pixel-exact width/height; fields resync live when dragging a corner handle.
- Adding an LXC/VM under a non-container-mode Proxmox node no longer confines it to a tiny box — it stays a free, draggable node.

### Security

- Resolved high-severity npm audit advisories (`esbuild`, `form-data`, `vite` → 7.3.5).
- Bumped `python-multipart` to 0.0.31 (CVE-2026-53538/53539/53540).

## [2.5.0] - 2026-06-11

### Added

- Scan History modal with run duration, finished timestamp, and kind/status filters (#203).
- Container nesting: drag a node onto a container node to nest it; detach/re-parent via an editable container selector (#202).
- Editable node groups: add/remove members and edit the group description directly (#200).
- Multi-line edge labels (#199).
- Per-service status checks with offline colouring (#198).

### Fixed

- Reduce status flapping, add IPv6 ping, colour manually-added web services (#198).
- Keep non-HTTP services grey instead of red (#198).
- Idempotent WebSocket connection removal — release the slot on any error (#198).
- Persist group description with Ctrl+S, not only on blur (#200).

### Security

- Resolve Dependabot and code-scanning alerts; bump hono to 4.12.21+ (#197).
- Bump zeroconf to 0.149.12 for CVE-2026-48045 (#202).

## [2.4.0] - 2026-06-05

### Added

- Multiple designs (canvases): build and switch between separate diagrams, plus a new electrical-device node type (#177).
- Copy & paste nodes between designs (#189).
- Switch port numbers (up to 64 ports) plus a new fibre-optic link style (#172).
- Read-only Live View link in the header for sharing or wall displays (#185).
- Scans keep discovered MAC addresses when a device is approved (#178).
- Richer AI/MCP control: assistants can set the full set of node fields on create/update (#180).

### Changed

- Settings moved into a dedicated window for a cleaner sidebar (#188).
- "Hide IP" option now lives in Settings and is remembered between sessions (#189).
- Smoother link animations for flowing/snake styles (#187).

### Fixed

- "Show Port Numbers" now persists after reload (#191).
- The Save button works again (previously only Ctrl/Cmd+S) (#190).
- Zigbee re-import correctly brings back already-approved devices (#176).

### Security

- Dependency updates: zeroconf, qs, brace-expansion (#175, #182).

## [2.3.0] - 2026-05-31

### Added

- Full node schema over MCP: `create_node` / `update_node` expose the complete backend schema (`os`, `notes`, `mac`, `services`, `cpu_count`, `cpu_model`, `ram_gb`, `disk_gb`, `properties`, …); `get_canvas` round-trips the same fields (#174).
- MAC carried onto approved nodes from a scan (#168).
- Richer switch & edge modeling: switch port cap raised to 64, port numbers shown, new fibre edge type.

### Fixed

- Canvas includes the MAC property on the approved node so it shows immediately after approval (#168).
- Zigbee: revive orphaned approved devices on re-import instead of dropping them (#167).

### Security

- Bump `zeroconf` 0.131.0 → 0.149.7 for CVE fixes.

## [2.2.0] - 2026-05-29

### Added

- Laptop & mobile node types with theme-coherent styling (#166).
- Collapsible / expandable zones — `collapsed` is now a first-class `NodeData` field with edge rewiring and read-only liveview support (#158).
- LXC / bare-metal MCP install script `lxc-mcp-install.sh` with env-var overrides and repo-clone fallback; MCP image published to GHCR (#163).

## [2.1.1] - 2026-05-16

### Fixed

- LiveView: nest Docker container children under their host node; apply saved theme & custom style on load.

## [2.1.0] - 2026-05-16

### Added

- Draggable edge endpoints — reconnect either end of an edge to another node/handle; Proxmox containers gain snap points (#150).
- Docker containers can live inside VMs, Proxmox hosts or LXCs; parent auto-cleaned on type change (#153, #154).
- Group node side handles (top/right/bottom/left) for proper edge attachment (#152).
- Multiple IPs per node — paste several IPs separated by comma/space/newline, each clickable individually (#136).
- Zigbee device properties (IEEE, Vendor, Model, LQI) auto-populated on approve / re-import (#148).
- Homepage widget stats endpoint: new `/stats` API for gethomepage integration (closes #131, #149).
- Zone modal polish: centered opacity thumb, fixed font casing, full keyboard + ARIA support (#106).

### Security

- Dropped `passlib` in favour of direct `bcrypt`; status-check targets reject CLI-flag injection.

## [2.0.3] - 2026-05-13

### Changed

- Remove check method for Zigbee nodes.

## [2.0.2] - 2026-05-11

### Added

- Activated dashboardicons icons — brand-new icons selectable for nodes.

### Fixed

- Various modal fixes.

## [2.0.1] - 2026-05-11

### Added

- New Zigbee nodes available in the new/edit node modal.

## [2.0.0] - 2026-05-11

A major milestone: Zigbee2MQTT integration, a new pending-devices modal, text nodes and alignment guides.

### Added

- **Zigbee2MQTT integration** (thanks @pranjal-joshi): import a full Zigbee network map from Z2M as a background scan run; three new node types (Coordinator, Router, End Device); MQTT TLS with optional cert-verify skip; imported devices flow through the pending section with edge persistence.
- **New pending devices modal**: full-screen grid with cards, filters (IP / Zigbee / all), search, multi-select and bulk restore.
- **Text node type** for free-form annotations (#138).
- **Alignment guides + snap** while dragging nodes, built on `OnNodeDrag` (#139).
- **Per-node services toggle** to show/hide the services list on the node (thanks @findthelorax) (#107).
- Zigbee node types exposed in the Custom Style editor.

### Fixed

- Status checker: ms timeout for ping on macOS.
- Scan: default `check_method='ping'` for approved devices.
- Detail panel: handle non-Z timezone offsets in Last Seen.
- Groups: preserve children + size on edit; fix status WebSocket proxy.
- Pending: drop dangling `onNodeApproved` call; null-safe pending IP in SearchModal.
- Text node: persist text in `label` across reloads.

### Security

- Bump `fast-uri` (GHSA-q3j6-qgpj-74h6, GHSA-v39h-62p7-jpjc), `axios` ^1.15.2, `python-multipart`.
- Sanitize MQTT error messages to prevent credential leakage.

## [1.13.0] - 2026-05-03

### Added

- New **Firewall** node type under Add Node → Hardware, with distinct flame icon and red accent.
- Up to **48 bottom connection points** per node (slider, previously capped at 4); the node card grows wider as handles are added.

### Fixed

- Sidebar no longer freezes on Scan History after starting a scan.
- Delete confirmation respects Cancel — clicking Cancel keeps the modal open.

## [1.12.0] - 2026-04-24

### Added

- **Custom Style Editor**: per-node-type border/background/icon colour + opacity, per-edge colour/opacity/path/animation, default size per type, "Apply to existing nodes" and "Apply All to Canvas"; saved with the canvas.

### Changed

- Accessibility overhaul: consistent hover/focus borders, pointer cursors, keyboard navigation and Enter-to-apply across all modals (#108).
- IP address hint moved below the field; hover border colour toned down.

### Fixed

- Edge labels and the `+` waypoint handle stay on the routed path when waypoints are used (#94).
- Edge type select displays its full label (e.g. "IoT / Zigbee") instead of the raw value.
- Status dot overlapping IP address in node cards.
- Canvas style modal layout on smaller screens.
- MCP session manager routing.

## [1.11.0] - 2026-04-23

### Added

- **Docker Host** node type with container mode support (visual group for containers).
- **Docker Container** node type, nestable inside a Docker Host.
- Container mode now works for `docker_host`, `vm` and `lxc` (was Proxmox-only).

### Changed

- Service badges prioritise the service name; path truncates gracefully with a hover tooltip.
- Node resizer handle hit area enlarged (8px → 16px).

### Fixed

- Container mode not persisting after save/reload for non-Proxmox types.
- Container mode toggle having no visual effect on `docker_host` nodes.
- Status dot overlapping node content; consistent top-right placement.
- Missing icon/label gap in ProxmoxGroupNode container header.
- IP shown unmasked in ProxmoxGroupNode when hide-IP is enabled.

## [1.10.2] - 2026-04-21

### Added

- **Logout button** at the bottom of the sidebar (normal mode only).

### Fixed

- Pending Devices checkbox click no longer opens the approval modal.
- NaN sent to the API when the status-check interval input is cleared.
- Potential open-redirect in the update badge (release URL scheme now validated).

## [1.10.1] - 2026-04-20

### Added

- PNG export quality selector: Standard (1×), High (2×, default), Ultra (4×) (#89).
- Zone colour opacity sliders for text/border/background (#72).
- Optional service paths (e.g. `/admin`) appended to the clickable URL; port optional when a path is set (thanks @findthelorax) (#86).

### Fixed

- Bulk-approved nodes appear on canvas immediately (node IDs were null before DB flush).
- Proxmox container mode: visible properties now shown; custom icon now applied.
- `approve_device` returns 404 on missing device, 409 on double-approve (was 200).
- Node form no longer retains previous-session values when reopened in Add mode (#87).

## [1.10.0] - 2026-04-19

### Added

- Bulk approve/hide pending devices (#70).
- IPv6 support & multiple comma-separated IPs per node (#60).
- Clickable IP addresses in the detail panel (#78).
- Connection handles on zone/group rect nodes (#58).
- Automatic DB backup before schema migrations.
- Drag group from its title (#76); double-click a node to open its edit modal (#65).

### Fixed

- Node width no longer expands when long content overflows after a user resize.
- Proxmox nodes with `container_mode=false` restore their saved width on reload.
- Added curl to the backend image for the default healthcheck.

## [1.9.0] - 2026-04-09

### Added

- **Node properties system**: dynamic key/value/icon/visible properties replacing static hardware fields; visible ones shown on the node card; 20 Lucide icons; existing hardware data auto-migrated.
- **Edge waypoints**: click `+` to add, drag to move, double-click to remove; Bezier and Smooth step supported; persisted to backend.
- **Basic edge animation** mode (native moving-dash), alongside Snake and Flow.
- App version shown in sidebar with a GitHub release update check.

### Fixed

- Node height no longer overflows when properties are added to a resized node.
- Dot grid alignment with the snap grid.
- Node selection layout shift.

## [1.8.3] - 2026-04-06

### Added

- Finer canvas grid: snap reduced from 16px to 8px.

### Changed

- Updated frontend npm dependencies; upgraded lucide-react; removed unused Proxmox/LXC install scripts.

## [1.8.2] - 2026-04-05

### Fixed

- Scan no longer starts before confirmation — "Scan Network" opens the config modal first.
- Windows ping compatibility (`-n 1 -w 1000` instead of Linux/macOS flags).

## [1.8.1] - 2026-04-05

### Added

- Search now includes pending devices in both the canvas search bar (Ctrl+F) and command palette (Ctrl+K).

### Fixed

- Timestamps (scan history, discovery time, Last Seen) now show local time instead of UTC.

## [1.8.0] - 2026-04-04

### Added

- Configurable 1–4 bottom connection points per node.
- Fit view on load.
- Inline Type and Icon pickers in the node modal.

### Changed

- **Scanner rewrite**: Phase 1 concurrent asyncio ping sweep (50 parallel pings) supplemented by `/proc/net/arp`; Phase 2 explicit `-sS`/`-sT` scan type with 60s host-timeout; resilient gather so one failing host no longer aborts the batch.

### Fixed

- Root logger StreamHandler so `app.*` logs are visible in Docker.
- CIDR validation on frontend and backend to prevent nmap argument injection.
- Pre-fetch canvas/hidden IPs before the scan loop (no N+1 queries); ARP table read off the event loop.
- Hide/ignore on a missing device returns 404 instead of 500.

## [1.7.1] - 2026-04-02

### Added

- Concurrent status checks via `asyncio.gather`, ending "maximum instances reached" spam.
- Improved IoT detection: two-phase nmap scan finds Shelly, Sonoff, Tapo devices with no open TCP ports.
- mDNS/Bonjour discovery (`_shelly._tcp`, `_esphomelib._tcp`, `_hap._tcp`, `_mqtt._tcp`, …) in parallel with nmap.
- 20+ IoT vendor MAC OUIs and CoAP ports added; IoT ranked above generic server.

### Fixed

- LXC/VM container mode: attaching to a Proxmox no longer creates a spurious edge; nesting is instant.
- Scheduler reliability: DetachedInstanceError, duplicate timestamps, shutdown handling, interval validation.

### Dependencies

- Added `zeroconf==0.131.0` for mDNS discovery.

## [1.7.0] - 2026-04-01

### Added

- **Lasso / box selection** — draw a rectangle to select multiple nodes; hold Space to pan; lasso/pan toggle in the controls.
- **Named groups** — group 2+ nodes into a resizable, renamable container with hide-border option and per-member navigation; persisted across save/reload.
- **Canvas search (Ctrl+F)** — filter nodes by label, IP, hostname, service; live match count; click to fly the camera.

### Fixed

- LXC install script: `apt-get update` runs verbosely with `--fix-missing` to handle stale Debian mirrors (fixes #36).
- Group parent/child relationships restore after save + reload.
- Removed React Flow's default grey background from container node types.

## [1.6.0] - 2026-03-30

### Added

- Scan deduplication — pending devices already on canvas or hidden are skipped on rescan; stale entries purged at scan start.
- Dedicated Settings panel (status-check interval moved out of the Scan Config modal).
- Live interval update without a server restart.
- Separate `/api/v1/settings` endpoint for the check interval.

### Fixed

- DEL key deletes selected nodes (previously Backspace only).
- Node deletion via shortcut/detail panel is undoable with Ctrl+Z.
- APScheduler guards against double-start and unguarded reschedule calls.

## [1.5.0] - 2026-03-29

### Added

- Inline service editing in the detail panel (pencil icon).
- Edge animation modes: None, Snake, Flow — fully persisted.
- Zone improvements: rename Rectangle → Zone, border-width selector, label position, text-size options.

### Fixed

- Edge animation not saved on new connections.
- Backend 422 when saving canvas with string animation values.
- Snake and Flow animations rendering identically in production.
- Login returned 500 instead of 401 when a bcrypt hash had `$` stripped by the shell (#21).
- Hardcoded CORS in docker-compose; clearer login error messages.

## [1.4.0] - 2026-03-28

### Added

- **Live View** — share a read-only view of the canvas on your network, no login required.
- Resizable nodes with persisted width/height.

### Fixed

- QEMU arm64 crash during Docker image build (`npm ci` illegal instruction on ARM64).
- nginx `reload-or-start` fallback broken on fresh LXC installs.

### CI

- ShellCheck + hadolint linting; Docker smoke tests and full-stack integration tests.

## [1.3.3] - 2026-03-27

### Fixed

- Scan failures on fresh Docker installs — `service_signatures.json` moved into the app package so the volume mount no longer overwrites it.
- Missing `ping` on Docker (`iputils-ping` added).
- Thread-safe signature-file loading; clear error if the file is missing.
- CORS restricted to the HTTP methods/headers the frontend uses.

## [1.3.2] - 2026-03-27

### Fixed

- Ping check method on fresh Docker installs — `iputils-ping` added to the backend image (`python:3.13-slim` ships without `ping`).

## [1.3.1] - 2026-03-27

### Added

- **YAML import/export** of the full canvas topology (nodes, edges, hardware specs, connections); import merges without overwriting; Dagre auto-layout on import; toolbar Import/Export buttons.

### Fixed

- ESLint 10 incompatibility from `npm audit fix` — pinned back to ESLint 9.x.

### Docs

- Split installation into `INSTALLATION.md`; documented the network scanner and dev mode.

## [1.3.0] - 2026-03-21

### Added

- Hardware specs per node (CPU model, cores, RAM, Disk) with "Show on node" and GB → TB formatting.
- `Docker Host` node type (Anchor icon), themed across all 5 themes.
- Group rectangle border style: Solid, Dashed, Dotted, Double, None.
- Categorized node-type selector (Hardware / Virtualization / IoT / Generic).

## [1.2.2] - 2026-03-17

### Added

- `scripts/update.sh` for fast in-place LXC updates (never touches `.env` or DB).

### Fixed

- `crypto.randomUUID` crash on HTTP/LXC installs — polyfill fallback.
- WebSocket failure on LXC (hardcoded port 8000 bypassing Nginx); added `/api/v1/status/ws/` upgrade block.
- Production build crash on LXC (test files in `tsconfig.app.json`).

### Security

- JWT no longer exposed in the WebSocket URL — sent as the first message after connect.

## [1.2.1] - 2026-03-16

### Added

- **MCP server** with HTTP/SSE transport for AI integration (Claude Code compatible); `parent_id` exposed in `update_node`; service-key auth for MCP → backend.

### Fixed

- "Add node" appeared broken with an empty Label — native validation doesn't render in Radix Dialog portals; now shows an inline error.
- SSE streaming crash; reduced `get_canvas` token usage.

## [1.2.0] - 2026-03-13

### Added

- Edge flow animation (per-edge toggle); Proxmox cluster edges animate bidirectionally.
- Keyboard shortcuts: Undo/Redo, Ctrl+K search, copy/paste, Ctrl+S save, `?` reference.
- Canvas history (50-entry undo/redo stack) with toolbar buttons.
- Node search spotlight (Ctrl+K) with fuzzy match and fly-to.
- Copy/paste nodes (Ctrl+C / Ctrl+V) with 50px offset and fresh IDs.
- Markdown table export of the node inventory.
- Clickable hostname in the detail panel.
- Shortcuts reference modal.

## [1.1.1] - 2026-03-11

### Added

- New logo and favicon; page title updated to Homelable.
- **Hide IPs** toggle in the sidebar — masks the last two octets.

### Fixed

- Auto-layout: peer nodes placed on the same row (no staircase); correct left-to-right ordering; child nodes always below their parent.

## [1.1.0] - 2026-03-10

### Added

- **Group rectangles** — decorative resizable zones with configurable label/font/position/colours and z-order; saved with the canvas.
- Add/remove services manually in the detail panel.
- All TCP services now clickable (HTTPS auto-detected for 443/8443; non-web ports excluded).

## [1.0.0] - 2026-03-09

First stable public release of **Homelable**, a self-hosted homelab visualization tool.

### Added

- **Canvas**: interactive React Flow diagram; 11 node types; 5 edge types; Proxmox nested nodes; Dagre auto-layout; zoom/pan; snap-to-grid; PNG export.
- **Network discovery**: nmap scanner over CIDR ranges; pending-device queue (approve/hide/ignore); service fingerprinting; MAC OUI detection for QEMU/Proxmox/VMware.
- **Status monitoring**: per-node ping/http/https/tcp/ssh/prometheus/health checks; live WebSocket updates; scheduled background checks.
- **Auth & persistence**: single-user JWT auth (bcrypt in `.env`); SQLite canvas state with an explicit Save button.
- **Standalone mode**: backend-free diagram editor with localStorage persistence.
- **Install options**: Docker Compose, Proxmox LXC, manual Debian/Ubuntu script.

[2.6.1]: https://github.com/Pouzor/homelable/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/Pouzor/homelable/compare/v2.5.1...v2.6.0
[2.5.1]: https://github.com/Pouzor/homelable/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/Pouzor/homelable/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/Pouzor/homelable/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/Pouzor/homelable/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/Pouzor/homelable/compare/v2.1.1...v2.2.0
[2.1.1]: https://github.com/Pouzor/homelable/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/Pouzor/homelable/compare/v2.0.3...v2.1.0
[2.0.3]: https://github.com/Pouzor/homelable/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/Pouzor/homelable/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/Pouzor/homelable/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/Pouzor/homelable/compare/v1.13.0...v2.0.0
[1.13.0]: https://github.com/Pouzor/homelable/compare/v1.12.0...v1.13.0
[1.12.0]: https://github.com/Pouzor/homelable/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/Pouzor/homelable/compare/v1.10.2...v1.11.0
[1.10.2]: https://github.com/Pouzor/homelable/compare/v1.10.1...v1.10.2
[1.10.1]: https://github.com/Pouzor/homelable/compare/v1.10.0...v1.10.1
[1.10.0]: https://github.com/Pouzor/homelable/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/Pouzor/homelable/compare/v1.8.3...v1.9.0
[1.8.3]: https://github.com/Pouzor/homelable/compare/v1.8.2...v1.8.3
[1.8.2]: https://github.com/Pouzor/homelable/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/Pouzor/homelable/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/Pouzor/homelable/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/Pouzor/homelable/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/Pouzor/homelable/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/Pouzor/homelable/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/Pouzor/homelable/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/Pouzor/homelable/compare/v1.3.3...v1.4.0
[1.3.3]: https://github.com/Pouzor/homelable/compare/v1.3.2...v1.3.3
[1.3.2]: https://github.com/Pouzor/homelable/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/Pouzor/homelable/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/Pouzor/homelable/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/Pouzor/homelable/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/Pouzor/homelable/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/Pouzor/homelable/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/Pouzor/homelable/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/Pouzor/homelable/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/Pouzor/homelable/releases/tag/v1.0.0
