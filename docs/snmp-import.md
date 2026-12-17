# SNMP / LLDP Import

Reads the **LLDP neighbour table** and the **MAC table** of your switches over
**SNMP** and answers "what is plugged into which port". Each switch and every
device it sees land in the Device Inventory, together with the cables between them. Approve both ends
of a cable onto a canvas and the edge is drawn, labelled with the port at each
end and the link speed.

> **Server-dependent feature** - requires the Homelable backend. It is hidden in
> the no-backend standalone/demo build.

The import is **read-only**: it only sends SNMP GET/GETBULK requests and never
changes anything on a switch.

---

## Before you start

On each switch:

1. **Turn LLDP on.** It is often on by default (HP/Aruba, MikroTik, TP-Link
   Omada, UniFi, Cisco SG). On a Linux host, `apt install lldpd` makes it
   advertise itself too.
2. **Turn SNMP on**, read-only, with either a v2c **community** or, better, a
   v3 **user**. A v2c community travels in clear text on the network.
3. **Allow the Homelable server** in the switch's SNMP access list. Under Docker
   this is the Docker host's IP: the requests leave through it.

To check from the Homelable host:

```bash
snmpwalk -v2c -c <community> <switch-ip> 1.0.8802.1.1.2.1.4.1.1.9   # LLDP neighbour names
```

An empty answer means LLDP is off, or the switch keeps its LLDP data out of
SNMP. A timeout means the community, the version or the access list is wrong.

---

## Running an import

**Import → SNMP / LLDP**, then:

- **Switches** - one host or IP per line (up to 32). The order does not matter.
  Add your router if it answers SNMP: its ARP cache gives the hosts their address.
- **Port** - 161 unless you moved it.
- **Version** - v2c with a community, or v3 with a user, an auth protocol and
  password (SHA-256 by default) and a privacy protocol and password (AES by
  default; pick `none` for authNoPriv).

- **Hosts from the MAC tables** (on by default) - see below. **Add hosts the
  inventory does not know** (off by default) and **Max MACs per port** (1) tune it.

**Test Connection** walks every switch and lists how each one answered: its
name, its number of LLDP neighbours and of hosts placed by MAC, or why it did
not answer. It also lists the shared ports it skipped. **Import to
Inventory** does the same, then writes the result. A switch that does not
answer does not stop the others. It is reported, and the cables it reported
last time are kept.

Each run appears in **Scan History** as an SNMP run.

---

## What is imported

- **Each switch you listed**, named from `sysName`, with its IP and its MAC
  (the LLDP chassis id) and a hidden **System** property (`sysDescr`).
- **Each LLDP neighbour**: other switches, APs, routers, and servers running
  lldpd. Each one gets the name, MAC and management address it advertises,
  plus a hidden **Switch port** property such as `desk-sw ether2`.
- **Hosts that send no LLDP** (Raspberry Pis, NAS boxes, printers, IoT): see
  [Hosts from the MAC tables](#hosts-from-the-mac-tables).
- **One link per cable**, from the end nearer your router to the other end.
  It is labelled with both ports (`port 3 → sfp1`) and carries the speed the
  switch reports for its port (`10 Gbps`). Two cables between the same pair of
  devices make one link carrying both labels.

The suggested type comes from the capabilities each device advertises: access
point → `ap`, router → `router`, bridge → `switch`. A switch you listed stays a
`switch` even if it also routes (a MikroTik CRS does both). A Linux host is a
`server`, whatever its bridges advertise, unless its description names a
network OS (OpenWrt, RouterOS, VyOS…). It is a suggestion: retype on approve as
usual.

Devices are matched to what is already in the inventory by MAC, then by
address, so a machine an IP scan, Proxmox or UniFi found first stays one row.
It keeps its name and type, and only gains the SNMP link and properties.

Everything lands as *pending*; nothing reaches a canvas until you approve it.

### Hosts from the MAC tables

Most machines never send LLDP. Each switch still knows which MAC address sits
behind which port: its forwarding table (Q-BRIDGE-MIB, or BRIDGE-MIB on older
agents). The ARP caches of the listed devices then give each MAC its address.

- A MAC shows on every switch on its way, so it is placed on the port that
  holds the **fewest MACs**: its access port.
- A port with an LLDP neighbour is an uplink: nothing behind it is placed there.
  Wi-Fi clients stay off the AP's switch port, and VMs stay off their
  hypervisor's port. The Proxmox and Unraid imports already link guests to
  their host.
- A port with more MACs than **Max MACs per port** (default 1) is **shared**:
  an unmanaged switch, an AP without LLDP, or a hypervisor. It is skipped and
  listed. Raise the limit to link every host behind it to that port anyway.
- By default a host is only linked when the inventory **already knows it**:
  matched by MAC, or by the address the ARP cache gives it when that row holds
  no other MAC. The row keeps its name and type, and gains a **Switch port**
  property and the link. Tick **Add hosts the inventory does not know** to also
  create pending rows, named by address, for the rest. A busy network has many
  phones and guests, which is why this is off by default.

A host that moved to another port is relinked on the next import.

### Which way the links point

The tree starts at your **router** when another source already knows it as one:
a `router` or `firewall` found by an IP scan or a UniFi or Omada import, or
added to the inventory by hand. Otherwise it starts at the switch with the most
cables.
A router that only SNMP has seen is not trusted to lead, because many switches
advertise routing too.

---

## Server configuration (optional)

To avoid typing the credential, set it in `.env`. The form then lists these
hosts and uses this credential, which is **only ever sent to the hosts in
`SNMP_HOSTS`**. Any other host needs its credential typed in the form.

```env
SNMP_HOSTS=["192.168.1.2","192.168.1.3"]
SNMP_PORT=161
SNMP_VERSION=2c                      # or 3
SNMP_COMMUNITY=public
SNMP_V3_USER=homelable
SNMP_V3_AUTH_PROTO=SHA256            # MD5|SHA|SHA224|SHA256|SHA384|SHA512
SNMP_V3_AUTH_KEY=
SNMP_V3_PRIV_PROTO=AES               # none|DES|3DES|AES|AES192|AES256
SNMP_V3_PRIV_KEY=
SNMP_TIMEOUT=3                       # seconds per request
SNMP_RETRIES=1
```

The app never writes the credential anywhere, and no API returns it.

### Auto-sync

With `SNMP_HOSTS` and a credential set, **Settings → SNMP auto-sync** re-walks
those hosts on a schedule (5 min to 24 h, default 1 h) and offers **Re-sync
now**. The same MAC-table options as the import form apply, saved with the
schedule. Each run shows in Scan History; a switch that does not answer is
noted on the run and keeps the links it reported last time.

The sync refreshes the pending inventory and its links. It **never edits a
canvas**: links found later reach a canvas through the link review below.

### Reviewing links on a canvas

Approving a device draws its links once. When a later import or sync finds a
link between two devices already on the canvas, sees a cable move, or reads a
new port name or speed, the toolbar shows **N link changes**. It opens a list:

- **Draw**: links between two nodes that no edge joins yet;
- **Update**: an edge drawn from SNMP whose port label or speed changed;
- **Remove**: an edge drawn from SNMP that the switches no longer report.

Untick what you want to keep as it is, then **Apply**. The canvas is edited
like any other change (Undo works), and **nothing is stored until you save**.

Only edges drawn from an SNMP link are ever updated or removed. An edge you
drew yourself is never touched, and any edge between two nodes counts as
drawing their link. A switch that did not answer the last import keeps the
links it reported before, so its edges are not listed for removal. Edges
approved before this version carry no source and are left alone.

```env
SNMP_SYNC_ENABLED=false
SNMP_SYNC_INTERVAL=3600
```

---

## Not covered (yet)

- Hosts behind an **unmanaged switch** get no port of their own: that switch is
  invisible to SNMP. Its port is reported as shared.
- Cisco's per-VLAN MAC tables (`community@vlan`) are not read.
- CDP and other vendor-only neighbour protocols, LLDP-V2-MIB, and SNMPv1.

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `No SNMP response received before timeout` | Wrong community / v3 user, wrong version, the switch's access list, or a firewall on UDP 161. |
| `Wrong SNMP PDU digest` | Wrong v3 auth password or protocol. |
| `Unknown USM user` | The v3 user does not exist on that switch. |
| Connected, 0 LLDP neighbours | LLDP is off, or nothing LLDP-capable is plugged in. |
| A port shows as `port 12` | The switch names its ports with bare numbers (HP, Netgear). |
| A neighbour appears twice | It advertises a different chassis id to different switches. Merge the two rows in the inventory. |
| A host is not linked | It is not in the inventory yet (run an IP scan, or tick **Add hosts the inventory does not know**), or its port is shared. |
| Hosts have no address | No listed device has them in its ARP cache: add the router to the list. |

A switch that gives odd results helps everyone when its walk is shared. Run the
commands below and attach the output to an issue, with addresses and names
replaced:

```bash
snmpwalk -On -v2c -c <community> <switch-ip> 1.0.8802.1.1.2 > lldp.walk
snmpwalk -On -v2c -c <community> <switch-ip> 1.3.6.1.2.1.31.1.1.1 > ifx.walk
snmpwalk -On -v2c -c <community> <switch-ip> 1.3.6.1.2.1.1 > system.walk
snmpwalk -On -v2c -c <community> <switch-ip> 1.3.6.1.2.1.17 > bridge.walk     # MAC table
snmpwalk -On -v2c -c <community> <router-ip> 1.3.6.1.2.1.4.35 > arp.walk
```
