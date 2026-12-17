# OPNsense Import

Connects Homelable to an **OPNsense** firewall through its built-in API and
brings the firewall itself, the devices holding a DHCP lease and, optionally,
the hosts its ARP table lists into the Device Inventory. It can also **sync** on
a schedule.

The import is read-only: it only sends `GET` requests and never changes
anything on the firewall.

> **Server-dependent feature** - requires the Homelable backend. It is hidden in
> the no-backend standalone/demo build.

---

## What is imported

- **Firewall** (on by default): the firewall as one `firewall` device, at its
  LAN address, identified by its LAN MAC. Hidden-by-default properties give the
  **OPNsense version** and one **Interface** row per assigned interface (LAN,
  WAN, OPTn, VLANs): device, VLAN tag, address and link status.
- **DHCP clients** (on by default): every device holding a DHCP lease, with its
  hostname, IP and MAC, and the vendor of its MAC when OPNsense knows it.
  Properties: the **Firewall interface** it is on, **DHCP** (`dynamic` or
  `reserved` for a static mapping), the **DHCP server**, the **DHCP leases**
  when it holds more than one, **Lease expires**, and **Seen by** (DHCP, ARP or
  both).
- **ARP-only hosts** (opt-in): hosts the firewall talked to recently that hold
  no lease, such as servers with a fixed address. The ARP table gives them an
  address and a MAC but usually no name, so they are labelled by their IP.

Clients land as `generic`; retype them on approve, as with any discovery.
Everything goes to the Device Inventory as *pending*; nothing reaches a canvas
until you approve it. Properties stay hidden on the node until you show them
from the right panel.

### DHCP servers

OPNsense has shipped several DHCP servers over time. The import asks each one
and merges what they return, so it works whichever is in use:

| Server | Notes |
|--------|-------|
| Dnsmasq | The default on new installs since 25.7 |
| Kea | Answers with an empty list when installed but not running |
| ISC | Removed from 26.7; still read on older releases |

**Test Connection** names the servers that hold leases.

### One client per MAC

A device can hold several leases: a renewal under another client id is a new
lease, at another address. The import keeps one device per MAC. Its name
comes from whichever lease carries one (`*` means none), and its address is
the one the ARP table sees it at, else the newest lease's. The firewall's own
MACs are never imported as clients.

---

## Prerequisites

1. An **API key pair**: System > Access > Users, then the key icon of a user.
   OPNsense downloads a file holding the `key` and the `secret`; the secret is
   shown only once.

   Prefer a dedicated user allowed only to read what the import uses: the ARP
   table, the DHCP leases, the interfaces overview and the firmware status. A
   privilege it lacks is not fatal. The import reads what it may, and
   **Test Connection** names the endpoints the key was refused. Only a key that
   may read none of the interfaces, the ARP table and the leases is rejected.
2. The firewall's **web GUI address** reachable from the Homelable backend,
   e.g. `https://192.168.1.1`. The API lives under `/api` at the GUI root; a
   page path pasted from the browser is dropped.

   OPNsense ships a self-signed certificate, so **Verify TLS certificate** is
   off by default. Tick it once the GUI has a trusted certificate. An import
   that uses the server's secret can turn the check on, but never off when
   `OPNSENSE_VERIFY_TLS=true`.

---

## Importing

Open **Import** in the sidebar and pick **OPNsense**. Enter the URL and the API
key and secret, then tick what to import:

- **Firewall** - the firewall itself, with its interfaces and version.
- **DHCP clients** - every device holding a lease.
- **ARP-only hosts** - fixed-address hosts the firewall talked to recently.

**Test Connection** checks the key and shows the release, the DHCP servers in
use and how many clients the ticked sources would bring in. **Import to
Inventory** runs the import, records it in Scan History and opens the Device
Inventory on what it found.

Leave the key and secret blank to use the ones from the server `.env`. The
secret is only ever sent to the `OPNSENSE_URL` configured there; any other
address needs its own key pair.

---

## Matching

A device is identified by its MAC (`opnsense-{mac}`). Re-importing updates rows
in place and never deletes anything: an approved device stays approved, and a
hidden device the firewall still reports comes back as pending.

A device an IP scan or another import found first is the same row when the MAC
matches, so nothing is duplicated. It gains the OPNsense properties and the
`OPNSENSE` source badge but keeps its own name and type. On a row only OPNsense
has seen, a re-sync refreshes them too: a client renamed or readdressed by DHCP
is updated.

---

## Auto-sync

Connection settings live in the server `.env` only. The API key and secret are
never written to disk by the app and never returned by the API.

```env
OPNSENSE_URL=https://192.168.1.1
OPNSENSE_API_KEY=xxxxxxxxxxxxxxxx
OPNSENSE_API_SECRET=xxxxxxxxxxxxxxxx
OPNSENSE_VERIFY_TLS=false
```

With those set, **Settings > OPNsense auto-sync** turns on a scheduled import
into the pending inventory (minimum 5 minutes), chooses which of the three
sources it imports, and offers **Re-sync now**. Each run appears in Scan
History under **OPNsense**.

---

## Troubleshooting

- **OPNsense rejected the API key and secret** - the pair is wrong, or the key
  was deleted. The key is the user name, the secret the password: check they
  are not swapped.
- **The API key's user may read neither the interfaces, the ARP table nor any
  DHCP lease** - the user lacks the privileges above. Add them, or use another
  user.
- **The firewall's TLS certificate is not trusted** - untick Verify TLS
  certificate for the default self-signed one, or install a trusted
  certificate on the GUI.
- **OPNsense answered ... with no JSON** - the URL serves a page, not the API:
  usually a reverse proxy or another service on that address. Enter the GUI's
  own address.
- **No OPNsense API at ...** - nothing answers under `/api` there.
- **Cannot reach ...** / **did not answer in time** - the backend cannot reach
  the address: check the URL, the port and any firewall rule between them.
- **A client has no name** - its device sent no hostname with its DHCP
  request, so the lease shows `*`. Name it on approve, or give it a static
  mapping with a hostname in OPNsense.

---

## Testing against a real firewall

`scripts/opnsense-test-vm.sh` builds a throwaway OPNsense on a Proxmox host: a
VM from the official nano image on an isolated bridge, with a few Alpine
containers as DHCP clients. `scripts/opnsense-test-setup.py` then creates an API
key and records the API's answers as test fixtures
(`backend/tests/fixtures/opnsense/<version>/`), MAC addresses scrubbed. The
header of each script gives the full procedure.
