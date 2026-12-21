// Dev only: a fake Deluge behind a fake Web MIDI, so the USB flow can be tried and reviewed without hardware.
// Serve this folder locally, put a test package next to index.html, and open
//   http://localhost:8000/?fake-deluge=test_package.zip
// (make one with: node tools/make_test_package.js test_package.zip). The page then finds a "Deluge" on
// "Connect to Deluge (USB)" whose card holds the zip's files, at roughly the real Deluge's speed (~130 KB/s).
// Not published: .assetsignore keeps tools/ and test/ off the site, so the flag does nothing there.

import { FakeDeluge } from "../test/fake_deluge.js";
import { readZip } from "../lib/zip.ts";

const BYTES_PER_SECOND = 130_000;

export async function installFakeMidi(zipUrl) {
	const res = await fetch(zipUrl);
	if (!res.ok) throw new Error(`fake-deluge: couldn't fetch ${zipUrl} (${res.status})`);
	const files = {};
	for (const e of readZip(new Uint8Array(await res.arrayBuffer()))) files[e.name] = await e.read();
	const deluge = new FakeDeluge(files);
	window.fakeDeluge = deluge; // for poking at the card from the console

	const listeners = new Set();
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
		addEventListener: (type, cb) => type === "midimessage" && listeners.add(cb),
		removeEventListener: (type, cb) => listeners.delete(cb),
	};
	const output = { id: "fake-out", name, open: async () => {}, send: (bytes) => deluge.receive(Uint8Array.from(bytes)) };
	navigator.requestMIDIAccess = async () => ({ inputs: new Map([[input.id, input]]), outputs: new Map([[output.id, output]]) });
	console.info(`fake-deluge: a fake Deluge with ${Object.keys(files).length} files from ${zipUrl}`);
}
