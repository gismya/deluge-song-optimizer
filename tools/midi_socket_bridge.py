"""Runs a command with the real Deluge's SysEx port on a UNIX socket, holding the shared hardware lock.

    ./dbt exec "python3 contrib/song_optimizer/tools/midi_socket_bridge.py [--wait S] -- node contrib/song_optimizer/tools/device_run.mjs --socket {sock} ..."

`{sock}` in the command becomes the socket's path. The socket carries raw MIDI bytes both ways (whole SysEx messages),
like delugemu's USB-MIDI chardev, so tools/device_run.mjs talks to either. The port and the lock are the ones
scripts/generative/deluge_files.py uses (deluge_probe.RtMidiLink: "Deluge Port 3"; hardware_session.Hardware), and it
refuses while the hung marker exists. Needs python-rtmidi: the dbt toolchain's python has it.
"""

import argparse
import os
import socket
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", "scripts", "generative"))
import deluge_files
import deluge_probe
import hardware_session


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--wait", type=int, default=600, help="seconds to wait for the hardware lock"
    )
    ap.add_argument("command", nargs=argparse.REMAINDER)
    a = ap.parse_args()
    cmd = [c for c in a.command if c != "--"]
    hw = hardware_session.Hardware()
    if deluge_files.refuse_if_hung(hw, print):
        return hardware_session.EXIT_REFUSED
    if not hw.acquire(
        "song optimizer USB check (midi_socket_bridge.py)", a.wait, print
    ):
        return hardware_session.EXIT_FAILED
    link = None
    path = os.path.join(tempfile.gettempdir(), f"sopt-hw-{os.getpid()}.sock")
    try:
        link = deluge_probe.RtMidiLink()
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        server.listen(1)
        child = subprocess.Popen([c.replace("{sock}", path) for c in cmd])
        server.settimeout(30)
        conn, _ = server.accept()
        stop = threading.Event()

        def to_host():
            while not stop.is_set():
                m = link.receive(0.05)
                if m:
                    try:
                        conn.sendall(bytes(m))
                    except OSError:
                        return

        threading.Thread(target=to_host, daemon=True).start()
        framer, buf = [], False
        while True:
            data = conn.recv(65536)
            if not data:
                break
            for b in data:  # whole SysEx messages to rtmidi
                if b == 0xF0:
                    framer, buf = [b], True
                elif buf:
                    framer.append(b)
                    if b == 0xF7:
                        link.send(framer)
                        buf = False
        stop.set()
        conn.close()
        return child.wait()
    finally:
        if link is not None:
            link.close()
        if os.path.exists(path):
            os.remove(path)
        hw.release()


if __name__ == "__main__":
    sys.exit(main())
