// Dev only: a fake Deluge behind a fake Web MIDI, so the USB flow can be tried and reviewed without hardware.
// The dev build (npm run build:dev) compiles this into dist-dev/ with the page; serve that folder, put a test package in
// it, and open
//   http://localhost:8000/?fake-deluge=test_package.zip
// (make one with: node tools/make_test_package.ts dist-dev/test_package.zip --small). The page then finds a "Deluge" on
// "Connect to Deluge (USB)" whose card holds the zip's files, at roughly the real Deluge's speed (~130 KB/s).
// Not published: the site build (npm run build, dist/) has no tools/ or test/, so the flag does nothing there.

import { FakeDeluge } from "../test/fake_deluge.ts";
import { readZip } from "../lib/zip.ts";

const BYTES_PER_SECOND = 130_000;

declare global {
	interface Window {
		/** The fake card, for poking at from the console (fakeDeluge.snapshot()). */
		fakeDeluge?: FakeDeluge;
	}
}

type Listener = (ev: { data: Uint8Array | ArrayLike<number> }) => void;

export async function installFakeMidi(zipUrl: string): Promise<void> {
	const res = await fetch(zipUrl);
	if (!res.ok) throw new Error(`fake-deluge: couldn't fetch ${zipUrl} (${res.status})`);
	const files: Record<string, Uint8Array> = {};
	for (const e of readZip(new Uint8Array(await res.arrayBuffer()))) files[e.name] = await e.read();
	const deluge = new FakeDeluge(files);
	window.fakeDeluge = deluge; // for poking at the card from the console

	const listeners = new Set<Listener>();
	let busyUntil = 0;
	deluge.transport().onMessage((msg) => {
		// pace replies like the real link
		const now = performance.now();
		busyUntil = Math.max(busyUntil, now) + (msg.length / BYTES_PER_SECOND) * 1000;
		setTimeout(() => listeners.forEach((cb) => cb({ data: msg })), busyUntil - now);
	});
	const name = "Deluge Port 3";
	const input = {
		id: "fake-in",
		name,
		open: async () => {},
		addEventListener: (type: string, cb: Listener) => type === "midimessage" && listeners.add(cb),
		removeEventListener: (_type: string, cb: Listener) => listeners.delete(cb),
	};
	const output = { id: "fake-out", name, open: async () => {}, send: (bytes: ArrayLike<number>) => deluge.receive(Uint8Array.from(bytes)) };
	// A stand-in for the parts of Web MIDI the page uses (the ports' id, name, open, send and midimessage listeners), not a
	// whole MIDIAccess: the one place the fake is passed off as the real thing.
	const access = { inputs: new Map([[input.id, input]]), outputs: new Map([[output.id, output]]) };
	navigator.requestMIDIAccess = async () => access as unknown as MIDIAccess;
	console.info(`fake-deluge: a fake Deluge with ${Object.keys(files).length} files from ${zipUrl}`);
}
