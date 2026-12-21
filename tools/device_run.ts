// Runs the page's USB flow from Node against a real firmware: packageFromDevice -> analyze -> other songs -> optimize
// (default fixes) -> write back. The transport is a raw MIDI byte stream on a UNIX socket: delugemu's USB-MIDI chardev
// (tools/emu_usb_check.py) or tools/midi_socket_bridge.py in front of a real Deluge.
//
//   node tools/device_run.ts (--socket PATH | --udp LISTEN:SEND) [--song SONGS/X.XML] [--seed] [--cleanup] [--json OUT]
//
// --udp is delugemu's DIN port bridged to UDP (the same SysEx file handler, smaller blocks).
//
// --seed uploads the test package first (tools/make_test_package.ts, moved to SONGS/OPTIMIZER_TEST.XML and
// SAMPLES/OPTIMIZER_TEST/) and refuses if any of those names exist. --cleanup deletes every file the run wrote
// (seeded and optimized), then the test folder, and lists the folders. Prints a JSON summary.

import net from "node:net";
import dgram from "node:dgram";
import { writeFileSync, appendFileSync } from "node:fs";
import { SysexFs, DIN_OPTIONS } from "../lib/sysexfs.ts";
import { SysexFramer } from "../lib/sysex.ts";
import { packageFromDevice } from "../lib/package.ts";
import { analyze, otherSongUsers } from "../lib/analyze.ts";
import { checkSession } from "../lib/session.ts";
import { writePlan, writeToDevice } from "../lib/writeback.ts";
import { buildTestPackage } from "./make_test_package.ts";
import type { SysexFsOptions } from "../lib/sysexfs.ts";
import type { SessionInfo, Transport } from "../lib/sysex.ts";

/** A transport this script opened, so it can close it. */
type LinkTransport = Transport & { close(): void };

/** What the run prints as JSON. */
interface Summary {
	connectedAfterS: number;
	session: SessionInfo | null | undefined;
	seed?: { files: number; bytes: number; seconds: number; bytesPerS: number };
	list?: { songs: number; seconds: number };
	analyze?: { files: number; bytesRead: number; seconds: number; sampleBytes: number };
	others?: { songs: number; bytes: number; seconds: number; shared: [string, string[]][] };
	findings?: string[];
	optimize?: { bytesRead: number; seconds: number; songName: string };
	write?: { files: string[]; bytes: number; seconds: number; bytesPerS: number };
	plan?: { path: string; size: number }[];
	readSpeed?: { path: string; bytes: number; seconds: number; bytesPerS: number };
	cleanup?: { deleted: string[]; songsNow: string[]; samplesNow: string[] };
	stats?: SysexFs["stats"];
}

const args = process.argv.slice(2);
function opt(name: string): string | null;
function opt<D>(name: string, dflt: D): string | D;
function opt(name: string, dflt: unknown = null): unknown {
	return args.includes(name) ? args[args.indexOf(name) + 1] : dflt;
}
const flag = (name: string) => args.includes(name);
const log = (...a: unknown[]) => console.error("[device_run]", ...a);

const TEST_SONG = "SONGS/OPTIMIZER_TEST.XML";
const TEST_DIR = "SAMPLES/OPTIMIZER_TEST";

function socketTransport(path: string): Promise<LinkTransport> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(path);
		const framer = new SysexFramer();
		const listeners = new Set<(msg: Uint8Array) => void>();
		sock.on("data", (buf) => framer.push(buf).forEach((m) => listeners.forEach((cb) => cb(m))));
		sock.once("error", reject);
		sock.once("connect", () =>
			resolve({
				send: (bytes: Uint8Array) => sock.write(Buffer.from(bytes)),
				onMessage: (cb: (msg: Uint8Array) => void) => (listeners.add(cb), () => listeners.delete(cb)),
				close: () => sock.destroy(),
			}),
		);
	});
}

// delugemu's DIN port on UDP (run.sh --midi udp:127.0.0.1:LISTEN@127.0.0.1:SEND): we take LISTEN, send to SEND.
function udpTransport(spec: string): Promise<LinkTransport> {
	const [listen, send] = spec.split(":").map(Number);
	return new Promise((resolve, reject) => {
		const sock = dgram.createSocket("udp4");
		const framer = new SysexFramer();
		const listeners = new Set<(msg: Uint8Array) => void>();
		sock.on("message", (buf) => framer.push(buf).forEach((m) => listeners.forEach((cb) => cb(m))));
		sock.once("error", reject);
		sock.bind(listen, "127.0.0.1", () =>
			resolve({
				send: (bytes: Uint8Array) => sock.send(Buffer.from(bytes), send, "127.0.0.1"),
				onMessage: (cb: (msg: Uint8Array) => void) => (listeners.add(cb), () => listeners.delete(cb)),
				close: () => sock.close(),
			}),
		);
	});
}

// --trace FILE: every message both ways, its JSON part only, with the time since start
function traced(t: LinkTransport, file: string): LinkTransport {
	const t0 = Date.now();
	const text = (m: Uint8Array | ArrayLike<number>) => {
		let s = "";
		for (let i = 5; i < m.length && m[i] !== 0 && m[i] !== 0xf7 && s.length < 160; i++) s += i < 7 ? `${m[i]} ` : String.fromCharCode(m[i]!);
		return `${s.replace(/\s+/g, " ")} [${m.length} B]`;
	};
	const line = (dir: string, m: Uint8Array | ArrayLike<number>) => appendFileSync(file, `${((Date.now() - t0) / 1000).toFixed(3)} ${dir} ${text(m)}\n`);
	return {
		...t,
		send: (m: Uint8Array) => (line(">", m), t.send(m)),
		onMessage: (cb: (msg: Uint8Array | ArrayLike<number>) => void) => t.onMessage((m) => (line("<", m), cb(m))),
	};
}

const linkOptions = (): SysexFsOptions => (opt("--udp") ? DIN_OPTIONS : {});

async function waitForDeluge(transport: Transport, timeoutS: number): Promise<SysexFs> {
	const until = Date.now() + timeoutS * 1000;
	// a booting firmware: ping without a session until it answers, then connect for real
	for (;;) {
		const probe = new SysexFs(transport, { timeoutMs: 1000, retries: 0, session: false });
		try {
			await probe.connect();
			break;
		} catch (e) {
			if (Date.now() > until) throw e;
		} finally {
			probe.close();
		}
	}
	for (;;) {
		const fs = new SysexFs(transport, { timeoutMs: 1000, retries: 0, ...linkOptions() });
		try {
			await fs.connect();
			fs.timeoutMs = Number(opt("--timeout-ms", 3000));
			fs.retries = 3;
			return fs;
		} catch (e) {
			fs.close();
			if (Date.now() > until) throw e;
		}
	}
}

const latin1 = (b: Uint8Array) => Array.from(b, (x) => String.fromCharCode(x)).join("");
const secs = (t0: number) => (Date.now() - t0) / 1000;

async function main() {
	const udp = opt("--udp");
	const socket = opt("--socket");
	if (!udp && !socket) throw new Error("--socket PATH or --udp LISTEN:SEND is needed");
	let transport = udp ? await udpTransport(udp) : await socketTransport(socket ?? "");
	const trace = opt("--trace");
	if (trace) transport = traced(transport, trace);
	const t0 = Date.now();
	const fs = await waitForDeluge(transport, Number(opt("--boot-timeout", 120)));
	const summary: Summary = { connectedAfterS: secs(t0), session: fs.session };
	if (flag("--heartbeat"))
		setInterval(
			() => log(`heartbeat: pending ${JSON.stringify([...fs.pending.keys()])} quarantine ${JSON.stringify([...fs.quarantine])} stats ${JSON.stringify(fs.stats)}`),
			2000,
		).unref();
	log(`connected after ${summary.connectedAfterS.toFixed(1)} s, session ${JSON.stringify(fs.session)}`);

	const seeded: string[] = [];
	let song = opt("--song", TEST_SONG);
	if (flag("--seed")) {
		song = TEST_SONG;
		const files = buildTestPackage({ longFrames: Number(opt("--long-frames", 200000)) }).map((e) =>
			e.name === "SONGS/KITSONG.XML"
				? { name: TEST_SONG, data: Uint8Array.from(latin1(e.data).replaceAll("SAMPLES/MONOTEST/", `${TEST_DIR}/`), (c) => c.charCodeAt(0)) }
				: { name: e.name.replace("SAMPLES/MONOTEST/", `${TEST_DIR}/`), data: e.data },
		);
		for (const f of files) if (await fs.stat(f.name)) throw new Error(`${f.name} is already on the card: not seeding over it`);
		const bytes = files.reduce((n, f) => n + f.data.length, 0);
		const t = Date.now();
		for (const f of files) {
			await fs.writeFile(f.name, f.data);
			seeded.push(f.name);
		}
		summary.seed = { files: files.length, bytes, seconds: secs(t), bytesPerS: Math.round(bytes / secs(t)) };
		log(`seeded ${files.length} files, ${bytes} bytes in ${secs(t).toFixed(1)} s`);
	}

	let written: string[] = [];
	try {
		let t = Date.now();
		const pkg = await packageFromDevice(fs);
		summary.list = { songs: pkg.songs.length, seconds: secs(t) };
		log(`${pkg.songs.length} songs listed in ${secs(t).toFixed(1)} s`);
		if (!pkg.songs.includes(song)) throw new Error(`${song} isn't on the card`);

		t = Date.now();
		const a = await analyze(pkg, song);
		summary.analyze = { files: a.files.size, bytesRead: pkg.stats.bytes, seconds: secs(t), sampleBytes: [...a.files.values()].reduce((n, f) => n + f.size, 0) };
		log(`analyzed: ${a.files.size} samples, read ${pkg.stats.bytes} bytes in ${secs(t).toFixed(1)} s`);

		// the page's sequence: a session with its default fixes (and the format fixes they imply), the other songs, a build
		// of the new files only
		const session = checkSession(pkg, a);
		if (!flag("--no-others")) {
			t = Date.now();
			const b0 = pkg.stats.bytes;
			const otherUsers = await otherSongUsers(pkg, a);
			session.setOtherUsers(otherUsers);
			summary.others = { songs: pkg.songs.length - 1, bytes: pkg.stats.bytes - b0, seconds: secs(t), shared: [...otherUsers].map(([k, v]) => [k, [...v]]) };
		}
		summary.findings = session.findings.map((f) => f.id);
		t = Date.now();
		const b1 = pkg.stats.bytes;
		const out = await session.build({ includeUnchanged: false });
		summary.optimize = { bytesRead: pkg.stats.bytes - b1, seconds: secs(t), songName: out.songName };
		const plan = writePlan(pkg, out);
		const bytes = plan.files.reduce((n, f) => n + f.data.length, 0);
		t = Date.now();
		({ written } = await writeToDevice(fs, plan));
		summary.write = { files: written, bytes, seconds: secs(t), bytesPerS: Math.round(bytes / secs(t)) };
		log(`wrote ${written.length} files, ${bytes} bytes in ${secs(t).toFixed(1)} s`);
		summary.plan = plan.files.map((f) => ({ path: f.path, size: f.data.length }));

		// a raw read speed: the biggest sample, whole
		if (flag("--measure-read")) {
			const big = [...a.files.values()].sort((x, y) => y.size - x.size)[0];
			if (!big) throw new Error(`${song} uses no samples to measure a read with`);
			t = Date.now();
			const data = await fs.readFile(big.path);
			summary.readSpeed = { path: big.path, bytes: data.length, seconds: secs(t), bytesPerS: Math.round(data.length / secs(t)) };
			log(`read ${big.path}: ${data.length} bytes in ${secs(t).toFixed(1)} s`);
		}
	} finally {
		if (flag("--cleanup")) {
			const mine = [...written, ...seeded];
			for (const p of mine) {
				try {
					await fs.delete(p);
				} catch (e) {
					log(`couldn't delete ${p}: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
			try {
				if ((await fs.dir(TEST_DIR)).length === 0) await fs.delete(TEST_DIR);
			} catch {
				/* not there */
			}
			summary.cleanup = {
				deleted: mine,
				songsNow: (await fs.dir("SONGS")).map((e) => e.name).filter((n) => /OPTIMIZER_TEST/i.test(n)),
				samplesNow: (await fs.dir("SAMPLES")).map((e) => e.name).filter((n) => /OPTIMIZER_TEST/i.test(n)),
			};
			log(`cleanup: ${JSON.stringify(summary.cleanup.songsNow)} ${JSON.stringify(summary.cleanup.samplesNow)} left`);
		}
		summary.stats = fs.stats;
		fs.close();
		transport.close();
	}
	const json = JSON.stringify(summary, null, 1);
	const jsonOut = opt("--json");
	if (jsonOut) writeFileSync(jsonOut, json);
	console.log(json);
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
