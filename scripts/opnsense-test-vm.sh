#!/usr/bin/env bash
# A real OPNsense firewall on Proxmox VE, for testing the OPNsense import.
#
# OPNsense is FreeBSD: it cannot run in an LXC, so this builds a KVM VM from the
# official nano image (preinstalled, no installer), on an isolated bridge with a
# few Alpine containers as DHCP clients. Nothing touches the home LAN: the
# firewall's WAN NIC is created link-down unless WAN_BRIDGE is set.
#
# Run it ON the Proxmox host, as root:
#
#   scripts/opnsense-test-vm.sh up       bridge + download/verify image + VM, boots it
#   scripts/opnsense-test-vm.sh lan      move the LAN to LAN_IP/24 with DHCP on, over
#                                        the serial console (opnsense-test-console.py)
#   scripts/opnsense-test-vm.sh clients  CLIENT_COUNT Alpine CTs on the bridge, via DHCP
#   scripts/opnsense-test-vm.sh status   guests, and whether the web GUI answers
#   scripts/opnsense-test-vm.sh tunnel   the ssh command to reach the GUI from your machine
#   scripts/opnsense-test-vm.sh down     stop the VM and the clients, keeping them
#   scripts/opnsense-test-vm.sh purge    destroy the VM and the clients (not the bridge)
#   scripts/opnsense-test-vm.sh purge-clients  destroy the clients only
#   scripts/opnsense-test-vm.sh purge-bridge   remove the bridge too
#
# Then, on your machine: open the tunnel and run scripts/opnsense-test-setup.py
# (API key, fixture recording). In Homelable use Import > OPNsense with
# https://localhost:8443, Verify TLS off.
#
# Why `lan`: the image boots with LAN 192.168.1.1/24, a common home subnet; the
# Proxmox host could not reach it without clashing with its own route. `lan`
# moves it to LAN_IP (default 10.99.0.1) before anything else talks to it.
set -euo pipefail

VERSION="${OPNSENSE_VERSION:-26.7}"
# SHA256 of OPNsense-26.7-nano-amd64.img.bz2 from the 26.7 release notes.
# Another version needs its own: OPNSENSE_SHA256=... (from its release notes).
DEFAULT_SHA256="28d5e2f37e40d87468a924e3006ef10e2ddc6de485b85333d9e3958c84d0cb9d"
MIRROR="${OPNSENSE_MIRROR:-https://pkg.opnsense.org/releases/mirror}"

VMID="${VMID:-9100}"
CLIENT_BASE_ID="${CLIENT_BASE_ID:-9101}"
CLIENT_COUNT="${CLIENT_COUNT:-3}"
STORAGE="${STORAGE:-}"                 # blank = the only active storage that takes the content
TEMPLATE_STORAGE="${TEMPLATE_STORAGE:-}"
BRIDGE="${BRIDGE:-vmbr99}"
WAN_BRIDGE="${WAN_BRIDGE:-}"          # blank = WAN NIC link-down on $BRIDGE
LAN_IP="${LAN_IP:-10.99.0.1}"
HOST_IP="${HOST_IP:-10.99.0.2}"        # the Proxmox host's address on $BRIDGE
PREFIX="hltest"
VM_NAME="${PREFIX}-opnsense"
CACHE="${CACHE_DIR:-/var/tmp/opnsense-test}"
NODE="$(hostname)"

die() { echo "error: $*" >&2; exit 1; }

need_pve() {
  local tool
  for tool in qm pct pvesh pveam; do
    command -v "$tool" >/dev/null || die "run this on a Proxmox VE host ($tool not found)"
  done
  [ "$(id -u)" -eq 0 ] || die "run as root"
}

# A guest id is ours when it is free or carries our name; anything else is the user's.
guard_id() {
  local id="$1" want="$2" name=""
  if qm status "$id" >/dev/null 2>&1; then
    name="$(qm config "$id" | awk '/^name:/ {print $2}')"
  elif pct status "$id" >/dev/null 2>&1; then
    name="$(pct config "$id" | awk '/^hostname:/ {print $2}')"
  else
    return 0
  fi
  [ "$name" = "$want" ] || die "guest $id exists and is not ours ($name); set VMID / CLIENT_BASE_ID"
}

# The named storage, else the first active one holding this content type
# (images = VM disks, rootdir = CT volumes, vztmpl = CT templates).
pick_storage() {
  local content="$1" wanted="$2" found
  found="$(pvesm status --content "$content" --enabled 1 2>/dev/null | awk 'NR>1 && $3=="active" {print $1}')"
  if [ -n "$wanted" ]; then
    grep -qx "$wanted" <<<"$found" || die "storage '$wanted' is not an active storage for '$content' (have: $(echo "$found" | xargs))"
    echo "$wanted"
  else
    [ -n "$found" ] || die "no active storage accepts '$content'; set it with STORAGE= / TEMPLATE_STORAGE="
    # Never guess between several: the user names the one to fill.
    [ "$(wc -l <<<"$found")" -eq 1 ] \
      || die "several storages accept '$content' ($(echo "$found" | xargs)); choose one with STORAGE= (VM disk, CT volumes) or TEMPLATE_STORAGE= (CT templates)"
    echo "$found"
  fi
}

bridge_exists() { ip link show "$BRIDGE" >/dev/null 2>&1; }

ensure_bridge() {
  if bridge_exists; then
    echo "Bridge $BRIDGE exists."
    return
  fi
  # A non-default route already covering LAN_IP means the subnet is in use here.
  local clash
  clash="$(ip -4 route show to match "$LAN_IP" | grep -v '^default' || true)"
  [ -z "$clash" ] || die "$LAN_IP is already routed on this host ($clash); set LAN_IP and HOST_IP to a free /24"
  echo "Creating isolated bridge $BRIDGE ($HOST_IP/24, no physical port)..."
  pvesh create "/nodes/$NODE/network" --iface "$BRIDGE" --type bridge --autostart 1 \
    --cidr "$HOST_IP/24" --bridge_vlan_aware 1 --comments "Homelable OPNsense test lab"
  pvesh set "/nodes/$NODE/network"
}

fetch_image() {
  local sha="${OPNSENSE_SHA256:-}"
  if [ -z "$sha" ]; then
    [ "$VERSION" = "26.7" ] || die "OPNSENSE_VERSION=$VERSION needs OPNSENSE_SHA256 (from its release notes)"
    sha="$DEFAULT_SHA256"
  fi
  local bz="$CACHE/OPNsense-${VERSION}-nano-amd64.img.bz2"
  IMG="$CACHE/OPNsense-${VERSION}-nano-amd64.img"
  mkdir -p "$CACHE"
  if [ ! -f "$IMG" ]; then
    if [ ! -f "$bz" ]; then
      echo "Downloading $MIRROR/$(basename "$bz") (~470 MB)..."
      curl -fL --retry 3 -o "$bz.part" "$MIRROR/$(basename "$bz")"
      mv "$bz.part" "$bz"
    fi
    echo "$sha  $bz" | sha256sum -c - || { rm -f "$bz"; die "checksum mismatch, download removed"; }
    bunzip2 -k "$bz"
  fi
}

cmd_up() {
  need_pve
  guard_id "$VMID" "$VM_NAME"
  ensure_bridge
  if qm status "$VMID" >/dev/null 2>&1; then
    echo "VM $VMID exists."
  else
    fetch_image
    local disk_storage
    disk_storage="$(pick_storage images "$STORAGE")"
    echo "VM disk on storage '$disk_storage'."
    local wan="virtio,bridge=${WAN_BRIDGE:-$BRIDGE}"
    [ -n "$WAN_BRIDGE" ] || wan="$wan,link_down=1"
    echo "Creating VM $VMID ($VM_NAME)..."
    # net0 -> vtnet0, net1 -> vtnet1. The serial socket is what `lan` drives.
    qm create "$VMID" --name "$VM_NAME" --memory 2048 --cores 2 --ostype other \
      --scsihw virtio-scsi-pci --scsi0 "$disk_storage:0,import-from=$IMG" --boot order=scsi0 \
      --serial0 socket --net0 "virtio,bridge=$BRIDGE" --net1 "$wan" \
      --description "Homelable OPNsense import test lab (scripts/opnsense-test-vm.sh)"
  fi
  qm start "$VMID" 2>/dev/null || true
  echo "Booting. Next: $0 lan   (waits for the console, ~2-3 min on first boot)"
}

cmd_lan() {
  need_pve
  [[ "$(qm status "$VMID" 2>/dev/null)" == *running* ]] || die "VM $VMID is not running; $0 up"
  python3 "$(dirname "$0")/opnsense-test-console.py" \
    --socket "/var/run/qemu-server/${VMID}.serial0" --lan-ip "$LAN_IP" --prefix 24
  wait_gui
}

# The newest Alpine built for this host: the index also lists arm64 builds,
# which sort after amd64 and fail at start with "Exec format error".
latest_alpine() {
  local arch
  arch="$(dpkg --print-architecture)"
  pveam update >/dev/null
  pveam available --section system | awk -v a="_${arch}." '/alpine-3/ && index($2, a) {print $2}' | sort -V | tail -1
}

cmd_clients() {
  need_pve
  bridge_exists || die "bridge $BRIDGE missing; $0 up"
  local tpl tpl_storage ct_storage
  tpl_storage="$(pick_storage vztmpl "$TEMPLATE_STORAGE")"
  ct_storage="$(pick_storage rootdir "$STORAGE")"
  echo "Templates on '$tpl_storage', container volumes on '$ct_storage'."
  tpl="$(latest_alpine)"
  [ -n "$tpl" ] || die "no Alpine template in pveam available"
  grep -qF "$tpl" <<<"$(pveam list "$tpl_storage")" || pveam download "$tpl_storage" "$tpl"
  local i id name
  for i in $(seq 1 "$CLIENT_COUNT"); do
    id=$((CLIENT_BASE_ID + i - 1))
    name="${PREFIX}-client${i}"
    guard_id "$id" "$name"
    if ! pct status "$id" >/dev/null 2>&1; then
      echo "Creating CT $id ($name)..."
      pct create "$id" "$tpl_storage:vztmpl/$tpl" --hostname "$name" \
        --memory 64 --swap 0 --cores 1 --rootfs "$ct_storage:1" --unprivileged 1 \
        --net0 "name=eth0,bridge=$BRIDGE,ip=dhcp" --description "Homelable OPNsense test client"
    fi
    if [[ "$(pct status "$id")" != *running* ]]; then
      pct start "$id" || die "CT $id did not start; details: pct start $id --debug 2>&1 | tail -40"
    fi
  done
  sleep 5
  for i in $(seq 1 "$CLIENT_COUNT"); do
    id=$((CLIENT_BASE_ID + i - 1))
    name="${PREFIX}-client${i}"
    # Renew once with the hostname option, so the lease carries a name to import.
    pct exec "$id" -- udhcpc -i eth0 -q -n -x "hostname:$name" >/dev/null 2>&1 || true
    printf '%s  %s\n' "$name" "$(pct exec "$id" -- ip -4 -o addr show eth0 2>/dev/null | awk '{print $4}')"
  done
}

wait_gui() {
  printf 'Waiting for https://%s ' "$LAN_IP"
  for _ in $(seq 1 60); do
    if curl -ksf -o /dev/null "https://$LAN_IP/"; then echo " up."; return 0; fi
    printf '.'; sleep 5
  done
  echo " no answer. Check the console: qm terminal $VMID"; return 1
}

cmd_status() {
  need_pve
  qm list | awk -v n="$PREFIX-" 'NR==1 || index($2, n)==1'
  pct list | awk -v n="$PREFIX-" 'NR==1 || index($NF, n)==1'
  if curl -ksf -o /dev/null --max-time 5 "https://$LAN_IP/"; then
    echo "GUI: https://$LAN_IP/ answers"
  else
    echo "GUI: https://$LAN_IP/ does not answer (run: $0 lan)"
  fi
}

cmd_tunnel() {
  local addr
  addr="$(hostname -I | awk '{print $1}')"
  cat <<EOF
On your machine, keep this open:

  ssh -N -L 8443:${LAN_IP}:443 root@${addr}

Then: python3 scripts/opnsense-test-setup.py key      (creates the API key)
      python3 scripts/opnsense-test-setup.py record   (writes the test fixtures)
GUI: https://localhost:8443  (root / opnsense)
EOF
}

client_ids() {
  local i
  for i in $(seq 1 "$CLIENT_COUNT"); do echo $((CLIENT_BASE_ID + i - 1)); done
}

cmd_down() {
  need_pve
  local id
  for id in $(client_ids); do pct shutdown "$id" 2>/dev/null || true; done
  qm shutdown "$VMID" 2>/dev/null || true
}

cmd_purge_clients() {
  need_pve
  local id i=1
  for id in $(client_ids); do
    if pct status "$id" >/dev/null 2>&1; then
      guard_id "$id" "${PREFIX}-client${i}"
      pct stop "$id" 2>/dev/null || true
      pct destroy "$id" --purge
      echo "CT $id removed."
    fi
    i=$((i + 1))
  done
}

cmd_purge() {
  cmd_purge_clients
  if qm status "$VMID" >/dev/null 2>&1; then
    guard_id "$VMID" "$VM_NAME"
    qm stop "$VMID" 2>/dev/null || true
    qm destroy "$VMID" --purge
  fi
  echo "Guests removed. Image cache kept in $CACHE; bridge kept ($0 purge-bridge)."
}

cmd_purge_bridge() {
  need_pve
  bridge_exists || { echo "No bridge $BRIDGE."; return; }
  if grep -rqs "bridge=$BRIDGE\b" /etc/pve/qemu-server/ /etc/pve/lxc/; then
    die "some guest still uses $BRIDGE; purge it first"
  fi
  pvesh delete "/nodes/$NODE/network/$BRIDGE"
  pvesh set "/nodes/$NODE/network"
  echo "Bridge $BRIDGE removed."
}

case "${1:-}" in
  up)           cmd_up ;;
  lan)          cmd_lan ;;
  clients)      cmd_clients ;;
  status)       cmd_status ;;
  tunnel)       cmd_tunnel ;;
  down)         cmd_down ;;
  purge)        cmd_purge ;;
  purge-clients) cmd_purge_clients ;;
  purge-bridge) cmd_purge_bridge ;;
  *) echo "Usage: $0 up|lan|clients|status|tunnel|down|purge|purge-clients|purge-bridge"; exit 1 ;;
esac
