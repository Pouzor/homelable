/**
 * The documents a visitor of the live demo starts with. They describe the same
 * fictional homelab as the canvases (`../inventory.ts`): keep names, addresses
 * and links in step with it.
 */
export interface SeedDoc {
  id: string
  title: string
  kind?: 'page' | 'folder' | 'device'
  /** Inventory key, for a device document. */
  device?: string
  parent?: string
  icon?: string
  starred?: boolean
  homepage?: boolean
  /** Days since it was written, and since its last review. */
  age: number
  reviewed?: number
  /** Extra frontmatter lines. */
  meta?: string[]
  body?: string
  /** Earlier versions of the body, oldest first. */
  history?: { age: number; body: string }[]
}

const NETWORK_V1 = `# Network overview

Flat network: everything sits in \`192.168.1.0/24\` behind [[opnsense]].

## Subnets and VLANs

| VLAN | Subnet | Use |
|---|---|---|
| 1 | 192.168.1.0/24 | Everything |

## DHCP and DNS

OPNsense hands out the leases and answers DNS.
`

const NETWORK_V2 = `# Network overview

Two networks: the LAN, and an isolated VLAN for anything that talks to a vendor cloud.
All routing goes through [[opnsense]].

## Topology

Fiber ONT → opnsense → sw-core-24 → everything else. The core switch and the NAS are linked at 10G.
See the [Home network](?design=demo-network) canvas, or its [radial view](?design=demo-radial).

## Subnets and VLANs

| VLAN | Subnet | Use | Internet |
|---|---|---|---|
| 1 | 192.168.1.0/24 | Servers, computers, phones | Yes |
| 20 | 192.168.20.0/24 | Cameras, TV, Zigbee hub | Blocked, except updates |

## DHCP and DNS

- Static leases from \`.1\` to \`.99\`, dynamic from \`.100\`.
- DNS is served by pi-dns (\`192.168.1.31\`), with opnsense as the fallback.

## Firewall zones

- LAN → IoT: allowed.
- IoT → LAN: denied, except to [[home-assistant]] on port 8123.

## Remote access

WireGuard only. No port is forwarded. Why: [[No port forwarding, VPN only]].
`

export const SEED_DOCS: readonly SeedDoc[] = [
  {
    id: 'demo-doc-home', title: 'Home', icon: '🏠', homepage: true, age: 120, reviewed: 10,
    body: `# Home

_Where everything in this homelab is written down._

> This is a live demo: edit any page, link them with \`[[\`, check the history. Nothing leaves your browser.

## Start here

- [[Network overview]]: subnets, VLANs, DNS, remote access
- [[Internet is down]]: what to check, in order
- [[Restore a VM from backup]]: tested every three months

## Canvases

- [Home network](?design=demo-network)
- [Radial view](?design=demo-radial)
- [Garage rack](?design=demo-rack)

## Key devices

- [[opnsense]] · firewall
- [[pve-01]] · hypervisor
- [[nas-truenas]] · storage
- [[home-assistant]] · home automation

## This month

- [x] Move the cameras to the IoT VLAN
- [x] Replace the UPS battery
- [ ] Test the off-site restore
- [ ] Rack the spare server
`,
  },
  {
    id: 'demo-doc-network', title: 'Network overview', icon: '🌐', starred: true, age: 200, reviewed: 20,
    meta: ['template: network', 'tags: [network, vlan]', 'review_every: 6m'],
    body: NETWORK_V2,
    history: [{ age: 200, body: NETWORK_V1 }],
  },
  { id: 'demo-doc-runbooks', title: 'Runbooks', kind: 'folder', icon: '📕', age: 180 },
  {
    id: 'demo-doc-internet', title: 'Internet is down', parent: 'demo-doc-runbooks', starred: true, age: 150, reviewed: 30,
    meta: ['template: runbook', 'tags: [runbook, network]', 'review_every: 6m'],
    body: `# Internet is down

## Trigger

Nothing loads, on Wi-Fi and on cable. If only one device is affected, this is not the right page.

## Steps

- [ ] Is the fiber ONT light green? If it is red, it is the provider: call them and stop here.
- [ ] Open [[opnsense]] and check that the WAN has an address.
- [ ] Ping \`9.9.9.9\` from the firewall. If it answers, the problem is DNS: restart Pi-hole on pi-dns.
- [ ] Still down: reboot the ONT, wait two minutes, then reboot the firewall.

## Verification

\`\`\`bash
ping -c 3 9.9.9.9
dig homelable.net @192.168.1.31
\`\`\`

## Rollback

Changed a firewall rule today? OPNsense keeps the previous configs under _System → Configuration → Backups_.
`,
  },
  {
    id: 'demo-doc-restore', title: 'Restore a VM from backup', parent: 'demo-doc-runbooks', age: 95, reviewed: 95,
    meta: ['template: runbook', 'tags: [runbook, backup]', 'review_every: 3m'],
    body: `# Restore a VM from backup

## Preconditions

- [[nas-truenas]] is up: the backups live in \`tank/backups/proxmox\`.
- The target host has enough free memory.

## Steps

1. On [[pve-01]], open the _backups_ storage.
2. Pick the VM and the date, then **Restore**.
3. Give it a **new ID**, so the broken one stays there to compare.
4. Start it without network first and check the logs.

## Verification

The service answers, and its data is from the expected date.
`,
  },
  { id: 'demo-doc-decisions', title: 'Decisions', kind: 'folder', icon: '⚖️', age: 170 },
  {
    id: 'demo-doc-vpn', title: 'No port forwarding, VPN only', parent: 'demo-doc-decisions', age: 165,
    meta: ['template: decision', 'tags: [decision, security]'],
    body: `# No port forwarding, VPN only

## Status

Accepted.

## Context

Photos and home automation have to work away from home. Forwarding ports is easy, and exposes every bug of every service.

## Decision

WireGuard on [[opnsense]] is the only way in. Nothing else listens on the WAN.

## Consequences

- Every phone needs a VPN profile.
- Guests cannot open a shared link: accepted.
`,
  },
  { id: 'demo-doc-incidents', title: 'Incidents', kind: 'folder', icon: '🚨', age: 60 },
  {
    id: 'demo-doc-nasfull', title: 'NAS pool full', parent: 'demo-doc-incidents', age: 45,
    meta: ['template: incident', 'tags: [incident, storage]'],
    body: `# NAS pool full

## Timeline

| Time | Event |
|---|---|
| 07:10 | Photo uploads fail in Immich |
| 07:25 | The pool on [[nas-truenas]] is at 97% |
| 07:40 | Old snapshots deleted, back to 71% |

## Root cause

Hourly snapshots were kept forever.

## What to change

- [x] Keep hourly snapshots for two days, daily for a month
- [x] Alert at 80%
- [ ] Decide what to do with the old camera footage
`,
  },
  {
    id: 'demo-doc-fw', title: 'opnsense', kind: 'device', device: 'fw', icon: '🔥', age: 160, reviewed: 15,
    meta: ['tags: [network, critical]', 'criticality: high', 'review_every: 3m'],
    body: `# opnsense

> The way in and out of the house. If it is down, everything is.

## Device Information

| | |
|---|---|
| Type | firewall |
| IP | 192.168.1.1 |
| OS | OPNsense 26.7 |

## Services

### OPNsense — \`443/tcp\`

- **URL** — <https://192.168.1.1>
- **Purpose** — Firewall, DHCP, WireGuard
- **Credentials** — password manager, entry _Firewall_

## Configuration

- WAN on the ONT, LAN trunk to the core switch, VLAN 20 for IoT. Rules: [[Network overview]].
- The config is exported to [[nas-truenas]] every night.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| No internet anywhere | WAN has no address | [[Internet is down]] |
| VPN connects, nothing loads | DNS pushed to the client is wrong | Set it to 192.168.1.31 |
`,
  },
  {
    id: 'demo-doc-pve1', title: 'pve-01', kind: 'device', device: 'pve1', icon: '🧱', age: 140, reviewed: 40,
    meta: ['tags: [compute, critical]', 'criticality: high', 'review_every: 6m'],
    body: `# pve-01

> Main hypervisor. Runs what must stay up: home automation, passwords, monitoring.

## Device Information

| | |
|---|---|
| Type | proxmox |
| IP | 192.168.1.10 |
| OS | Proxmox VE 9 |
| CPU / RAM | 16 cores / 64 GB |

### Physical location

[Garage rack](?design=demo-rack), U11–U12.

## Guests

| Guest | Type | Role |
|---|---|---|
| [[home-assistant]] | VM | Home automation |
| vaultwarden | LXC | Passwords |
| grafana | LXC | Dashboards |

## Operations

### Backup

Every night at 02:00 to [[nas-truenas]]. To restore: [[Restore a VM from backup]].

### Update procedure

1. Update pve-02 first and wait a day.
2. Shut the guests down, then:

\`\`\`bash
apt update && apt full-upgrade
reboot
\`\`\`
`,
  },
  {
    id: 'demo-doc-nas', title: 'nas-truenas', kind: 'device', device: 'nas', icon: '💾', starred: true, age: 150, reviewed: 25,
    meta: ['tags: [storage, critical]', 'criticality: high', 'review_every: 3m'],
    body: `# nas-truenas

> Holds the files, the photos and every backup.

## Device Information

| | |
|---|---|
| Type | nas |
| IP | 192.168.1.20 |
| OS | TrueNAS SCALE |
| Pool | 4 x 12 TB RAIDZ1 |

## Datasets

| Dataset | Content | Snapshots |
|---|---|---|
| tank/photos | Immich library | Hourly |
| tank/media | Jellyfin | None |
| tank/backups | Proxmox, firewall, computers | Daily |

## Operations

### Backup

\`tank/photos\` and \`tank/backups\` are copied to pi-backup every night, then off-site.

### Replace a disk

1. Find the serial number in the TrueNAS alert.
2. Take the disk offline **before** pulling it.
3. Insert the new one and start the resilver: about a day.

## Changelog

- Snapshot retention fixed after [[NAS pool full]].
`,
  },
  {
    id: 'demo-doc-ha', title: 'home-assistant', kind: 'device', device: 'ha', icon: '🏡', age: 230, reviewed: 215,
    meta: ['tags: [automation]', 'criticality: medium', 'review_every: 6m'],
    body: `# home-assistant

> Lights, heating, cameras. A VM on [[pve-01]].

## Services

### Home Assistant — \`8123/tcp\`

- **URL** — <http://192.168.1.60:8123>
- **Depends on** — zigbee-hub, on the IoT VLAN

## Configuration

The only device of the IoT network allowed to reach the LAN: see [[Network overview]].

## Operations

### Update procedure

Read the breaking changes, take a snapshot on [[pve-01]], then update.
`,
  },
]
