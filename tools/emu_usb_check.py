"""The song optimizer's USB mode against real firmware in delugemu: read a song over USB-MIDI SysEx, optimize it, write
it back, then read the card image and check it.

    python3 contrib/song_optimizer/tools/emu_usb_check.py --firmware build/Release/deluge.elf --work DIR [--link din|usb]

--link usb (run.sh --usb-midi on a UNIX socket) is the page's own path, but with the pinned delugemu
(nightly-20261102-23d1e74) nothing the host sends over USB-MIDI reaches the firmware: its output arrives, no request
is ever answered (test_port_emu.py says the same). --link din (the default) bridges the DIN port to UDP instead, as
test_port_emu.py does: the firmware hands DIN SysEx to the same file handler (io/midi/midi_engine.cpp:677-682), and
the client uses the smaller blocks DIN's buffers need (sysexfs.js DIN_OPTIONS).

1. The card: a clone of the factory card image with the test package (tools/make_test_package.js) on it, another
   song that uses KICK.WAV, and a song already called "KITSONG OPT" (so the new one must be OPT2), written with
   scripts/generative/fat_image.py.
2. delugemu boots it with its MIDI bridged to the host (see --link), holding a real-time
   slot from scripts/generative/emu_slots.py. tools/device_run.mjs talks to it: the page's whole USB flow.
3. After the emulator stops, the card image is read back: the card gained exactly the files the run says it wrote,
   nothing else changed, no temp files are left, and every reference in the new song names a file on the card.

Exit 0 = every check passed. Stdlib only, plus a delugemu checkout and the nightly QEMU (as test_port_emu.py).
"""

import argparse
import hashlib
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(REPO, "scripts", "generative"))
import emu_slots
import fat_image
from test_port_emu import DELUGEMU, QEMU, SD_MASTER

failures = []


def check(ok, what):
    print(("  ok   " if ok else "  FAIL ") + what, flush=True)
    if not ok:
        failures.append(what)


def walk(card, path=""):
    """{path: (size, sha1)} of every file on the card."""
    out = {}
    for name in card.listdir(path):
        p = f"{path}/{name}" if path else name
        if card._lookup(p).is_dir:
            out.update(walk(card, p))
        else:
            data = card.read_file(p)
            out[p] = (len(data), hashlib.sha1(data).hexdigest())
    return out


def free_udp_port():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def build_card(card_path, work):
    zip_path = os.path.join(work, "pkg.zip")
    subprocess.run(
        ["node", os.path.join(HERE, "make_test_package.js"), zip_path, "--small"],
        check=True,
    )
    if os.path.exists(card_path):
        os.remove(card_path)
    subprocess.run(["cp", "-c", SD_MASTER, card_path], check=True)
    with zipfile.ZipFile(zip_path) as z, fat_image.FatImage(card_path) as card:
        for name in z.namelist():
            if name.startswith(("SONGS/", "SAMPLES/")):
                card.write_file(name, z.read(name))
        song = z.read("SONGS/KITSONG.XML")
        card.write_file("SONGS/KITSONG OPT.XML", song)
        card.write_file(
            "SONGS/OPTOTHER.XML",
            b'<song><instruments><sound name="K"><osc1 type="sample" fileName="SAMPLES/MONOTEST/KICK.WAV" />'
            b"</sound></instruments></song>",
        )
        return walk(card)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--firmware", required=True, help="a build's deluge.elf (or .bin)")
    ap.add_argument(
        "--work", default=os.path.join(tempfile.gettempdir(), "song_optimizer_emu")
    )
    ap.add_argument("--link", choices=("din", "usb"), default="din")
    args = ap.parse_args()
    work = os.path.abspath(args.work)
    os.makedirs(work, exist_ok=True)
    card_path = os.path.join(work, "card.img")
    before = build_card(card_path, work)
    print(f"card: {len(before)} files", flush=True)

    sock = os.path.join(tempfile.gettempdir(), f"sopt-usb-{os.getpid()}.sock")
    summary_path = os.path.join(work, "summary.json")
    with emu_slots.take() as slot:
        cmd = [
            os.path.join(DELUGEMU, "scripts", "run.sh"),
            os.path.abspath(args.firmware),
            "--sd",
            card_path,
            "--display",
            "none",
            "--audio",
            "none",
        ]
        if args.link == "usb":
            cmd += ["--usb-midi", f"unix:{sock},server=on,wait=off"]
            link_args = ["--socket", sock]
        else:
            listen, send = free_udp_port(), free_udp_port()
            cmd += ["--midi", f"udp:127.0.0.1:{listen}@127.0.0.1:{send}"]
            link_args = ["--udp", f"{listen}:{send}"]
        log = open(os.path.join(work, "emu.log"), "w")  # noqa: SIM115
        proc = subprocess.Popen(
            cmd,
            cwd=DELUGEMU,
            stdout=log,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
            pass_fds=[slot.fd] if slot is not None else [],
            env=dict(os.environ, DELUGEMU_QEMU_BIN=QEMU),
        )
        try:
            deadline = time.monotonic() + 60
            while args.link == "usb" and not os.path.exists(sock):
                if proc.poll() is not None or time.monotonic() > deadline:
                    raise SystemExit(
                        f"the emulator never opened {sock} (see {work}/emu.log)"
                    )
                time.sleep(0.2)
            t = time.monotonic()
            run = subprocess.run(
                [
                    "node",
                    os.path.join(HERE, "device_run.mjs"),
                    *link_args,
                    "--song",
                    "SONGS/KITSONG.XML",
                    "--measure-read",
                    "--json",
                    summary_path,
                    "--boot-timeout",
                    "120",
                ],
                timeout=1800,
                check=False,
            )
            print(
                f"device_run: exit {run.returncode} after {time.monotonic() - t:.1f} s",
                flush=True,
            )
            check(run.returncode == 0, "the USB flow ran to the end")
        finally:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
            log.close()
            if os.path.exists(sock):
                os.remove(sock)

    if not os.path.exists(summary_path):
        raise SystemExit(f"no summary from device_run (see {work}/emu.log)")
    with open(summary_path) as fh:
        summary = json.load(fh)
    with fat_image.FatImage(card_path) as card:
        after = walk(card)
        new_song = (
            card.read_file(summary["optimize"]["songName"])
            if card.exists(summary["optimize"]["songName"])
            else b""
        )
    written = summary["write"]["files"]
    # the firmware writes its own settings on boot (SETTINGS/MIDIFollow.XML): not the run's
    added = sorted(
        p for p in set(after) - set(before) if not p.upper().startswith("SETTINGS/")
    )
    check(
        added == sorted(written), f"the card gained exactly the written files: {added}"
    )
    check(not [p for p in before if p not in after], "no file went away")
    changed = [p for p in before if p in after and after[p] != before[p]]
    check(not changed, f"no file changed {changed}")
    check(
        not [p for p in after if re.search(r"\.TMP\d*$", p, re.IGNORECASE)],
        "no temp files left",
    )
    check(
        summary["optimize"]["songName"] == "SONGS/KITSONG OPT2.XML",
        "the new song took a free name (OPT2)",
    )
    sizes = {p["path"]: p["size"] for p in summary["plan"]}
    check(
        all(after[p][0] == sizes[p] for p in written),
        "each written file has the planned size",
    )
    refs = re.findall(rb'(?:fileName|filePath)="([^"]+)"', new_song) + re.findall(
        rb"<(?:fileName|filePath)>([^<]+)<", new_song
    )
    lower = {p.lower() for p in after}
    missing = [
        r.decode("latin1")
        for r in refs
        if r and r.decode("latin1").lower() not in lower
    ]
    check(
        refs and not missing,
        f"every reference in the new song is on the card ({len(refs)} refs, missing {missing})",
    )
    check(
        any(re.search(r"_OPT_[0-9A-F]{8}\.WAV$", p) for p in written),
        "converted samples were written",
    )
    check(
        any("KICK.WAV" in k for k, _ in summary.get("others", {}).get("shared", [])),
        "OPTOTHER.XML found as a user of KICK.WAV",
    )
    print(
        json.dumps(
            {
                k: summary[k]
                for k in (
                    "connectedAfterS",
                    "list",
                    "analyze",
                    "others",
                    "optimize",
                    "write",
                    "readSpeed",
                )
                if k in summary
            },
            indent=1,
        )
    )
    print("PASS" if not failures else f"FAIL: {len(failures)} check(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
