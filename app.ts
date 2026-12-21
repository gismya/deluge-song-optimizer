// The page: drop -> report -> apply -> download. All the logic is in lib/ (no DOM there).

import { readZip, writeZip } from "./lib/zip.ts";
import { packageFromFiles, packageFromDevice } from "./lib/package.ts";
import { analyze, otherSongUsers } from "./lib/analyze.ts";
import { estimateVoices, soundRecords } from "./lib/load.ts";
import { checkSession } from "./lib/session.ts";
import { SysexFs } from "./lib/sysexfs.ts";
import type { Transport } from "./lib/sysexfs.ts";
import { writePlan, writeToDevice, touchedFolders, WriteError } from "./lib/writeback.ts";
import type {
	AdviceItem,
	AnalyzeProgress,
	AudioInfo,
	BuildOptions,
	BuildProgress,
	CheckSession,
	DevicePackage,
	AdviceFinding,
	Finding,
	FixFinding,
	Saving,
	FileSource,
	LearnMore,
	Optimized,
	Package,
	AnalysisFile,
	ReplaceOptions,
	TransferStats,
	WritePlan,
} from "./lib/types.ts";

/** What tools/fake_midi.ts exports (tools/fake_midi_check.ts checks it does). */
export interface FakeMidi {
	installFakeMidi(zipUrl: string): Promise<void>;
}

// Dev only (see tools/fake_midi.ts): ?fake-deluge=<zip> stands a fake Deluge in for Web MIDI. The module is only in the
// dev build (npm run build:dev); its path is a variable so the site build doesn't compile it into dist/, which also
// means the type check can't follow it: the import is taken to give what fake_midi.ts exports.
const fakeZip = new URLSearchParams(location.search).get("fake-deluge");
const fakeMidiModule = "./tools/fake_midi.js";
if (fakeZip)
	await (import(fakeMidiModule) as Promise<FakeMidi>)
		.then((m) => m.installFakeMidi(fakeZip))
		.catch((e) => console.warn("fake-deluge unavailable:", e));

// The "stealable" SDRAM where sample clusters live: 0x0FDE0000 - __sdram_bss_end (0x0C042F18 in the Release map).
const AUDIO_RAM = 0x0fde0000 - 0x0c042f18;

// The page's elements by id: index.html has each of these, but the ones the report makes (renderReport), which may be
// missing and so are `| null` (test/page.test.ts checks both against index.html). The one place the page tells the type
// checker what an element is.
interface PageElements {
	"advice-intro": HTMLElement | null;
	advice: HTMLElement | null;
	"another-song": HTMLButtonElement;
	"apply-detail": HTMLElement;
	"apply-left": HTMLElement;
	"apply-note": HTMLElement;
	"apply-progress": HTMLProgressElement;
	"apply-row": HTMLElement;
	"apply-status": HTMLElement;
	apply: HTMLButtonElement;
	"change-source": HTMLButtonElement;
	"confirm-files": HTMLElement;
	"confirm-go": HTMLButtonElement;
	"confirm-intro": HTMLElement;
	"confirm-playing": HTMLElement;
	"confirm-total": HTMLElement;
	"confirm-write": HTMLDialogElement;
	"device-done": HTMLElement;
	"device-files": HTMLElement;
	"device-history": HTMLElement;
	"device-originals": HTMLElement;
	"device-result": HTMLElement;
	"device-song": HTMLElement;
	"device-stale": HTMLElement;
	download: HTMLAnchorElement;
	drop: HTMLElement;
	fixes: HTMLFieldSetElement | null;
	"h-report-song": HTMLElement;
	measure: HTMLElement;
	notes: HTMLElement;
	"open-choices": HTMLElement;
	"others-result": HTMLElement | null;
	"pick-device": HTMLButtonElement;
	"pick-folder-btn": HTMLButtonElement;
	"pick-folder": HTMLInputElement;
	"pick-zip-btn": HTMLButtonElement;
	"pick-zip": HTMLInputElement;
	"port-go": HTMLButtonElement;
	"port-in": HTMLSelectElement;
	"port-out": HTMLSelectElement;
	"port-pick": HTMLElement;
	"progress-detail": HTMLElement;
	progress: HTMLProgressElement;
	"replace-options": HTMLDetailsElement;
	"replace-samples": HTMLInputElement;
	"replace-song-name": HTMLElement;
	"replace-song": HTMLInputElement;
	"replace-warnings": HTMLElement;
	report: HTMLElement;
	restart: HTMLButtonElement;
	"result-song": HTMLElement;
	"result-stale": HTMLElement;
	result: HTMLElement;
	"sample-table": HTMLElement | null;
	"song-go": HTMLButtonElement;
	"song-label": HTMLElement;
	"song-pick": HTMLElement;
	"song-select": HTMLSelectElement;
	"source-bar": HTMLElement;
	"source-kind": HTMLElement;
	"source-name": HTMLElement;
	status: HTMLElement;
	"step-apply": HTMLElement;
	"step-open": HTMLElement;
	"step-report": HTMLElement;
	"try-example": HTMLButtonElement;
	"usb-tip": HTMLElement;
	verdict: HTMLElement | null;
	"write-device": HTMLButtonElement;
	"zip-new-only": HTMLElement;
}
const $ = <K extends keyof PageElements>(id: K): PageElements[K] => document.getElementById(id) as PageElements[K];
let pkg: Package | null = null;
// The song being checked: its analysis, findings and the choice of fixes (lib/session.ts), or null.
let session: CheckSession | null = null;
let downloadUrl: string | null = null;

// What a function that needs an open package or a checked song reads. The page calls those only once there is one.
function opened(): Package {
	if (!pkg) throw new Error("Nothing is open.");
	return pkg;
}
function checked(): CheckSession {
	if (!session) throw new Error("No song is checked.");
	return session;
}

type Child = Node | string | number | null | undefined | false | Child[];
/** A prop: an attribute, a property (open, checked, a meter's numbers...), or an on* listener. Null and false: left out. */
type Prop<E> = string | number | boolean | null | undefined | ((ev: Event & { currentTarget: E }) => unknown);

function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Record<string, Prop<HTMLElementTagNameMap[K]>> = {},
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v == null || v === false) continue;
		if (k === "class") el.className = String(v);
		// the listener goes on el itself, so its event's currentTarget is el
		else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
		else if (k in el && typeof v !== "string") Reflect.set(el, k, v);
		else el.setAttribute(k, String(v));
	}
	appendAll(el, children);
	return el;
}

/** Append the children, nested arrays flattened, null and false left out. */
function appendAll(el: Element, children: Child[]): void {
	for (const c of children) {
		if (Array.isArray(c)) appendAll(el, c);
		else if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
	}
}

/** The connected Deluge: its file system, its port, and when it last sent MIDI clock. */
let device: { fs: SysexFs; portName: string; lastClock: number } | null = null;
/** What's open, for the bar in step 1. */
interface Source {
	kind: "Opened" | "Connected to";
	name: string;
}
let source: Source | null = null;

// Sizes in plain decimal units (what a musician's file browser shows).
const size = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const plural = (n: number, w: string, ws = `${w}s`): string => `${n} ${n === 1 ? w : ws}`;
const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const songTitle = (p: string): string => base(p).replace(/\.xml$/i, "");
// What was thrown: its message, as the page words errors (undefined for something without one).
const messageOf = (e: unknown): unknown => (typeof e === "object" && e !== null && "message" in e ? e.message : undefined);
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function status(text: string, isError = false): void {
	$("status").textContent = text;
	$("status").classList.toggle("error", isError);
}

function progress(el: HTMLProgressElement, p: { done: number; total: number } | null): void {
	el.hidden = !p;
	if (p) {
		el.max = Math.max(1, p.total);
		el.value = p.done;
	}
}

/** Bring a step into view and put the focus on its heading, so keyboard and screen reader users land there too. */
function goTo(sectionId: "step-report" | "step-apply"): void {
	const s = $(sectionId);
	s.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
	s.querySelector("h2")?.focus({ preventScroll: true });
}

// ---- step 1: open ----

function fileEntry(file: File, name: string): FileSource {
	return { name, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()) };
}

async function fromZipFile(file: File): Promise<Package> {
	status(`Reading ${file.name}…`);
	const bytes = new Uint8Array(await file.arrayBuffer());
	return packageFromFiles(readZip(bytes));
}

// Walk a dropped folder (FileSystemEntry API, which drag-and-drop gives in every current browser).
const isFileEntry = (e: FileSystemEntry): e is FileSystemFileEntry => e.isFile;
const isDirectoryEntry = (e: FileSystemEntry): e is FileSystemDirectoryEntry => e.isDirectory;

async function walkEntry(entry: FileSystemEntry, out: FileSource[]): Promise<void> {
	if (isFileEntry(entry)) {
		const file = await new Promise<File>((res, rej) => entry.file(res, rej));
		out.push(fileEntry(file, entry.fullPath.replace(/^\//, "")));
	} else if (isDirectoryEntry(entry)) {
		const reader = entry.createReader();
		for (;;) {
			const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
			if (!batch.length) break;
			for (const e of batch) await walkEntry(e, out);
		}
	}
}

/** Show what's open (step 1 shrinks to a bar), or the choices again when nothing is. */
function showSource() {
	$("open-choices").hidden = !!source;
	$("source-bar").hidden = !source;
	if (!source) return;
	$("source-kind").textContent = source.kind;
	$("source-name").textContent = source.name;
	$("change-source").textContent = device ? "Disconnect and open something else" : "Open something else";
}

async function loadPackage(make: () => Promise<Package>, src: Source): Promise<void> {
	reset();
	try {
		pkg = await make();
		source = src;
		showSource();
		if (!pkg.songs.length) {
			status(
				pkg.device
					? "There's no song in the card's SONGS folder."
					: "No song found. What you open needs a SONGS folder with the song's .XML file in it.",
				true,
			);
			return;
		}
		const sel = $("song-select");
		sel.replaceChildren(...pkg.songs.map((s) => h("option", { value: s }, songTitle(s))));
		$("song-label").textContent = pkg.device ? "Song on the Deluge" : "Song";
		const [only, ...more] = pkg.songs;
		if (only && !more.length) return checkSong(only);
		$("song-pick").hidden = false;
		status(`${plural(pkg.songs.length, "song")} ${pkg.device ? "on the card" : "found"}. Pick one to check.`);
		sel.focus();
	} catch (e) {
		console.error(e);
		source = null;
		showSource();
		status(`Couldn't read that: ${messageOf(e)}`, true);
	}
}

// A made-up song with generated samples (lib/example.js), built in the browser: nothing to download.
$("try-example").addEventListener("click", () =>
	loadPackage(
		async () => {
			const { exampleFiles } = await import("./lib/example.ts");
			return packageFromFiles(exampleFiles().map((f) => ({ name: f.name, size: f.data.length, read: async () => f.data })));
		},
		{ kind: "Opened", name: "the example song (made up, with generated samples)" },
	),
);
for (const id of ["replace-song", "replace-samples"] as const)
	$(id).addEventListener("change", () => {
		if (!session) return;
		session.setReplace(replaceChoice());
		choiceChanged();
	});
$("pick-zip-btn").addEventListener("click", () => $("pick-zip").click());
$("pick-folder-btn").addEventListener("click", () => $("pick-folder").click());

const pickZip = $("pick-zip");
pickZip.addEventListener("change", () => {
	const f = pickZip.files?.[0];
	if (f) loadPackage(() => fromZipFile(f), { kind: "Opened", name: f.name });
	pickZip.value = "";
});

const pickFolder = $("pick-folder");
pickFolder.addEventListener("change", () => {
	const files = [...(pickFolder.files ?? [])];
	const folder = (files[0]?.webkitRelativePath || "").split("/")[0] || "folder";
	if (files.length)
		loadPackage(async () => packageFromFiles(files.map((f) => fileEntry(f, f.webkitRelativePath || f.name))), { kind: "Opened", name: folder });
	pickFolder.value = "";
});

const drop = $("drop");
drop.addEventListener("dragover", (ev) => {
	ev.preventDefault();
	drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (ev) => {
	ev.preventDefault();
	drop.classList.remove("over");
	const dt = ev.dataTransfer;
	if (!dt) return; // a drop event always has one
	const items = [...dt.items].filter((i) => i.kind === "file");
	const entries = items.map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
	const [file, ...moreFiles] = [...dt.files];
	const [entry, ...moreEntries] = entries;
	if (file && !moreFiles.length && /\.zip$/i.test(file.name) && !entry?.isDirectory) {
		loadPackage(() => fromZipFile(file), { kind: "Opened", name: file.name });
	} else if (entry) {
		loadPackage(
			async () => {
				status("Reading the folder…");
				const out: FileSource[] = [];
				for (const e of entries) await walkEntry(e, out);
				return packageFromFiles(out);
			},
			{ kind: "Opened", name: moreEntries.length ? `${entries.length} items` : entry.name },
		);
	}
});

$("song-go").addEventListener("click", () => checkSong($("song-select").value));
$("song-select").addEventListener("change", () => {
	$("song-go").classList.toggle("primary", $("song-select").value !== session?.analysis.songPath);
	if (!session) return;
	$("step-report").hidden = $("step-apply").hidden = true;
	status(`Press “Check this song” to check ${songTitle($("song-select").value)}.`);
});
$("change-source").addEventListener("click", () => {
	reset();
	source = null;
	device?.fs.close();
	device = null;
	showSource();
	$("pick-zip-btn").focus();
});

// ---- step 1b: a Deluge over USB (Web MIDI SysEx) ----

const secs = (s: number): string => (s < 1 ? "under a second" : s < 90 ? `about ${Math.round(s)} s` : `about ${Math.round(s / 60)} min`);
const rateOf = (stats: TransferStats): number | null => (stats.ms > 200 ? (stats.bytes / stats.ms) * 1000 : null);

/** "1.2 of 4.5 MB, 190 KB/s, about 17 s left" for a transfer that has moved done of total bytes. */
function transferText(done: number, total: number, rate: number | null): string {
	const parts = [`${size(done)} of ${size(total)}`];
	if (rate) parts.push(`${size(rate)}/s`, `${secs(Math.max(0, total - done) / rate)} left`);
	return parts.join(", ");
}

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
				if (ev.data?.[0] === 0xf8 && device) device.lastClock = performance.now();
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
	device?.fs.close();
	device = null;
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
	device = { fs, portName, lastClock: 0 };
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

// ---- step 2: report ----

/** Bytes per second since a phase began; null until there's enough to go on. */
function phaseMeter() {
	let b0 = 0;
	let t0 = 0;
	return {
		start: (bytes: number) => ((b0 = bytes), (t0 = performance.now())),
		rate: (bytes: number) => {
			const ms = performance.now() - t0;
			return ms > 500 && bytes > b0 ? ((bytes - b0) / ms) * 1000 : null;
		},
		since: (bytes: number) => bytes - b0,
	};
}

// The live status region gets one line per phase; the running numbers go to #progress-detail, which isn't announced.
const detail = (text: string) => ($("progress-detail").textContent = text);

// Each check takes a number, and reset() (opening something else) moves it on too: a check that finds it moved on when
// its analysis comes back drops its result, so what was opened or checked since wins.
let checkRun = 0;

async function checkSong(songPath: string): Promise<void> {
	const pkg = opened();
	const run = ++checkRun;
	const stale = () => run !== checkRun;
	originalsReplaced = false;
	$("replace-song").checked = $("replace-samples").checked = false; // a choice for one song only
	$("replace-options").open = false;
	session?.setReplace(replaceChoice());
	status(`Checking ${songTitle(songPath)}…`);
	detail("");
	$("step-report").hidden = $("step-apply").hidden = true;
	let phase: Extract<AnalyzeProgress, { file: string }> | null = null;
	const meter = phaseMeter();
	const stopBytes = pkg.onBytes?.((stats) => phase && !stale() && showPhase(stats));
	const showPhase = (stats: TransferStats) => {
		const p = phase;
		if (!p) return;
		detail(`${p.done + 1} of ${p.total} (${base(p.file)}): ${transferText(Math.min(meter.since(stats.bytes), p.bytesTotal), p.bytesTotal, meter.rate(stats.bytes))}`);
	};
	try {
		const analysis = await analyze(pkg, songPath, {
			onProgress: (p) => {
				if (stale()) return;
				progress($("progress"), p.file ? p : null);
				if (!p.file) return (phase = null);
				if (pkg.device) {
					if (p.phase !== phase?.phase) {
						meter.start(pkg.stats.bytes);
						status(p.phase === "audio" ? "Reading the stereo samples to compare their channels…" : "Reading the samples' details from the Deluge…");
					}
					phase = p;
					showPhase(pkg.stats);
				} else detail(`${p.done + 1} of ${p.total} (${base(p.file)})`);
			},
		});
		if (stale()) return; // something else was opened, or another song checked, meanwhile
		session = checkSession(pkg, analysis, { reserved: usedSongs });
	} catch (e) {
		if (stale()) return; // a dropped check's error (the Deluge disconnected under it, say) is no news
		console.error(e);
		progress($("progress"), null);
		detail("");
		status(`Couldn't check ${songTitle(songPath)}: ${messageOf(e)}`, true);
		return;
	} finally {
		stopBytes?.();
	}
	results = { zip: null, writes: [] };
	$("apply-status").textContent = "";
	detail("");
	const r = rateOf(pkg.stats ?? { bytes: 0, ms: 0 });
	status(pkg.device ? `Read ${size(pkg.stats.bytes)} from the Deluge${r ? ` at about ${size(r)}/s` : ""}.` : "");
	$("h-report-song").textContent = ` in ${songTitle(songPath)}`;
	$("song-go").classList.remove("primary");
	renderReport();
	$("step-report").hidden = false;
	$("step-apply").hidden = false;
	renderApply();
	goTo("step-report");
}

// After a write that replaced originals, what this page read is out of date: another version would convert files that
// are converted already. Step 3 waits until the song is checked again (reset() clears this).
let originalsReplaced = false;

// The experimental "replace the originals" choice (step 3): off unless the musician ticks it, for each song checked.
const replaceChoice = (): ReplaceOptions => ({ replaceSong: $("replace-song").checked, replaceSamples: $("replace-samples").checked });

/** Everything that depends on the choice of fixes, redrawn after a change. */
function choiceChanged(): void {
	$("apply-status").textContent = "";
	renderVerdict();
	renderAdvice();
	renderSampleTable();
	renderApply();
}

function renderReport(): void {
	const pkg = opened();
	const session = checked();
	const { errors, advice } = session.summary();
	const fixes = session.fixes;
	const sections: (Node | Node[] | null)[] = [h("div", { id: "verdict" })];
	if (errors.length) sections.push(h("h3", {}, "Problems"), findingList(errors));
	sections.push(h("h3", {}, "Make the samples lighter"));
	if (fixes.length)
		sections.push(
			h(
				"p",
				{ class: "muted" },
				fixes.some((f) => f.defaultOn)
					? "The fixes ticked for you don't change how the song sounds. Untick anything you'd rather keep as it is."
					: "Nothing needs fixing. These are optional, and change the sound.",
			),
			h("fieldset", { id: "fixes", class: "plain" }, h("legend", { class: "visually-hidden" }, "Fixes"), fixGroups(fixes)),
			whyDetails(fixes),
		);
	else sections.push(h("p", { class: "muted" }, "The samples are already in a shape the Deluge plays easily."));
	if (pkg.device) sections.push(otherSongsOffer(pkg));
	sections.push(h("h3", {}, "Settings to look at on the Deluge"));
	sections.push(
		advice.length
			? [h("p", { class: "muted", id: "advice-intro" }), h("div", { id: "advice" })]
			: h("p", { class: "muted" }, "Nothing stands out."),
	);
	sections.push(samplesDetails());
	$("report").replaceChildren(...sections.flat().filter((n) => n !== null));
	$("measure").replaceChildren(measureOnDeluge());
	renderVerdict();
	renderAdvice();
}

/** The advice cards not taken care of by the ticked fixes, heaviest first (lib/report.ts). */
const openGroups = () => checked().summary().advice.filter((g) => !g.solved);

// What the analysis knows about a finding's sound (lib/load.ts soundRecords), or null.
const recordOf = (f: AdviceFinding) => (f.sound != null && soundRecords(checked().analysis)[f.sound]) || null;

// How many voices each sound plays, estimated from the song's notes (lib/load.ts). It matched the Deluge's own count on
// real songs; what one voice costs varies too much by sound to rank by it yet, so the page shows counts, not labels.
const voices = () => (session ? estimateVoices(session.analysis) : null);
const voiceCount = (v: number): string => (v >= 10 ? String(Math.round(v)) : String(Math.round(v * 10) / 10));
function voicesOf(f: AdviceFinding): string | null {
	// a sound that doesn't play is left out of the cards (report.ts); no count without a tempo or a voice (avg and peak
	// are null together)
	const s = recordOf(f);
	if (!s?.plays || !s.peak || s.avg == null) return null;
	const arp = s.arp ? " + arpeggiator notes" : "";
	const v = (n: number) => `${n} ${n === 1 ? "voice" : "voices"}`;
	if (s.avg < 0.95) return `now and then, up to ${v(s.peak)}${arp}`;
	if (Math.round(s.avg) >= s.peak) return `${v(s.peak)} all the time${arp}`;
	return `about ${voiceCount(s.avg)}, up to ${v(s.peak)}${arp}`;
}

// A Deluge Community docs page with more on a card (rules.ts `learnMore`), opened in a new tab.
const learnMore = (l: LearnMore | null) =>
	l ? h("p", { class: "learn-more" }, h("a", { href: l.url, target: "_blank", rel: "noopener" }, `Learn more: ${l.label}`), h("span", { class: "visually-hidden" }, " (opens in a new tab)")) : null;

const SHOW_CASES = 8; // a longer list folds the rest into "and N more"

// Which settings rows are open: the two heaviest at first, then whatever the musician opened or closed.
let adviceOpen: Set<string> | null = null;

function renderAdvice(): void {
	const advice = $("advice");
	if (!advice) return;
	// one group per setting, heaviest first: what the ticked fixes take care of is solved and goes last
	const groups = checked().summary().advice;
	const open = (adviceOpen ??= new Set(groups.filter((g) => !g.solved).slice(0, 2).map((g) => g.rule)));
	const intro = $("advice-intro");
	if (intro)
		intro.textContent = groups.some((g) => !g.solved)
		? "Change these in the song on the Deluge. Heaviest first: open one to see what to do."
		: "Nothing left to change: the ticked fixes take care of it.";
	// the ticked fix that takes care of it, by its title (rules.ts solvedBy, report.ts solvedByFix)
	const solvedTag = (fixes: (string | null)[]) => {
		const titles = [...new Set(fixes)];
		return h("span", { class: "tag saves" }, titles.length === 1 ? `taken care of by the ticked “${titles[0]}” fix` : "taken care of by the ticked fixes");
	};
	const caseItem = ({ finding: f, solvedByFix, stillStereo }: AdviceItem) =>
		h(
			"li",
			{ class: solvedByFix ? "solved" : null },
			h("span", { class: "subject" }, f.subject),
			f.detail ? h("span", { class: "muted" }, `: ${f.detail}`) : null,
			voicesOf(f) ? h("span", { class: "muted" }, ` · ${voicesOf(f)}`) : null,
			stillStereo ? h("span", { class: "muted" }, " (stereo sample: twice the work again, see the stereo fixes above)") : null,
			solvedByFix ? [" ", solvedTag([solvedByFix])] : null,
		);
	const names = (cases: AdviceItem[]) => {
		const a = [...new Set(cases.map((i) => i.finding.subject))];
		return a.length <= 3 ? a.join(", ") : `${a.slice(0, 2).join(", ")} and ${a.length - 2} more`;
	};
	advice.replaceChildren(
		h(
			"ul",
			{ class: "settings" },
			groups.map((g) => {
				const allSolved = g.solved;
				const cases = g.items.filter((i) => i.finding.subject);
				const shown = cases.length > SHOW_CASES ? cases.slice(0, SHOW_CASES - 2) : cases;
				const rest = cases.slice(shown.length);
				const details = h(
					"details",
					{ open: !allSolved && open.has(g.rule) },
					h(
						"summary",
						{},
						h("span", { class: "name" }, g.title),
						cases.length > 1 ? h("span", { class: "count" }, ` (${cases.length})`) : null,
						allSolved ? [" ", solvedTag(g.items.map((i) => i.solvedByFix))] : h("span", { class: "gist" }, cases.length ? ` — ${names(cases)}` : ` — ${g.gist}`),
					),
					allSolved
						? null
						: [
								h("p", {}, cases.length ? g.why : g.items.map((i) => i.finding.message).join(" ")),
								cases.length
									? h(
											"ul",
											{ class: "cases" },
											shown.map(caseItem),
											rest.length
												? h("li", {}, h("details", {}, h("summary", {}, `and ${rest.length} more`), h("ul", { class: "cases" }, rest.map(caseItem))))
												: null,
										)
									: null,
								g.silent ? h("p", { class: "muted" }, `Left out: ${plural(g.silent, "sound")} that no clip plays (no notes, or only in muted rows).`) : null,
								learnMore(g.learnMore),
							],
				);
				details.addEventListener("toggle", () => (details.open ? open.add(g.rule) : open.delete(g.rule)));
				return h("li", { class: `advice${allSolved ? " solved" : ""}` }, details);
			}),
		),
	);
}

// The Deluge's own views measure the song while it plays; this page only reads the file. VOICE USAGE is in 1.3 and
// later (gui/menu_item/cpu/voice_usage.h, #5005). HIGH CPU INDICATOR (#1765) came in 1.1, but release 1.2 took it out
// of the DEFAULTS menu (d25572145e, on release/1.2 only; the 1.2 changelog calls it removed); 1.3 and main list it.
function measureOnDeluge(): HTMLElement {
	const busiest = voices()?.busiest;
	return h(
		"details",
		{ class: "notes" },
		h("summary", {}, "Check it on the Deluge"),
		h("p", {}, "The Deluge shows how hard it works while the song plays. Try the song you have now, then the lighter one:"),
		h(
			"ol",
			{ class: "next-steps" },
			h("li", {}, "In ", h("b", {}, "SETTINGS › DEFAULTS"), ", turn ", h("b", {}, "HIGH CPU INDICATOR"), " on. The PLAY button then blinks whenever the Deluge cuts a note short to keep up."),
			h(
				"li",
				{},
				"Play the busiest part of the song and open ",
				h("b", {}, "SETTINGS › VOICE USAGE"),
				". ",
				h("b", {}, "MAX"),
				" is the most voices that played at once since you opened it (",
				h("a", { href: "https://delugecommunity.com/guidebook/07-synthesizers/09-deluge-voices/#checking-voice-usage", target: "_blank", rel: "noopener" }, "how to read it"),
				").",
				busiest?.avg
					? ` From its notes, this song's busiest section plays about ${voiceCount(busiest.avg)} voices at a time, so expect a number near that.`
					: null,
			),
		),
		h(
			"p",
			{ class: "muted" },
			"The sample fixes make each voice cheaper, so the voice count may not change: what should stop is the blinking. The Deluge settings in step 2 lower the count itself. Both need firmware 1.3 or later: 1.2 doesn't have Voice usage, and leaves High CPU indicator out of its menu.",
		),
	);
}

function renderVerdict(): void {
	const verdict = $("verdict");
	if (!verdict) return;
	const pkg = opened();
	const session = checked();
	const fixes = session.fixes;
	const { restored, lighter, changesSound, soundChanging, before, after, left, ticked } = session.summary();
	const { missing, stuck, unticked } = left;
	const advice = openGroups().length;
	const soundChanges = changesSound.length > 0;
	const it = (n: number) => (n === 1 ? "it" : "them");

	let headline: string;
	if (restored.length)
		headline = `${plural(restored.length, "sample")} won't play on the Deluge. The ticked fixes make ${it(restored.length)} play${
			lighter.length ? ` and make ${plural(lighter.length, "other sample")} lighter` : ""
		}.`;
	else if (lighter.length) headline = `The ticked fixes make ${plural(lighter.length, "sample")} lighter${soundChanges ? "" : " without changing the sound"}.`;
	else if (fixes.some((f) => f.defaultOn)) headline = "No fixes are ticked.";
	else if (missing || stuck) headline = "The samples that are here are in good shape, but some are missing or won't play.";
	else headline = advice ? "The samples are in good shape. The settings below are where the weight is." : "The samples are in good shape.";

	const bullets: HTMLLIElement[] = [];
	if (soundChanges)
		bullets.push(
			h("li", { class: "warn" }, `You ticked ${soundChanging === 1 ? "a fix that changes" : "fixes that change"} the sound: ${joinAnd(changesSound)}.`),
		);
	if (unticked) bullets.push(h("li", { class: "bad" }, `${plural(unticked, "sample")} won't play unless you tick “Re-save as a standard WAV” for ${it(unticked)}.`));
	if (stuck) bullets.push(h("li", { class: "bad" }, `${plural(stuck, "sample")} won't play, and this page can't fix ${it(stuck)}: see Problems.`));
	if (missing) bullets.push(h("li", { class: "bad" }, `${plural(missing, "sample")} ${missing === 1 ? "is" : "are"} missing: see Problems.`));
	if (before > AUDIO_RAM)
		bullets.push(h("li", { class: "bad" }, "The samples are bigger than the Deluge's sample memory, so long samples playing at once may cut out."));
	if (after < before * 0.95) {
		const pct = Math.round((1 - after / before) * 100);
		bullets.push(h("li", {}, `The samples shrink from ${size(before)} to about ${size(after)} (${pct}% smaller), so they load faster and leave more memory free.`));
	}
	if (advice) {
		const top = openGroups().slice(0, 3).map((g) => g.title.toLowerCase());
		bullets.push(h("li", {}, `On the Deluge: ${plural(advice, "setting")} to look at below. The heaviest: ${joinAnd(top)}.`));
	}

	const latest = currentResult();
	let action = pkg.device
		? results.writes.length
			? "Write a new version…"
			: "Write to the Deluge…"
		: results.zip
			? "Make the zip again"
			: "Make the optimized zip";
	if (latest === "zip") action = "Go to the download";
	if (latest === "write") action = "See what was written";
	const go = () => {
		goTo("step-apply");
		if (!latest) (pkg.device ? $("write-device") : $("apply")).click();
	};
	verdict.replaceChildren(
		h(
			"div",
			{ class: "verdict" },
			h("p", { class: "headline" }, headline),
			bullets.length ? h("ul", {}, bullets) : null,
			ticked.length || latest
				? h(
						"div",
						{ class: "row" },
						h("button", { type: "button", class: "primary", onclick: go, disabled: busy }, action),
					)
				: null,
		),
	);
}

const SAVES: Record<Saving, string> = { CPU: "CPU", RAM: "memory", SD: "SD card reads" };
const SAVINGS: Saving[] = ["CPU", "RAM", "SD"]; // SAVES's keys, in its order
const joinAnd = (a: readonly string[]): string => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);
const fixOrder = (f: FixFinding) => (f.restores ? 0 : f.defaultOn ? 1 : 2);

/** The fixes, one box per sample, each fix a checkbox with a short label. */
function fixGroups(fixes: readonly FixFinding[]): HTMLFieldSetElement[] {
	const session = checked();
	const byFile = new Map<string, FixFinding[]>();
	for (const f of fixes) {
		const list = byFile.get(f.file);
		if (list) list.push(f);
		else byFile.set(f.file, [f]);
	}
	const fixesOf = (path: string) => byFile.get(path) ?? [];
	// a fix's file is one of the analysis's
	const files = [...byFile.keys()].flatMap((p) => session.analysis.files.get(p) ?? []);
	const gain = (f: AnalysisFile) => f.size - session.sizeOf(f.path);
	files.sort(
		(x, y) => Number(fixesOf(y.path).some((f) => f.restores)) - Number(fixesOf(x.path).some((f) => f.restores)) || gain(y) - gain(x),
	);
	return files.map((file) => {
		const items = fixesOf(file.path).sort((x, y) => fixOrder(x) - fixOrder(y));
		const meta = h("div", { class: "group-meta" });
		const options = h("div", {});
		const render = (focusId?: string) => {
			const est = session.sizeOf(file.path);
			const ticked = new Set(items.filter((f) => session.isTicked(f.id)).flatMap((f) => f.saves));
			const saves = SAVINGS.filter((k) => ticked.has(k));
			const users = [...file.users];
			const sizeText = !items.some((f) => session.isTicked(f.id))
				? `${size(file.size)}, unchanged`
				: Math.abs(est - file.size) < file.size * 0.02
					? `${size(file.size)}, about the same size`
					: `${size(file.size)} → about ${size(est)}`;
			meta.replaceChildren(
				h("span", {}, users.length ? `Used by ${users.length <= 3 ? joinAnd(users) : `${users.slice(0, 2).join(", ")} and ${users.length - 2} more`}` : ""),
				h("span", { class: "size-change" }, sizeText),
				// said only when it isn't the usual "CPU, memory and SD card reads"
				...(saves.length && saves.length < 3 ? [h("span", { class: "saves-line" }, `Saves ${joinAnd(saves.map((x) => SAVES[x]))}, not ${joinAnd(SAVINGS.filter((k) => !saves.includes(k)).map((x) => SAVES[x]))}`)] : []),
			);
			options.replaceChildren(...items.map((f) => fixOption(f, render)));
			if (focusId) options.querySelector<HTMLInputElement>(`[data-id="${CSS.escape(focusId)}"]`)?.focus();
		};
		render();
		return h("fieldset", { class: `fix-group${items.some((f) => f.restores) ? " restores" : ""}` }, h("legend", {}, base(file.path)), meta, options);
	});
}

function fixOption(f: FixFinding, rerender: (focusId?: string) => void): HTMLLabelElement {
	const session = checked();
	const implied = session.isImplied(f.id);
	const tags: HTMLSpanElement[] = [];
	if (f.restores) tags.push(h("span", { class: "tag restores" }, "makes it play"));
	if (f.changesSound) tags.push(h("span", { class: "tag sound" }, f.changesSound));
	return h(
		"label",
		{ class: "fix-option" },
		h("input", {
			type: "checkbox",
			"data-id": f.id,
			checked: session.isTicked(f.id),
			disabled: implied,
			onchange: (ev) => {
				session.tick(f.id, ev.currentTarget.checked);
				rerender(f.id);
				choiceChanged();
			},
		}),
		h("span", { class: "option-head" }, h("span", { class: "label" }, f.label ?? f.title), ...tags),
		implied ? h("span", { class: "detail" }, "Included: every fix above saves a standard WAV.") : null,
		f.message ? h("span", { class: "detail" }, f.message) : null,
	);
}

function whyDetails(fixes: readonly FixFinding[]): HTMLDetailsElement {
	const rules = [...new Map(fixes.map((f) => [f.rule, f])).values()].filter((f) => f.why);
	return h(
		"details",
		{ class: "why" },
		h("summary", {}, "Why these fixes help"),
		h(
			"dl",
			{},
			rules.flatMap((f) => [h("dt", {}, f.title), h("dd", {}, f.why)]),
		),
	);
}

function findingList(items: readonly Finding[], extra: (f: Finding) => Child = () => null, cls: (f: Finding) => string = () => ""): HTMLUListElement {
	return h(
		"ul",
		{ class: "findings" },
		items.map((f) =>
			h(
				"li",
				{ class: `${f.kind} ${cls(f)}`.trim() },
				h("div", { class: "title" }, f.title),
				cls(f) === "solved" ? null : h("div", {}, f.message),
				extra(f),
				cls(f) === "solved" ? null : learnMore(f.learnMore),
			),
		),
	);
}

// Which other songs on the card use these samples: it reads each other song whole, so the page asks first.
function otherSongsOffer(pkg: DevicePackage): HTMLElement | null {
	const current = checked();
	const others = pkg.songs.filter((s) => s !== current.analysis.songPath);
	if (!others.length) return null;
	const { shared } = current.summary();
	if (shared) {
		return h(
			"p",
			{ class: "muted", id: "others-result", tabindex: "-1" },
			shared.length
				? "Other songs that use these samples are listed under Settings below. They aren't changed."
				: "No other song on the card uses these samples.",
		);
	}
	const bytes = others.reduce((n, s) => n + (pkg.get(s)?.size ?? 0), 0);
	const r = rateOf(pkg.stats);
	const note = h(
		"span",
		{ class: "muted" },
		`Other songs are never changed. To see which of them use these samples too, this reads ${plural(others.length, "song")} (${size(bytes)}${
			r ? `, ${secs(bytes / r)}` : ""
		}).`,
	);
	const btn = h(
		"button",
		{
			type: "button",
			onclick: async () => {
				btn.disabled = true;
				const s = checked();
				const start = pkg.stats.bytes;
				const meter = phaseMeter();
				meter.start(start);
				const stop = pkg.onBytes((st) => (note.textContent = `Reading the other songs: ${transferText(st.bytes - start, bytes, meter.rate(st.bytes))}`));
				try {
					const otherUsers = await otherSongUsers(pkg, s.analysis);
					if (session !== s) return; // another song was checked meanwhile
					s.setOtherUsers(otherUsers);
					renderReport();
					renderApply();
					$("others-result")?.focus();
				} catch (e) {
					console.error(e);
					note.textContent = `Couldn't read the other songs: ${messageOf(e)}`;
					btn.disabled = false;
				} finally {
					stop();
				}
			},
		},
		"Check the other songs",
	);
	return h("div", { class: "row" }, btn, note);
}

function describeChannels(f: AnalysisFile): string {
	if (f.info.channels !== 2) return f.info.channels === 1 ? "mono" : `${f.info.channels} ch`;
	if (!f.stereo) return "stereo";
	if (f.stereo.identical) return "stereo (L = R)";
	if (f.stereo.auto === "LEFT") return "stereo (R silent)";
	if (f.stereo.auto === "RIGHT") return "stereo (L silent)";
	return f.stereo.safe ? "stereo (L ≈ R)" : "stereo";
}

function describeFormat(info: AudioInfo): string {
	if (info.container === "aiff") return "AIFF";
	if (info.container === "aifc") return "AIFF-C";
	if (!info.container) return "not audio";
	if (info.extensible) return info.float ? "WAV float (variant)" : "WAV (variant)";
	return info.float ? "WAV float" : "WAV";
}

function samplesDetails(): HTMLDetailsElement {
	const session = checked();
	const a = session.analysis;
	const files = [...a.files.values()];
	const sampleBytes = files.reduce((n, f) => n + f.size, 0);
	const kitRows = a.sounds.filter((s) => s.inKit).length;
	const { missing } = session.summary().left;
	const stat = (label: string, value: string, ...more: Child[]) => h("div", {}, h("dt", {}, label), h("dd", {}, value), ...more.map((m) => h("div", { class: "sub" }, m)));
	const stats = h(
		"dl",
		{ class: "stats" },
		stat("Sounds", `${a.sounds.length}`, `${plural(a.sounds.length - kitRows, "synth")}, ${plural(kitRows, "kit row")}`),
		stat("Audio clips", `${a.audioClips.filter((c) => c.path).length}`),
		stat("Samples", `${files.length}`, missing ? `plus ${missing} missing` : "none missing"),
		stat(
			"Sample size",
			size(sampleBytes),
			h("meter", { min: 0, max: AUDIO_RAM, high: AUDIO_RAM * 0.75, optimum: 0, value: Math.min(sampleBytes, AUDIO_RAM), "aria-label": "Share of the Deluge's sample memory" }),
			`of the Deluge's ${size(AUDIO_RAM)} for samples`,
		),
	);
	const details = h("details", { class: "table" }, h("summary", {}, `All samples and numbers (${files.length})`), stats, h("div", { id: "sample-table" }));
	queueMicrotask(renderSampleTable);
	return details;
}

function renderSampleTable(): void {
	const table = $("sample-table");
	if (table) table.replaceChildren(sampleTable([...checked().analysis.files.values()]));
}

// A finding's short text: a fix's label, else its title.
const labelOf = (x: Finding) => (x.kind === "fix" ? x.label : undefined) ?? x.title;

function sampleTable(files: AnalysisFile[]): HTMLDivElement {
	const session = checked();
	const notesFor = (f: AnalysisFile) =>
		session.findings
			.filter((x) => x.file === f.path && x.kind !== "advice")
			.map((x) => (x.kind === "fix" && !session.isTicked(x.id) ? `${labelOf(x)} (not ticked)` : labelOf(x)));
	const rows = files
		.sort((x, y) => (x.path < y.path ? -1 : 1))
		.map((f) => {
			const i = f.info;
			const notes = notesFor(f);
			if (f.wavetable) notes.unshift("wavetable (left as is)");
			const viaFallback = f.refs.some((r) => r.viaFallback);
			const folder = f.path.slice(0, f.path.lastIndexOf("/") + 1);
			const format = [
				describeFormat(i),
				i.rate ? `${i.rate / 1000} kHz` : null,
				i.bits ? (i.float ? "32-bit float" : `${i.bits}-bit`) : null,
				describeChannels(f),
			].filter(Boolean);
			return h(
				"tr",
				{},
				h(
					"td",
					{ class: "path" },
					h("span", { class: "filename" }, base(f.path)),
					// a break opportunity after each slash, so long folders wrap between names, not inside them
					h("div", { class: "folder muted" }, folder.split("/").flatMap((part, k, all) => (k < all.length - 1 ? [`${part}/`, h("wbr")] : []))),
					viaFallback ? h("div", { class: "muted" }, "found in the song's own folder") : null,
				),
				h("td", { "data-label": "Format" }, format.join(" · ")),
				h("td", { class: "num", "data-label": "Size" }, size(f.size)),
				h("td", { "data-label": "Used by" }, [...f.users].join(", ") || null),
				h("td", { class: f.problems.length ? "bad" : null, "data-label": "Notes" }, notes.join("; ") || null),
			);
		});
	const th = (text: string, cls?: string) => h("th", { scope: "col", class: cls }, text);
	return h(
		"div",
		{ class: "table-wrap", tabindex: "0", role: "region", "aria-label": "Samples" },
		h("table", {}, h("thead", {}, h("tr", {}, th("File"), th("Format"), th("Size", "num"), th("Used by"), th("Notes"))), h("tbody", {}, rows)),
	);
}

// ---- step 3: apply ----

// What step 3 has made: the zip (one at a time) and every write, each with the choice of fixes it was made with.
// key: the session's key() it was made with; song: its title; left: what was still to sort out; at: when.
interface ZipResult {
	key: string;
	song: string;
	newOnly: boolean;
	size: string;
	left: string;
	at: number;
}
interface WriteResult {
	key: string;
	song: string;
	files: string[];
	replaced: number;
	left: string;
	at: number;
}
let results: { zip: ZipResult | null; writes: WriteResult[] } = { zip: null, writes: [] };
let usedSongs = new Set<string>(); // lower-case song paths written or zipped from this card, so the next name is really free
let busy = false; // a zip is being built or a write is running: the fixes can't change meanwhile

/** "zip" or "write" when the latest result matches the current choice of fixes. */
function currentResult(): "zip" | "write" | null {
	if (!session) return null;
	const k = session.key();
	if (pkg?.device && results.writes.at(-1)?.key === k) return "write";
	if (results.zip?.key === k) return "zip";
	return null;
}

function setBusy(on: boolean): void {
	busy = on;
	renderApply();
	// nothing that leaves or replaces this song while a zip builds or a write runs: a write cut short leaves a .TMP
	for (const el of [$("restart"), $("change-source"), $("song-go"), $("song-select"), $("another-song"), ...document.querySelectorAll<HTMLButtonElement>(".verdict button")])
		el.disabled = on;
}

window.addEventListener("beforeunload", (ev) => {
	if (busy && device) ev.preventDefault(); // a write in progress: the browser asks before leaving
});

function renderApply(): void {
	if (!session) return;
	const pkg = opened();
	const n = session.summary().ticked.length;
	const k = session.key();
	const lastWrite = results.writes.at(-1);
	const writeCurrent = lastWrite?.key === k;
	const zipCurrent = results.zip?.key === k;
	const next = `“${songTitle(session.songName())}”`;
	const ticked = `${plural(n, "fix", "fixes")} ticked.`;
	let note: string;
	if (pkg.device)
		note = !n
			? "No fixes are ticked, so there's nothing to write."
			: writeCurrent
				? `“${lastWrite.song}” on the card already has exactly these fixes. Change a fix to write a different version.`
				: `${ticked} Writing puts a new song, ${next}, and the converted samples on the Deluge's card, next to the originals. Nothing on the card is replaced.`;
	else
		note = n
			? `${ticked} You get a zip with a new song, ${next}, and the samples it uses. Your original song stays as it is.`
			: "No fixes are ticked. You can still make the zip: it packs the song and its samples together.";
	const { replaceSong, replaceSamples } = session.replace;
	if (n && (replaceSong || replaceSamples) && !writeCurrent)
		note = `${ticked} ${pkg.device ? "Writing replaces" : "The zip's files replace, once copied to the card,"} ${joinAnd(
			[replaceSong && `the song ${next}`, replaceSamples && "the original samples it converts"].filter((x) => x !== false),
		)}. Experimental: back up your card first.`;
	if (originalsReplaced) note = "That write replaced originals on the card, so what this page read is out of date. Check the song again (step 1) before you make another version.";
	$("apply-note").textContent = note;
	renderReplace();

	const w = $("write-device");
	w.hidden = !pkg.device;
	w.disabled = busy || !n || writeCurrent || originalsReplaced;
	w.textContent = results.writes.length ? "Write a new version…" : "Write to the Deluge…";
	w.classList.toggle("primary", !w.disabled);
	const a = $("apply");
	a.hidden = zipCurrent;
	a.disabled = busy || (pkg.device && !n) || originalsReplaced; // from the card, a zip without fixes would only copy the song
	const fixesBox = $("fixes");
	if (fixesBox) fixesBox.disabled = busy;
	a.textContent = pkg.device ? "Download a zip instead" : results.zip ? "Make the zip again" : "Make the optimized zip";
	a.classList.toggle("primary", !pkg.device);
	$("apply-row").hidden = a.hidden && w.hidden;

	$("result").hidden = !results.zip;
	$("result-stale").hidden = !results.zip || zipCurrent;
	$("download").classList.toggle("primary", zipCurrent);
	if (results.zip)
		$("download").textContent = `${zipCurrent ? "Download" : "Download the earlier zip"} “${results.zip.song}” (${results.zip.size})`;
	$("zip-new-only").hidden = !results.zip?.newOnly;
	$("usb-tip").hidden = !!pkg.device;
	$("device-stale").hidden = !lastWrite || writeCurrent;
	$("device-result").hidden = !results.writes.length;
	if (lastWrite) {
		$("device-song").textContent = lastWrite.song;
		$("device-originals").textContent = lastWrite.replaced
			? `It replaced ${plural(lastWrite.replaced, "original file")}, as you chose.`
			: "The original song and samples are as they were.";
		$("device-history").textContent =
			results.writes.length > 1 ? `Written so far: ${joinAnd(results.writes.map((x) => `“${x.song}”`))}. The latest is ${lastWrite.song}.` : "";
		$("device-files").replaceChildren(...lastWrite.files.map((p) => h("li", {}, h("code", {}, p))));
	}
	// what's left to sort out, as of the latest result (not the current ticks)
	const latest = [results.zip, results.writes.at(-1)].filter((x) => x != null).sort((x, y) => y.at - x.at)[0];
	$("apply-left").textContent = latest?.left ?? "";
	$("another-song").hidden = !(pkg.songs.length > 1);
}

/** The experimental replace options' names and warnings, as of the current ticks. */
function renderReplace(): void {
	const pkg = opened();
	const session = checked();
	$("replace-song-name").textContent = songTitle(session.analysis.songPath);
	const { replaceSong, replaceSamples } = session.replace;
	const warn: string[] = [];
	if (replaceSamples) {
		const { resampled, soundChanged: changed, otherSongs } = session.replaceEffects();
		warn.push("Every song, kit and synth that uses a replaced sample gets the converted one.");
		if (resampled.length)
			warn.push(
				`${plural(resampled.length, "sample")} also ${resampled.length === 1 ? "gets" : "get"} a new sample rate: everywhere but in this song, ${resampled.length === 1 ? "its" : "their"} start, end and loop points will be off.${
					replaceSong ? "" : " That includes your original song: replace it too, or use the new one."
				}`,
			);
		if (changed.length) warn.push(`${plural(changed.length, "ticked fix", "ticked fixes")} change${changed.length === 1 ? "s" : ""} the sound, for everything that uses ${changed.length === 1 ? "that sample" : "those samples"}.`);
		if (otherSongs?.length) warn.push(`Other songs that use them: ${joinAnd(otherSongs.map(songTitle))}.`);
		else if (pkg.device && !otherSongs) warn.push("“Check the other songs” above shows which other songs use them.");
	}
	if (replaceSong && pkg.device) warn.push("Load another song on the Deluge before you write: replacing the song that's loaded can confuse it.");
	$("replace-warnings").replaceChildren(...warn.map((w) => h("li", {}, w)));
	$("replace-options").classList.toggle("on", replaceSong || replaceSamples);
}

/** "Still to sort out: …" for step 3's result, or nothing. */
function leftOverText(): string {
	const { missing, stuck, unticked } = checked().summary().left;
	const parts: string[] = [];
	if (missing) parts.push(`${plural(missing, "sample")} missing`);
	if (stuck + unticked) parts.push(`${plural(stuck + unticked, "sample")} the Deluge can't play`);
	const n = missing + stuck + unticked;
	return parts.length
		? `Still to sort out on the Deluge: ${joinAnd(parts)} (see Problems above). ${n === 1 ? "That sound stays" : "Those sounds stay"} silent until then.`
		: "";
}

/** buildOptimized with the current choice (lib/session.ts), with progress; over USB the status shows the bytes read. */
async function optimize(opts: BuildOptions = {}): Promise<Optimized> {
	const pkg = opened();
	const session = checked();
	const start = pkg.stats?.bytes ?? 0;
	const show = (p: Extract<BuildProgress, { file: string }>) => {
		let text = `Working on ${base(p.file)} (${p.done + 1} of ${p.total})`;
		if (pkg.device && pkg.stats.bytes > start) text += `, ${size(pkg.stats.bytes - start)} read from the Deluge`;
		$("apply-status").textContent = text;
	};
	let last: Extract<BuildProgress, { file: string }> | null = null;
	const stop = pkg.onBytes?.(() => last && show(last));
	try {
		return await session.build({
			...opts,
			onProgress: (p) => {
				progress($("apply-progress"), p.file ? p : null);
				if (p.file) show((last = p));
			},
		});
	} finally {
		stop?.();
	}
}

$("apply").addEventListener("click", async () => {
	const pkg = opened();
	setBusy(true);
	const key = checked().key();
	try {
		// from the Deluge, the unchanged samples are on its card already: the zip holds only the new files
		const out = await optimize({ includeUnchanged: !pkg.device });
		$("apply-status").textContent = "Packing the zip…";
		await new Promise((r) => setTimeout(r, 0));
		const zip = writeZip(out.entries);
		if (downloadUrl) URL.revokeObjectURL(downloadUrl);
		downloadUrl = URL.createObjectURL(new Blob([zip], { type: "application/zip" }));
		const a = $("download");
		const name = songTitle(out.songName);
		a.href = downloadUrl;
		a.download = `${name}.zip`;
		a.textContent = `Download “${name}” (${size(zip.length)})`;
		const zipSize = size(zip.length);
		$("result-song").textContent = name;
		$("notes").textContent = out.notes;
		const converted = out.changes.filter((c) => c.from !== c.to).length;
		$("apply-status").textContent = `Done: ${plural(converted, "sample")} converted.`;
		results.zip = { key, song: name, newOnly: !!pkg.device, size: zipSize, left: leftOverText(), at: performance.now() };
		if (pkg.device) usedSongs.add(out.songName.toLowerCase());
		setBusy(false);
		renderVerdict();
		a.focus();
	} catch (e) {
		console.error(e);
		$("apply-status").textContent = `Something went wrong: ${messageOf(e)}`;
	} finally {
		progress($("apply-progress"), null);
		setBusy(false);
	}
});

// ---- step 3b: write back to the Deluge ----

function confirmWrite(plan: WritePlan, stats: TransferStats): Promise<boolean> {
	const total = plan.files.reduce((n, f) => n + f.data.length, 0);
	const r = rateOf(stats);
	const replacing = plan.files.filter((f) => f.replace).length;
	$("confirm-intro").textContent = replacing
		? `These files go on its card. ${plural(replacing, "file")} marked “replaces the original” ${replacing === 1 ? "replaces" : "replace"} what's there: experimental, and it can't be undone.`
		: "These new files go on its card. Nothing already there is replaced or changed:";
	$("confirm-files").replaceChildren(
		...plan.files.map((f) => h("li", {}, h("code", {}, f.path), ` (${size(f.data.length)})`, f.replace ? h("b", { class: "warn" }, " replaces the original") : null)),
		...plan.reused.map((p) => h("li", { class: "muted" }, h("code", {}, p), ": already on the card with the same audio, not written again")),
	);
	$("confirm-total").textContent = `${plural(plan.files.length, "file")}, ${size(total)}${r ? `, ${secs(total / r)}` : ""}.`;
	$("confirm-go").textContent = `Write ${plural(plan.files.length, "file")}`;
	const playing = device && performance.now() - device.lastClock < 2000;
	$("confirm-playing").hidden = !playing;
	const dlg = $("confirm-write");
	dlg.returnValue = "";
	dlg.showModal();
	return new Promise((resolve) =>
		dlg.addEventListener(
			"close",
			() => {
				resolve(dlg.returnValue === "write");
				dlg.returnValue = "";
			},
			{ once: true },
		),
	);
}

$("write-device").addEventListener("click", async () => {
	const pkg = opened();
	const dev = device;
	if (!pkg.device || !dev) return; // the button shows only with a Deluge connected
	setBusy(true);
	const key = checked().key();
	let focusTo: HTMLElement | null = null;
	try {
		const out = await optimize({ includeUnchanged: false });
		const plan = writePlan(pkg, out);
		progress($("apply-progress"), null);
		$("apply-status").textContent = "";
		if (!(await confirmWrite(plan, pkg.stats))) {
			$("apply-status").textContent = results.writes.length
				? `Nothing written this time. ${results.writes.at(-1)?.song}, written before, is still on the card.`
				: "Nothing written.";
			focusTo = $("write-device");
			return;
		}
		$("device-result").hidden = true; // back (with this write added) when it ends
		const t0 = performance.now();
		const { written, leftovers } = await writeToDevice(dev.fs, plan, {
			onProgress: (p) => {
				progress($("apply-progress"), { done: p.done, total: p.total });
				const s = (performance.now() - t0) / 1000;
				$("apply-status").textContent = `Writing to the Deluge: ${plural(p.count, "file")}…`;
				detailApply(`${base(p.file)} (${p.index + 1} of ${p.count}): ${transferText(p.done, p.total, s > 0.5 ? p.done / s : null)}`);
			},
		});
		for (const d of touchedFolders(plan)) pkg.forget(d);
		await Promise.all(touchedFolders(plan).map((d) => pkg.listDir(d)));
		const secsTaken = (performance.now() - t0) / 1000;
		const bytes = plan.files.reduce((n, f) => n + f.data.length, 0);
		detailApply("");
		$("apply-status").textContent = `Wrote ${plural(written.length, "file")} (${size(bytes)}) in ${secsTaken.toFixed(1)} s.${
			leftovers.length ? ` Couldn't delete the replaced ${leftovers.length === 1 ? "original" : "originals"} ${joinAnd(leftovers)}: delete ${leftovers.length === 1 ? "it" : "them"} on the card.` : ""
		}`;
		usedSongs.add(out.songName.toLowerCase());
		const replaced = plan.files.filter((f) => f.replace).length;
		if (replaced) originalsReplaced = true;
		results.writes.push({ key, song: songTitle(out.songName), files: written, replaced, left: leftOverText(), at: performance.now() });
		// the new song can be checked too
		const sel = $("song-select");
		if (![...sel.options].some((o) => o.value === out.songName)) {
			if (Array.isArray(pkg.songs) && !pkg.songs.includes(out.songName)) pkg.songs.push(out.songName);
			sel.append(h("option", { value: out.songName }, songTitle(out.songName)));
		}
		renderVerdict();
		focusTo = $("device-done");
	} catch (e) {
		console.error(e);
		let msg = `Something went wrong: ${messageOf(e)}`;
		if (e instanceof WriteError) {
			// writeToDevice says what it finished
			msg += e.written.length ? ` Written before it stopped (whole, under their real names): ${e.written.join(", ")}.` : " Nothing was written.";
			if (e.tempFile)
				msg += e.cleanedUp ? ` The unfinished ${base(e.tempFile)} was deleted.` : ` Couldn't delete the unfinished ${e.tempFile}: delete it on a computer.`;
		}
		$("apply-status").textContent = msg;
		focusTo = $("write-device");
	} finally {
		progress($("apply-progress"), null);
		detailApply("");
		setBusy(false);
		// the dialog hands focus back to the button, which was disabled meanwhile: put it somewhere useful
		(focusTo instanceof HTMLButtonElement && focusTo.disabled ? $("apply-note") : focusTo)?.focus();
	}
});

const detailApply = (text: string) => ($("apply-detail").textContent = text);

function reset(): void {
	checkRun++; // a check still running drops its result
	originalsReplaced = false;
	$("replace-song").checked = $("replace-samples").checked = false;
	$("replace-options").open = false;
	adviceOpen = null;
	pkg = session = null;
	$("song-go").classList.add("primary");
	results = { zip: null, writes: [] };
	usedSongs = new Set();
	$("song-pick").hidden = true;
	$("step-report").hidden = true;
	$("step-apply").hidden = true;
	$("result").hidden = true;
	$("device-result").hidden = true;
	$("port-pick").hidden = true;
	$("apply-status").textContent = "";
	detail("");
	status("");
}

$("another-song").addEventListener("click", () => {
	$("step-open").scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
	$("song-select").focus({ preventScroll: true });
});

$("restart").addEventListener("click", () => {
	$("change-source").click();
	window.scrollTo({ top: 0 });
});
