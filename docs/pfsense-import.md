# pfSense Import

Connects Homelable to a **pfSense** firewall through the pfSense REST API and
brings the firewall itself, the devices holding a DHCP lease and, optionally,
the hosts its ARP table lists into the Device Inventory. It can also **sync** on
a schedule.

The import is read-only: it only sends `GET` requests and never changes
anything on the firewall.

> **Server-dependent feature** - requires the Homelable backend. It is hidden in
> the no-backend standalone/demo build.

pfSense has no API of its own. This import reads the **REST API package**
(`pfSense-pkg-RESTAPI`, https://pfrest.org), version 2. Install the package on
the firewall first.

---

## What is imported

- **Firewall** (on by default): the firewall as one `firewall` device, at its
  LAN address, identified by its LAN MAC. Hidden-by-default properties give the
  **pfSense version** and one **Interface** row per assigned interface (LAN,
  WAN, OPTn, VLANs): device, address and link status.
- **DHCP clients** (on by default): every device holding a DHCP lease, with its
  hostname, IP and MAC. Properties: the **Firewall interface** it is on,
  **DHCP** (`dynamic`, or `reserved` for a static mapping), the **DHCP leases**
  when it holds more than one, **Lease expires**, and **Seen by** (DHCP, ARP or
  both).
- **ARP-only hosts** (opt-in): hosts the firewall talked to recently that hold
  no lease, such as servers with a fixed address. The ARP table gives them an
  address and a MAC. pfSense also gives the reverse-DNS name, when it has one,
  and the import uses it as the name. Without one, the host is labelled by its
  IP.

Clients land as `generic`. Retype them on approve, as with any discovery.
Everything goes to the Device Inventory as *pending*. Nothing reaches a canvas
until you approve it. Properties stay hidden on the node until you show them
from the right panel.

### Expired leases

pfSense keeps expired leases in its list after a device leaves the network. The
import skips them, so a device that left does not come back as a client. A
device that is still in the ARP table comes in through **ARP-only hosts**.

### Addresses nobody answered

The ARP table also lists addresses the firewall asked for and got no answer from.
Their MAC reads `(Incomplete)`. They are not hosts, and the import skips them. A row
whose MAC is blank, or is not six hex pairs, is skipped the same way.

### One client per MAC

A device can hold several leases. On the firewall tested, a static mapping sat
beside the expired leases it replaced. The import keeps one device per MAC. Its
name comes from whichever lease carries one (`*` and `?` mean none). Its address
is the one the ARP table sees it at, else its newest lease's. A static mapping has
no end date and counts as the newest. The firewall's own MACs are never imported
as clients.

**Lease expires** shows the end date as pfSense writes it, for example
`2026/12/20 19:12:05`. pfSense does not say which time zone that is.

---

### Differences from the OPNsense import

The two imports give the same result, with two properties missing on pfSense.
The pfSense REST API does not expose them with a `GET` request:

- **DHCP server** - which server (ISC or Kea) holds the leases. The endpoint for
  it, `services/dhcp_server/backend`, answers `405` to a `GET`. It only accepts
  `PATCH`, which would change the firewall, so the import never calls it.
  **Test Connection** therefore does not name the DHCP server.
- **Vendor of the MAC** - the OPNsense ARP table carries a manufacturer name.
  The pfSense one does not.

---

## Prerequisites

1. The **REST API package** installed on the firewall (https://pfrest.org).
2. An **API key**: System > REST API > Keys. The key has the privileges of the
   user that made it, so a user that may only read is enough. The import reads
   these endpoints:
   - `GET /api/v2/system/version`
   - `GET /api/v2/status/interfaces`
   - `GET /api/v2/diagnostics/arp_table`
   - `GET /api/v2/status/dhcp_server/leases`

   A privilege the user lacks is not fatal. The import reads what it may, and
   **Test Connection** names the endpoints the key was refused. Only a key that
   may read none of the interfaces, the ARP table and the leases is rejected.
3. The firewall's **web GUI address** reachable from the Homelable backend,
   including the port if it is not 443, e.g. `https://192.168.1.1:10443`. The
   API lives under `/api` at the GUI root. A page path pasted from the browser
   is dropped.

   pfSense ships a self-signed certificate, so **Verify TLS certificate** is
   off by default. Tick it once the GUI has a trusted certificate. An import
   about the firewall in `PFSENSE_URL` can turn the check on, but never off when
   `PFSENSE_VERIFY_TLS=true`, whether it uses the server's key or one typed in
   the dialog. An import about another address keeps its own choice.

   The URL takes no user name or password in front of the host (such a URL is refused),
   because the URL is shown in Settings and in Scan History.

---

## Importing

Open **Import** in the sidebar and pick **pfSense**. Enter the URL and the API
key, then tick what to import:

- **Firewall** - the firewall itself, with its interfaces and version.
- **DHCP clients** - every device holding a lease.
- **ARP-only hosts** - fixed-address hosts the firewall talked to recently.

**Test Connection** checks the key and shows the release and how many clients
the ticked sources would bring in. **Import to Inventory** runs the import,
records it in Scan History and opens the Device Inventory on what it found.

Leave the key blank to use the one from the server `.env`. The key is only ever
sent to the `PFSENSE_URL` configured there. Any other address needs its own
key.

---

## Matching

A device is identified by its MAC (`pfsense-{mac}`). Re-importing updates rows
in place and never deletes anything: an approved device stays approved, and a
hidden device the firewall still reports comes back as pending.

A device an IP scan or another import found first is the same row when the MAC
matches, so nothing is duplicated. It gains the pfSense properties and the
`PFSENSE` source badge but keeps its own name and type. On a row only pfSense
has seen, a re-sync refreshes them too: a client renamed or readdressed by DHCP
is updated.

---

## Auto-sync

Connection settings live in the server `.env` only. The API key is never
written to disk by the app and never returned by the API.

```env
PFSENSE_URL=https://192.168.1.1:10443
PFSENSE_API_KEY=xxxxxxxxxxxxxxxx
PFSENSE_VERIFY_TLS=false
```

With those set, **Settings > pfSense auto-sync** turns on a scheduled import
into the pending inventory (minimum 5 minutes), chooses which of the three
sources it imports, and offers **Re-sync now**. Each run appears in Scan
History under **pfSense**.

---

## Troubleshooting

- **pfSense rejected the API key** - the key is wrong or was deleted, or the
  REST API package is not installed.
- **The API key's user may read neither the interfaces, the ARP table nor the
  DHCP leases** - the user lacks the privileges above. Add them, or use
  another user.
- **The firewall's TLS certificate is not trusted** - untick Verify TLS
  certificate for the default self-signed one, or install a trusted
  certificate on the GUI.
- **pfSense answered ... with no JSON** - the URL serves a page, not the API:
  usually a reverse proxy or another service on that address. Enter the GUI's
  own address and port.
- **No pfSense REST API at ...** - nothing answers under `/api/v2` there. Check
  that the package is installed.
- **Cannot reach ...** / **did not answer in time** - the backend cannot reach
  the address: check the URL, the port and any firewall rule between them. In a
  container, slow name lookups can cause this. One podman network tested gave
  5 to 15 seconds per lookup, longer than the 8-second connect timeout. Test
  with the firewall's IP address, or add the name to the container with an
  `extra_hosts` entry.
- **A client has no name** - its device sent no hostname with its DHCP
  request, so the lease shows `*`. Name it on approve, or give it a static
  mapping with a hostname in pfSense.

---

## What was tested

The response fields come from the REST API package source (`Models/*.inc`).
The import was also run, with `GET` requests only, against a live pfSense
2.9.0-RELEASE. It read the firewall and 152 DHCP clients (the fixtures are a trimmed
sample of that answer: 16 interfaces, 39 ARP rows, 24 leases).

`backend/tests/fixtures/pfsense/2.9.0` holds the answers of that run, trimmed
and scrubbed of MACs, addresses, names and descriptions. The service tests
replay them, as the OPNsense tests replay theirs. The live run showed three
things the package source does not say:

- The ARP `hostname` is `?` on every entry. The import treats `?` as no name, and
  takes the reverse-DNS name (`dnsresolve`) instead. It uses the ARP `hostname`
  first whenever it names something.
- pfSense keeps expired leases in its list. The import skips them.
- Some ARP rows have the MAC `(Incomplete)`. The import skips them.
- An interface's `subnet` is a netmask such as `255.255.255.0`. The import shows
  it as the prefix length, `/24`.
- The DHCP backend endpoint does not answer a `GET`.

There is no lab script like `scripts/opnsense-test-vm.sh`. The fixtures come
from a real firewall, and only that release was recorded.
