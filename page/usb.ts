// Step 1 over USB: connecting to the Deluge with Web MIDI SysEx (connectDeluge), the ports tried and the port picker,
// the MIDI clock watch, and what to say when the browser has no MIDI. A connected Deluge opens through loadPackage().

import { packageFromDevice } from "../lib/package.ts";
import { SysexFs } from "../lib/sysexfs.ts";
import type { Transport } from "../lib/sysexfs.ts";
import { $, h, status } from "./dom.ts";
import { state } from "./state.ts";
import { loadPackage } from "./open.ts";

function midiUnavailable(reason: "denied" | "none"): void {
	const ua = navigator.userAgent;
	const safari = /Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
	const firefox = /Firefox\//.test(ua);
	let msg: string;
	if (reason === "denied")
		msg = "The browser didn't allow MIDI with SysEx. Allow it for this page (the site settings, next to the address bar) and try again.";
	else if (safari) msg = "Safari has no Web MIDI, so it can't talk to the Deluge. Use Chrome, Edge or Opera, or use the zip or folder input.";
	else if (firefox)
		msg = "Firefox needs a site-permission add-on for MIDI with SysEx: it offers to install one when you connect. If it didn't, use Chrome or Edge, or the zip or folder input.";
	else msg = "This browser has no Web MIDI with SysEx. Use Chrome, Edge or Opera on a computer, or the zip or folder input.";
	if (!window.isSecureContext) msg += " (Web MIDI also needs https:// or http://localhost.)";
	status(msg, true);
}

/** A transport for SysexFs over one Web MIDI input/output pair. */
function midiTransport(input: MIDIInput, output: MIDIOutput): Transport {
	return {
		send: (bytes) => output.send(bytes),
		onMessage: (cb) => {
			const handler = (ev: MIDIMessageEvent) => ev.data?.[0] === 0xf0 && cb(ev.data);
			input.addEventListener("midimessage", handler);
			return () => input.removeEventListener("midimessage", handler);
		},
	};
}

/** Port pairs named like the Deluge (an input and an output of the same name), the SysEx port (Port 3) first. */
function delugePairs(access: MIDIAccess): { input: MIDIInput; output: MIDIOutput; name: string }[] {
	const ins = [...access.inputs.values()];
	const outs = [...access.outputs.values()];
	return ins
		.flatMap((i) => {
			const output = outs.find((o) => o.name === i.name);
			return i.name !== null && /deluge/i.test(i.name) && output ? [{ input: i, output, name: i.name }] : [];
		})
		.sort((a, b) => (a.name < b.name ? 1 : -1));
}

async function tryPair(input: MIDIInput, output: MIDIOutput, timeoutMs: number): Promise<SysexFs | null> {
	await Promise.all([input.open(), output.open()]);
	const fs = new SysexFs(midiTransport(input, output), { timeoutMs, retries: 0 });
	try {
		await fs.connect();
		fs.timeoutMs = 3000;
		fs.retries = 3;
		return fs;
	} catch {
		fs.close();
		return null;
	}
}

function watchClock(access: MIDIAccess): void {
	// The Deluge sends MIDI clock while it plays, if clock out is on: a hint, not proof, that it's playing.
	for (const i of access.inputs.values())
		if (/deluge/i.test(String(i.name)))
			i.addEventListener("midimessage", (ev) => {
				if (ev.data?.[0] === 0xf8 && state.device) state.device.lastClock = performance.now();
			});
}

async function connectDeluge(): Promise<void> {
	if (typeof navigator.requestMIDIAccess !== "function") return midiUnavailable("none");
	status("Asking the browser for MIDI access (with SysEx)…");
	let access: MIDIAccess;
	try {
		access = await navigator.requestMIDIAccess({ sysex: true });
	} catch (e) {
		console.error(e);
		const name = typeof e === "object" && e !== null && "name" in e ? e.name : undefined;
		return midiUnavailable(name === "SecurityError" || name === "NotAllowedError" ? "denied" : "none");
	}
	state.device?.fs.close();
	state.device = null;
	status("Looking for the Deluge…");
	for (const p of delugePairs(access)) {
		const fs = await tryPair(p.input, p.output, 1500);
		if (fs) return connected(access, fs, p.name);
	}
	showPortPicker(access);
}

function showPortPicker(access: MIDIAccess): void {
	const ins = [...access.inputs.values()];
	const outs = [...access.outputs.values()];
	if (!ins.length || !outs.length) {
		status("No MIDI ports found. Connect the Deluge with a USB cable, switch it on, then try again.", true);
		return;
	}
	$("port-in").replaceChildren(...ins.map((p) => h("option", { value: p.id }, p.name)));
	$("port-out").replaceChildren(...outs.map((p) => h("option", { value: p.id }, p.name)));
	$("port-pick").hidden = false;
	status("No Deluge answered on a port named like it. Pick its ports by hand (on Windows they may have another name).", true);
	$("port-go").onclick = async () => {
		status("Trying those ports…");
		// the picked ports, unless one went away since they were listed
		const input = access.inputs.get($("port-in").value);
		const output = access.outputs.get($("port-out").value);
		const fs = input && output ? await tryPair(input, output, 2000) : null;
		if (input && fs) {
			$("port-pick").hidden = true;
			connected(access, fs, input.name ?? "?");
		} else status("No answer on those ports. Is it the Deluge, and is its firmware recent enough (community 1.2 or later)?", true);
	};
}

function connected(access: MIDIAccess, fs: SysexFs, portName: string): void {
	state.device = { fs, portName, lastClock: 0 };
	watchClock(access);
	loadPackage(
		async () => {
			status("Connected. Reading the song list from the card…");
			return packageFromDevice(fs);
		},
		{ kind: "Connected to", name: `the Deluge (${portName})` },
	);
}

$("pick-device").addEventListener("click", () => connectDeluge());
