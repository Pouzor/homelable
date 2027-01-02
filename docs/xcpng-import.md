# XCP-ng Import

Connects Homelable to **Xen Orchestra** (XO), the management server of an XCP-ng
pool, and brings the XCP-ng hosts and their VMs into the Device Inventory. It can
also **sync** on a schedule.

The import is read-only: it signs in, asks XO for its hosts, VMs and network
interfaces, and changes nothing.

> **Server-dependent feature** - requires the Homelable backend. It is hidden in
> the no-backend standalone/demo build.

---

## What is imported

- **Hosts**: one `xcpng` device per XCP-ng host, with its name, address, release,
  CPU cores and RAM.
- **VMs**: one `vm` device per VM that is not a template or a snapshot, with its
  power state (`online` when running), CPU count, RAM and the MAC of its first
  network interface.
- **Links**: a host-to-VM link for each VM, so approving a host can offer its VMs.

Hidden-by-default properties give the **UUID**, the **Kind**, the **CPU Cores**,
the **RAM** and the source. Everything goes to the Device Inventory as *pending*.
Nothing reaches a canvas until you approve it.

---

## Prerequisites

1. A reachable **Xen Orchestra** and a user that may read the pool. The import uses
   the user name and password of that XO account.
2. The XO address, with the port if it is not the default: `xo.example.lan`.

### Encryption

The password travels over this connection, so the import uses **TLS (`wss`)**.
A self-signed certificate works with **Verify TLS certificate** off, which is the
default. An XO with no certificate can be reached with an address that starts with
`ws://`, for example `ws://xo.example.lan`. The password then crosses the network
unencrypted. Use it only on a network you trust.

---

## Importing

Open **Import** in the sidebar and pick **XCP-ng**. Enter the XO host, the user and
the password. **Test Connection** signs in and says how many hosts and VMs it found.
**Import to Inventory** runs the import and records it in Scan History.

Leave the user and password blank to use the ones from the server `.env`. They are
only ever sent to the `XCPNG_HOST` configured there. Any other address needs its own.

---

## Matching

Identity is `xcpng-host-{uuid}` or `xcpng-vm-{uuid}`. A device an IP scan or another
import found first is the same row when it matches, in this order:

1. the identity above;
2. a row holding both the IP and the MAC;
3. a row with no identity yet that holds the IP;
4. a row holding the MAC.

Re-importing updates rows in place and never deletes anything. A device drawn on a
canvas keeps its status. A device approved earlier and drawn on no canvas any more
comes back as pending. The host-to-VM links of the imported hosts are replaced by the
new set. Links of another XO server are left alone.

---

## Auto-sync

Connection settings live in the server `.env` only. The user and password are never
written to disk by the app and never returned by the API.

```env
XCPNG_HOST=xo.example.lan
XCPNG_USERNAME=user@example.com
XCPNG_PASSWORD=xxxxxxxx
XCPNG_VERIFY_TLS=false
```

With those set, **Settings > XCP-ng auto-sync** turns on a scheduled import into the
pending inventory (minimum 5 minutes) and offers **Re-sync now**. Each run appears in
Scan History under **XCP-ng**.

---

## Troubleshooting

The messages come from the import itself:

- **Authentication failed** - the user or password is wrong.
- **TLS verification failed** - the certificate is not trusted: untick Verify TLS
  certificate, or install a trusted certificate on XO. The same message can appear
  when XO has no TLS at all and the import tried `wss`. Then use a `ws://` address.
- **Connection to XO server timed out** / **Connection refused by XO server** - the
  address or port is wrong, or a firewall is in the way.
- **XO host could not be resolved** - the name does not resolve from the backend.
- **XO API connection failed: ...** - anything else. The backend log has the detail.
- **A VM has no address** - this import does not read guest addresses. The VM comes
  in with its MAC. Give it an address on approve.

---

## What was tested

Unit tests cover the parser (hosts, VMs, templates and snapshots, the first network
interface), the TLS rule, the matching rules, the link replacement and the credential
rules. They use made-up answers.

The import was also run against a live Xen Orchestra, read-only, from a build of this
code. It reached XO over `wss` with a trusted certificate, behind a reverse proxy that
forwards the WebSocket. It found 2 hosts and 7 VMs, with 7 host-to-VM links. Every VM had
a MAC and a host, and no id was repeated. The release of that XO was not recorded, so
other releases are not verified. A connection over plain `ws://` was not tried by this
build.
