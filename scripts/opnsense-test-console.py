#!/usr/bin/env python3
"""Set an OPNsense VM's LAN address over its Proxmox serial console.

Companion of ``scripts/opnsense-test-vm.sh lan``; runs on the Proxmox host. A
fresh OPNsense boots with LAN 192.168.1.1/24, often the home subnet itself, so
nothing on the host can reach its web GUI yet. This logs in on the serial
console (``qm create --serial0 socket`` exposes it as a unix socket) and walks
the console menu's option 2, "Set interface IP address", for the LAN:

    static LAN_IP/PREFIX, no gateway, no IPv6, DHCP server on, HTTPS kept.

The menu's questions move between releases, so each is recognised by its
wording, not its position. A yes/no question it does not know gets the
console's own default (Enter); any other unknown question stops the run with
the console's last lines, to be answered by hand with ``qm terminal <vmid>``.

Stdlib only. Written against the OPNsense 26.7 console menu.
"""
from __future__ import annotations

import argparse
import ipaddress
import re
import socket
import sys
import time

def _answers(lan: ipaddress.IPv4Interface) -> list[tuple[re.Pattern[str], str]]:
    """Wording -> answer. First match wins; checked against the prompt line."""
    net = lan.network
    hosts = list(net.hosts())
    start, end = str(hosts[99]), str(hosts[199])  # .100 - .200 on a /24
    rules = [
        (r"upstream gateway", ""),
        (r"IPv4 address .* via DHCP\?", "n"),
        (r"new .*IPv4 address", str(lan.ip)),
        (r"IPv4 subnet bit count", str(net.prefixlen)),
        # "via WAN tracking?" before 26.x, "via WAN identity association?" since.
        (r"IPv6 .* via (WAN )?(tracking|identity association)", "n"),
        (r"IPv6 .* via DHCP6\?", "n"),
        (r"new .*IPv6 address", ""),
        (r"enable the DHCP server", "y"),
        (r"start address", start),
        (r"end address", end),
        (r"HTTPS to HTTP", "n"),
        (r"self-signed .*certificate", "n"),
        (r"(GUI|web GUI) access defaults", "n"),
    ]
    return [(re.compile(p, re.I), a) for p, a in rules]


class Console:
    def __init__(self, path: str) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self.sock.settimeout(0.5)
        self.buf = ""
        self.echo = True

    def interrupt(self) -> None:
        """Ctrl+C. Only ever sent to a dialog waiting for an answer: during boot it
        would abort the startup scripts."""
        self.sock.sendall(b"\x03")

    def send(self, text: str) -> None:
        self.sock.sendall((text + "\r").encode())

    def read_quiet(self, quiet: float = 1.5, limit: float = 30.0) -> str:
        """Read until the console has been silent for ``quiet`` seconds."""
        out, last, start = "", time.monotonic(), time.monotonic()
        while time.monotonic() - start < limit:
            try:
                chunk = self.sock.recv(4096).decode(errors="replace")
            except TimeoutError:
                chunk = ""
            if chunk:
                if self.echo:
                    sys.stdout.write(chunk.replace("\r", ""))
                    sys.stdout.flush()
                out += chunk
                last = time.monotonic()
            elif time.monotonic() - last >= quiet and out:
                break
        self.buf = (self.buf + out)[-8000:]
        return out

    def wait_for(self, pattern: str, timeout: float) -> str:
        rx = re.compile(pattern, re.I)
        deadline = time.monotonic() + timeout
        seen = ""
        while time.monotonic() < deadline:
            seen += self.read_quiet(quiet=1.0, limit=10.0)
            if rx.search(seen):
                return seen
            if not seen.strip():
                self.send("")  # wake a console that already printed its prompt
        raise TimeoutError(f"no /{pattern}/ within {timeout:.0f}s")

    def tail(self, lines: int = 15) -> str:
        return "\n".join(self.buf.splitlines()[-lines:])


def last_line(text: str) -> str:
    """The question being asked. 26.7 asks on one line and reads on a bare ``>`` below it."""
    lines = [ln.strip() for ln in text.replace("\r", "").split("\n") if ln.strip()]
    while lines and lines[-1] == ">":
        lines.pop()
    return lines[-1] if lines else ""


def question(text: str) -> str:
    """The question in a console read: its last two lines, as some span two
    ("For a WAN, enter ... gateway address." / "For a LAN, press <ENTER> ...")."""
    lines = [ln.strip() for ln in text.replace("\r", "").split("\n") if ln.strip()]
    while lines and lines[-1] == ">":
        lines.pop()
    return " ".join(lines[-2:])


def lan_number(menu: str) -> str:
    """The interface number the console lists for LAN, e.g. ``1 - LAN (vtnet0 - static)``."""
    m = re.search(r"^\s*(\d+)\s*-\s*LAN\b", menu.replace("\r", ""), re.M)
    if not m:
        raise RuntimeError("LAN is not in the console's interface list")
    return m.group(1)


# A dialog waiting for its answer: a bare ``>`` input line (26.x), a yes/no
# question, or the interface picker. Seen at connect time, it is a leftover of
# an interrupted run, and Ctrl+C takes it back to the menu.
_DIALOG = re.compile(r"\[[yYnN]/[yYnN]\]|<ENTER>|number of the interface", re.I)
# Boot-time offers (importer, manual assignment) that any key would accept.
_ANY_KEY = re.compile(r"press any key", re.I)


def _pending_dialog(seen: str) -> bool:
    lines = [ln.strip() for ln in seen.replace("\r", "").split("\n") if ln.strip()]
    return bool(lines) and (lines[-1] == ">" or bool(_DIALOG.search(lines[-1])))


def login(con: Console, user: str, password: str, boot_timeout: float) -> None:
    print("Waiting for the console (first boot takes a few minutes); its output follows.")
    deadline = time.monotonic() + boot_timeout
    seen, silent_since = "", time.monotonic()
    while time.monotonic() < deadline:
        out = con.read_quiet(quiet=2.0, limit=10.0)
        if out:
            seen, silent_since = (seen + out)[-4000:], time.monotonic()
        tail = last_line(seen)
        if re.search(r"login:$", tail):
            break
        if tail.endswith("Enter an option:"):
            return
        if out and _pending_dialog(seen):
            print("\n[left-over dialog: Ctrl+C back to the menu]")
            con.interrupt()
            seen = ""
            continue
        # A console that already printed its prompt before we connected stays
        # silent: Enter makes it print it again. Never while a boot offer waits.
        if time.monotonic() - silent_since >= 20 and not _ANY_KEY.search(tail):
            con.send("")
            silent_since = time.monotonic()
    else:
        raise TimeoutError(f"no login prompt or menu within {boot_timeout:.0f}s")
    con.send(user)
    con.wait_for(r"Password:", 30)
    con.send(password)
    con.wait_for(r"Enter an option:", 60)


def set_lan(con: Console, lan: ipaddress.IPv4Interface) -> None:
    rules = _answers(lan)
    con.send("2")
    menu = con.wait_for(r"number of the interface", 30)
    con.send(lan_number(menu))
    answered = 0
    for _ in range(40):
        out = con.read_quiet(quiet=2.0, limit=120.0)
        prompt = question(out)
        # The main menu only comes back once the dialog is over.
        if answered and re.search(r"Enter an option:", out):
            return
        # The closing words, once the change is written; a pause, then
        # "Press <ENTER> to continue" and the menu. Enter, and done.
        if answered and re.search(r"access the web GUI|following URL", out, re.I):
            con.read_quiet(quiet=3.0, limit=60.0)
            con.send("")
            con.read_quiet(quiet=2.0, limit=15.0)
            return
        if re.search(r"Press <ENTER> to continue", out, re.I):
            con.send("")
            continue
        for rx, answer in rules:
            if rx.search(prompt):
                print(f"\n[{prompt} -> {answer or '<Enter>'}]")
                con.send(answer)
                answered += 1
                break
        else:
            if re.search(r"\[[yY]/[nN]\]\s*:?\s*$", prompt):
                print(f"\n[{prompt} -> <Enter> (default)]")
                con.send("")
                answered += 1
            else:
                raise RuntimeError(f"unrecognised prompt: {prompt!r}")
    raise RuntimeError("the LAN dialog did not finish")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--socket", required=True, help="/var/run/qemu-server/<vmid>.serial0")
    ap.add_argument("--lan-ip", default="10.99.0.1")
    ap.add_argument("--prefix", type=int, default=24)
    ap.add_argument("--user", default="root")
    ap.add_argument("--password", default="opnsense")
    ap.add_argument("--boot-timeout", type=float, default=600.0)
    args = ap.parse_args()

    lan = ipaddress.IPv4Interface(f"{args.lan_ip}/{args.prefix}")
    con = Console(args.socket)
    try:
        login(con, args.user, args.password, args.boot_timeout)
        set_lan(con, lan)
        con.send("0")  # log out of the menu
    except (RuntimeError, TimeoutError) as exc:
        print(f"error: {exc}\n--- console ---\n{con.tail()}\n---", file=sys.stderr)
        print("Finish by hand: qm terminal <vmid>, option 2, LAN, "
              f"{lan.ip}/{lan.network.prefixlen}, DHCP server on.", file=sys.stderr)
        return 1
    print(f"LAN set to {lan}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
