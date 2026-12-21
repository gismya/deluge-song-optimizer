// The page: drop -> report -> apply -> download. All the logic is in lib/ (no DOM there).

import { readZip, writeZip } from "./lib/zip.js";
import { packageFromFiles, packageFromDevice } from "./lib/package.js";
import { analyze, otherSongUsers } from "./lib/analyze.js";
import { runRules } from "./lib/rules.js";
import { estimateVoices } from "./lib/load.js";
import { buildOptimized, optSongName } from "./lib/planner.js";
import { SysexFs } from "./lib/sysexfs.js";
import { writePlan, writeToDevice, touchedFolders } from "./lib/writeback.js";

// Dev only (see tools/fake_midi.js): ?fake-deluge=<zip> stands a fake Deluge in for Web MIDI.
const fakeZip = new URLSearchParams(location.search).get("fake-deluge");
if (fakeZip)
	await import("./tools/fake_midi.js")
		.then((m) => m.installFakeMidi(fakeZip))
		.catch((e) => console.warn("fake-deluge unavailable:", e));

// The "stealable" SDRAM where sample clusters live: 0x0FDE0000 - __sdram_bss_end (0x0C042F18 in the Release map).
const AUDIO_RAM = 0x0fde0000 - 0x0c042f18;

const $ = (id) => document.getElementById(id);
let pkg = null;
let analysis = null;
let findings = [];
let selected = new Set();
let downloadUrl = null;

function h(tag, props = {}, ...children) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v == null || v === false) continue;
		if (k === "class") el.className = v;
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else if (k in el && typeof v !== "string") el[k] = v;
		else el.setAttribute(k, v);
	}
	for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
	return el;
}

let device = null; // {fs, portName, lastClock}
let source = null; // {kind, name}: what's open, for the bar in step 1

// Sizes in plain decimal units (what a musician's file browser shows).
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const plural = (n, w, ws = `${w}s`) => `${n} ${n === 1 ? w : ws}`;
const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const songTitle = (p) => base(p).replace(/\.xml$/i, "");
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function status(text, isError = false) {
	$("status").textContent = text;
	$("status").classList.toggle("error", isError);
}

function progress(el, p) {
	el.hidden = !p;
	if (p) {
		el.max = Math.max(1, p.total);
		el.value = p.done;
	}
}

/** Bring a step into view and put the focus on its heading, so keyboard and screen reader users land there too. */
function goTo(sectionId) {
	const s = $(sectionId);
	s.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
	s.querySelector("h2").focus({ preventScroll: true });
}

// ---- step 1: open ----

function fileEntry(file, name) {
	return { name, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()) };
}

async function fromZipFile(file) {
	status(`Reading ${file.name}…`);
	const bytes = new Uint8Array(await file.arrayBuffer());
	return packageFromFiles(readZip(bytes));
}

// Walk a dropped folder (FileSystemEntry API, which drag-and-drop gives in every current browser).
async function walkEntry(entry, out) {
	if (entry.isFile) {
		const file = await new Promise((res, rej) => entry.file(res, rej));
		out.push(fileEntry(file, entry.fullPath.replace(/^\//, "")));
	} else if (entry.isDirectory) {
		const reader = entry.createReader();
		for (;;) {
			const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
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

async function loadPackage(make, src) {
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
		if (pkg.songs.length === 1) return checkSong(pkg.songs[0]);
		$("song-pick").hidden = false;
		status(`${plural(pkg.songs.length, "song")} ${pkg.device ? "on the card" : "found"}. Pick one to check.`);
		sel.focus();
	} catch (e) {
		console.error(e);
		source = null;
		showSource();
		status(`Couldn't read that: ${e.message}`, true);
	}
}

// A made-up song with generated samples (lib/example.js), built in the browser: nothing to download.
$("try-example").addEventListener("click", () =>
	loadPackage(
		async () => {
			const { exampleFiles } = await import("./lib/example.js");
			return packageFromFiles(exampleFiles().map((f) => ({ name: f.name, size: f.data.length, read: async () => f.data })));
		},
		{ kind: "Opened", name: "the example song (made up, with generated samples)" },
	),
);
for (const id of ["replace-song", "replace-samples"]) $(id).addEventListener("change", () => analysis && choiceChanged());
$("pick-zip-btn").addEventListener("click", () => $("pick-zip").click());
$("pick-folder-btn").addEventListener("click", () => $("pick-folder").click());

$("pick-zip").addEventListener("change", (ev) => {
	const f = ev.target.files[0];
	if (f) loadPackage(() => fromZipFile(f), { kind: "Opened", name: f.name });
	ev.target.value = "";
});

$("pick-folder").addEventListener("change", (ev) => {
	const files = [...ev.target.files];
	const folder = (files[0]?.webkitRelativePath || "").split("/")[0] || "folder";
	if (files.length)
		loadPackage(async () => packageFromFiles(files.map((f) => fileEntry(f, f.webkitRelativePath || f.name))), { kind: "Opened", name: folder });
	ev.target.value = "";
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
	const items = [...ev.dataTransfer.items].filter((i) => i.kind === "file");
	const entries = items.map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
	const files = [...ev.dataTransfer.files];
	if (files.length === 1 && /\.zip$/i.test(files[0].name) && !entries[0]?.isDirectory) {
		loadPackage(() => fromZipFile(files[0]), { kind: "Opened", name: files[0].name });
	} else if (entries.length) {
		loadPackage(
			async () => {
				status("Reading the folder…");
				const out = [];
				for (const e of entries) await walkEntry(e, out);
				return packageFromFiles(out);
			},
			{ kind: "Opened", name: entries.length === 1 ? entries[0].name : `${entries.length} items` },
		);
	}
});

$("song-go").addEventListener("click", () => checkSong($("song-select").value));
$("song-select").addEventListener("change", () => {
	$("song-go").classList.toggle("primary", $("song-select").value !== analysis?.songPath);
	if (!analysis) return;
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

const secs = (s) => (s < 1 ? "under a second" : s < 90 ? `about ${Math.round(s)} s` : `about ${Math.round(s / 60)} min`);
const rateOf = (stats) => (stats.ms > 200 ? (stats.bytes / stats.ms) * 1000 : null);

/** "1.2 of 4.5 MB, 190 KB/s, about 17 s left" for a transfer that has moved done of total bytes. */
function transferText(done, total, rate) {
	const parts = [`${size(done)} of ${size(total)}`];
	if (rate) parts.push(`${size(rate)}/s`, `${secs(Math.max(0, total - done) / rate)} left`);
	return parts.join(", ");
}

function midiUnavailable(reason) {
	const ua = navigator.userAgent;
	const safari = /Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
	const firefox = /Firefox\//.test(ua);
	let msg;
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
function midiTransport(input, output) {
	return {
		send: (bytes) => output.send(bytes),
		onMessage: (cb) => {
			const handler = (ev) => ev.data[0] === 0xf0 && cb(ev.data);
			input.addEventListener("midimessage", handler);
			return () => input.removeEventListener("midimessage", handler);
		},
	};
}

/** Port pairs named like the Deluge (an input and an output of the same name), the SysEx port (Port 3) first. */
function delugePairs(access) {
	const ins = [...access.inputs.values()];
	const outs = [...access.outputs.values()];
	return ins
		.filter((i) => /deluge/i.test(i.name) && outs.some((o) => o.name === i.name))
		.map((i) => ({ input: i, output: outs.find((o) => o.name === i.name), name: i.name }))
		.sort((a, b) => (a.name < b.name ? 1 : -1));
}

async function tryPair(input, output, timeoutMs) {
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

function watchClock(access) {
	// The Deluge sends MIDI clock while it plays, if clock out is on: a hint, not proof, that it's playing.
	for (const i of access.inputs.values())
		if (/deluge/i.test(i.name))
			i.addEventListener("midimessage", (ev) => {
				if (ev.data[0] === 0xf8 && device) device.lastClock = performance.now();
			});
}

async function connectDeluge() {
	if (!navigator.requestMIDIAccess) return midiUnavailable("none");
	status("Asking the browser for MIDI access (with SysEx)…");
	let access;
	try {
		access = await navigator.requestMIDIAccess({ sysex: true });
	} catch (e) {
		console.error(e);
		return midiUnavailable(e.name === "SecurityError" || e.name === "NotAllowedError" ? "denied" : "none");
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

function showPortPicker(access) {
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
		const fs = await tryPair(access.inputs.get($("port-in").value), access.outputs.get($("port-out").value), 2000);
		if (fs) {
			$("port-pick").hidden = true;
			connected(access, fs, access.inputs.get($("port-in").value).name);
		} else status("No answer on those ports. Is it the Deluge, and is its firmware recent enough (community 1.2 or later)?", true);
	};
}


function connected(access, fs, portName) {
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
		start: (bytes) => ((b0 = bytes), (t0 = performance.now())),
		rate: (bytes) => {
			const ms = performance.now() - t0;
			return ms > 500 && bytes > b0 ? ((bytes - b0) / ms) * 1000 : null;
		},
		since: (bytes) => bytes - b0,
	};
}

// The live status region gets one line per phase; the running numbers go to #progress-detail, which isn't announced.
const detail = (text) => ($("progress-detail").textContent = text);

async function checkSong(songPath) {
	originalsReplaced = false;
	$("replace-song").checked = $("replace-samples").checked = false; // a choice for one song only
	$("replace-options").open = false;
	status(`Checking ${songTitle(songPath)}…`);
	detail("");
	$("step-report").hidden = $("step-apply").hidden = true;
	let phase = null;
	const meter = phaseMeter();
	const stopBytes = pkg.onBytes?.((stats) => phase && showPhase(stats));
	const showPhase = (stats) => {
		const p = phase;
		detail(`${p.done + 1} of ${p.total} (${base(p.file)}): ${transferText(Math.min(meter.since(stats.bytes), p.bytesTotal), p.bytesTotal, meter.rate(stats.bytes))}`);
	};
	try {
		analysis = await analyze(pkg, songPath, {
			onProgress: (p) => {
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
	} catch (e) {
		console.error(e);
		progress($("progress"), null);
		detail("");
		status(`Couldn't check ${songTitle(songPath)}: ${e.message}`, true);
		return;
	} finally {
		stopBytes?.();
	}
	analysis.onCard = !!pkg.device;
	findings = runRules(analysis);
	selected = new Set(findings.filter((f) => f.kind === "fix" && f.defaultOn).map((f) => f.id));
	syncImplied();
	results = { zip: null, writes: [] };
	$("apply-status").textContent = "";
	detail("");
	const r = rateOf(pkg.stats ?? {});
	status(pkg.device ? `Read ${size(pkg.stats.bytes)} from the Deluge${r ? ` at about ${size(r)}/s` : ""}.` : "");
	$("h-report-song").textContent = ` in ${songTitle(songPath)}`;
	$("song-go").classList.remove("primary");
	renderReport();
	$("step-report").hidden = false;
	$("step-apply").hidden = false;
	renderApply();
	goTo("step-report");
}

const fixFindings = () => findings.filter((f) => f.kind === "fix");
const tickedFor = (path) => fixFindings().filter((x) => x.file === path && selected.has(x.id));

/** The current choice of fixes, to tell whether a result was made with it. */
// After a write that replaced originals, what this page read is out of date: another version would convert files that
// are converted already. Step 3 waits until the song is checked again (reset() clears this).
let originalsReplaced = false;

// The experimental "replace the originals" choice (step 3): off unless the musician ticks it, for each song checked.
const replaceChoice = () => ({ replaceSong: $("replace-song").checked, replaceSamples: $("replace-samples").checked });
const choiceKey = () => [...selected].sort().join("\n") + `\nreplace:${+$("replace-song").checked}${+$("replace-samples").checked}`;

/** Roughly how big a file comes out with its ticked fixes (the planner's rules: convertFile in planner.js). */
function estimateSize(f) {
	const fixes = tickedFor(f.path);
	if (!fixes.length) return f.size;
	const i = f.info;
	const op = {};
	for (const x of fixes) x.apply(op);
	const inBits = i.float ? 32 : i.bits;
	const bits = op.bits ?? (inBits <= 16 ? 16 : 24);
	const ch = op.mono && i.channels === 2 ? 1 : i.channels;
	const rate = op.rate ?? i.rate;
	return 128 + Math.round((i.frames * rate) / i.rate) * ch * (bits / 8);
}

// A format fix comes with any other fix on the same file: the converter always writes a standard WAV.
const impliedFormat = (f) => f.rule === "F-format" && fixFindings().some((x) => x.file === f.file && x.rule !== "F-format" && selected.has(x.id));
function syncImplied() {
	for (const f of fixFindings()) if (impliedFormat(f)) selected.add(f.id);
}

/** Everything that depends on the choice of fixes, redrawn after a change. */
function choiceChanged() {
	syncImplied();
	$("apply-status").textContent = "";
	renderVerdict();
	renderAdvice();
	renderSampleTable();
	renderApply();
}

function renderReport() {
	const errors = findings.filter((f) => f.kind === "error");
	const advice = findings.filter((f) => f.kind === "advice");
	const fixes = fixFindings();
	const sections = [h("div", { id: "verdict" })];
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
	if (pkg.device) sections.push(otherSongsOffer());
	sections.push(h("h3", {}, "Settings to look at on the Deluge"));
	sections.push(
		advice.length
			? [h("p", { class: "muted", id: "advice-intro" }), h("div", { id: "advice" })]
			: h("p", { class: "muted" }, "Nothing stands out."),
	);
	sections.push(samplesDetails());
	$("report").replaceChildren(...sections.flat().filter(Boolean));
	$("measure").replaceChildren(measureOnDeluge());
	renderVerdict();
	renderAdvice();
}

// Heaviest first: what costs every voice, then what costs per sound, then housekeeping.
const ADVICE_ORDER = ["A-timestretch", "A-clip-stretch", "A-unison", "A-poly", "A-arp-notes", "A-pitch-moves", "A-delay", "A-dx7", "A-grain", "A-drive", "A-filters", "A-reverb", "A-many-sounds", "A-unused-rows", "A-priority", "A-shared"];
/** Advice a ticked fix already takes care of. */
// an audio clip stretched only because its file isn't 44.1 kHz: the ticked rate fix takes care of it
const solved = (f) => f.rule === "A-clip-stretch" && f.onlyRate && selected.has(`F-rate:${f.file}`);
const stereoStill = (f) => f.stereoFile && !fixFindings().some((x) => x.file === f.stereoFile && x.rule.startsWith("F-mono") && selected.has(x.id));
const openAdvice = () => findings.filter((f) => f.kind === "advice" && !solved(f));

const silent = (f) => {
	const s = f.sound != null && voices()?.sounds.find((x) => x.index === f.sound);
	return !!s && (!s.playing || !s.peak);
};

/** The advice, one group per setting: [{rule, title, gist, why, items, silent}], heaviest first, fully solved last. */
function adviceGroups() {
	const groups = new Map();
	for (const f of findings.filter((x) => x.kind === "advice")) {
		if (!groups.has(f.rule)) groups.set(f.rule, { rule: f.rule, title: f.title, gist: f.gist, why: f.why, learnMore: f.learnMore, items: [], silent: 0 });
		// a sound with no notes in any clip costs no voices: "Kit rows with no notes" covers it
		if (silent(f)) groups.get(f.rule).silent++;
		else groups.get(f.rule).items.push(f);
	}
	for (const [k, g] of groups) if (!g.items.length) groups.delete(k);
	const rank = (g) => (g.items.every(solved) ? 100 : ADVICE_ORDER.indexOf(g.rule));
	return [...groups.values()].sort((x, y) => rank(x) - rank(y));
}
const openSettings = () => adviceGroups().filter((g) => !g.items.every(solved)).length;

// How many voices each sound plays, estimated from the song's notes (lib/load.js). It matched the Deluge's own count on
// real songs; what one voice costs varies too much by sound to rank by it yet, so the page shows counts, not labels.
function voices() {
	if (!analysis) return null;
	if (analysis.voices === undefined) {
		try {
			analysis.voices = estimateVoices(analysis);
		} catch (e) {
			console.error(e);
			analysis.voices = null;
		}
	}
	return analysis.voices;
}
const voiceCount = (v) => (v >= 10 ? String(Math.round(v)) : String(Math.round(v * 10) / 10));
function voicesOf(f) {
	const s = f.sound != null && voices()?.sounds.find((x) => x.index === f.sound);
	if (!s) return null;
	if (!s.playing || !s.peak) return "no notes";
	const arp = s.arp ? " + arpeggiator notes" : "";
	const v = (n) => `${n} ${n === 1 ? "voice" : "voices"}`;
	if (s.avg < 0.95) return `now and then, up to ${v(s.peak)}${arp}`;
	if (Math.round(s.avg) >= s.peak) return `${v(s.peak)} all the time${arp}`;
	return `about ${voiceCount(s.avg)}, up to ${v(s.peak)}${arp}`;
}

// A Deluge Community docs page with more on a card (rules.js `learnMore`), opened in a new tab.
const learnMore = (l) =>
	l ? h("p", { class: "learn-more" }, h("a", { href: l.url, target: "_blank", rel: "noopener" }, `Learn more: ${l.label}`), h("span", { class: "visually-hidden" }, " (opens in a new tab)")) : null;

const SHOW_CASES = 8; // a longer list folds the rest into "and N more"

// Which settings rows are open: the two heaviest at first, then whatever the musician opened or closed.
let adviceOpen = null;

function renderAdvice() {
	if (!$("advice")) return;
	const groups = adviceGroups();
	adviceOpen ??= new Set(groups.filter((g) => !g.items.every(solved)).slice(0, 2).map((g) => g.rule));
	$("advice-intro").textContent = openAdvice().length
		? "Change these in the song on the Deluge. Heaviest first: open one to see what to do."
		: "Nothing left to change: the ticked fixes take care of it.";
	const solvedTag = () => h("span", { class: "tag saves" }, "taken care of by the ticked 44.1 kHz fix");
	const caseItem = (f) =>
		h(
			"li",
			{ class: solved(f) ? "solved" : null },
			h("span", { class: "subject" }, f.subject),
			f.detail ? h("span", { class: "muted" }, `: ${f.detail}`) : null,
			voicesOf(f) ? h("span", { class: "muted" }, ` · ${voicesOf(f)}`) : null,
			stereoStill(f) ? h("span", { class: "muted" }, " (stereo sample: twice the work again, see the stereo fixes above)") : null,
			solved(f) ? [" ", solvedTag()] : null,
		);
	const names = (cases) => {
		const a = [...new Set(cases.map((f) => f.subject))];
		return a.length <= 3 ? a.join(", ") : `${a.slice(0, 2).join(", ")} and ${a.length - 2} more`;
	};
	$("advice").replaceChildren(
		h(
			"ul",
			{ class: "settings" },
			groups.map((g) => {
				const allSolved = g.items.every(solved);
				const cases = g.items.filter((f) => f.subject);
				const shown = cases.length > SHOW_CASES ? cases.slice(0, SHOW_CASES - 2) : cases;
				const rest = cases.slice(shown.length);
				const details = h(
					"details",
					{ open: !allSolved && adviceOpen.has(g.rule) },
					h(
						"summary",
						{},
						h("span", { class: "name" }, g.title),
						cases.length > 1 ? h("span", { class: "count" }, ` (${cases.length})`) : null,
						allSolved ? [" ", solvedTag()] : h("span", { class: "gist" }, cases.length ? ` — ${names(cases)}` : ` — ${g.gist}`),
					),
					allSolved
						? null
						: [
								h("p", {}, cases.length ? g.why : g.items.map((f) => f.message).join(" ")),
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
								g.silent ? h("p", { class: "muted" }, `Left out: ${plural(g.silent, "sound")} with no notes, which play nothing.`) : null,
								learnMore(g.learnMore),
							],
				);
				details.addEventListener("toggle", () => (details.open ? adviceOpen.add(g.rule) : adviceOpen.delete(g.rule)));
				return h("li", { class: `advice${allSolved ? " solved" : ""}` }, details);
			}),
		),
	);
}

/** What's still wrong once the ticked fixes are applied. */
function leftOver() {
	const fixes = fixFindings();
	const errors = findings.filter((f) => f.kind === "error");
	const restoreFor = (file) => fixes.find((f) => f.restores && f.file === file);
	return {
		missing: errors.filter((f) => f.rule === "E-missing").length,
		stuck: errors.filter((f) => f.rule === "E-unloadable" && !restoreFor(f.file)).length,
		unticked: errors.filter((f) => f.rule === "E-unloadable" && restoreFor(f.file) && !selected.has(restoreFor(f.file).id)).length,
	};
}

// The Deluge's own views measure the song while it plays; this page only reads the file. VOICE USAGE is in 1.3 and
// later (gui/menu_item/cpu/voice_usage.h, #5005). HIGH CPU INDICATOR (#1765) came in 1.1, but release 1.2 took it out
// of the DEFAULTS menu (d25572145e, on release/1.2 only; the 1.2 changelog calls it removed); 1.3 and main list it.
function measureOnDeluge() {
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
				voices()?.busiest?.avg
					? ` From its notes, this song's busiest section plays about ${voiceCount(voices().busiest.avg)} voices at a time, so expect a number near that.`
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

function renderVerdict() {
	const files = [...analysis.files.values()];
	const fixes = fixFindings();
	const ticked = fixes.filter((f) => selected.has(f.id));
	const restored = new Set(ticked.filter((f) => f.restores).map((f) => f.file));
	const lighter = new Set(ticked.filter((f) => !f.restores && !restored.has(f.file)).map((f) => f.file));
	const before = files.reduce((n, f) => n + f.size, 0);
	const after = files.reduce((n, f) => n + estimateSize(f), 0);
	const { missing, stuck, unticked } = leftOver();
	const advice = openSettings();
	const soundChanges = ticked.some((f) => f.changesSound);
	const it = (n) => (n === 1 ? "it" : "them");

	let headline;
	if (restored.size)
		headline = `${plural(restored.size, "sample")} won't play on the Deluge. The ticked fixes make ${it(restored.size)} play${
			lighter.size ? ` and make ${plural(lighter.size, "other sample")} lighter` : ""
		}.`;
	else if (lighter.size) headline = `The ticked fixes make ${plural(lighter.size, "sample")} lighter${soundChanges ? "" : " without changing the sound"}.`;
	else if (fixes.some((f) => f.defaultOn)) headline = "No fixes are ticked.";
	else if (missing || stuck) headline = "The samples that are here are in good shape, but some are missing or won't play.";
	else headline = advice ? "The samples are in good shape. The settings below are where the weight is." : "The samples are in good shape.";

	const bullets = [];
	if (soundChanges)
		bullets.push(
			h("li", { class: "warn" }, `You ticked ${ticked.filter((f) => f.changesSound).length === 1 ? "a fix that changes" : "fixes that change"} the sound: ${joinAnd([...new Set(ticked.filter((f) => f.changesSound).map((f) => f.changesSound))])}.`),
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
		const top = adviceGroups().filter((g) => !g.items.every(solved)).slice(0, 3).map((g) => g.title.toLowerCase());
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
	$("verdict").replaceChildren(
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

const SAVES = { CPU: "CPU", RAM: "memory", SD: "SD card reads" };
const joinAnd = (a) => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);
const fixOrder = (f) => (f.restores ? 0 : f.defaultOn ? 1 : 2);

/** The fixes, one box per sample, each fix a checkbox with a short label. */
function fixGroups(fixes) {
	const byFile = new Map();
	for (const f of fixes) {
		if (!byFile.has(f.file)) byFile.set(f.file, []);
		byFile.get(f.file).push(f);
	}
	const files = [...byFile.keys()].map((p) => analysis.files.get(p));
	const gain = (f) => f.size - estimateSize(f);
	files.sort((x, y) => byFile.get(y.path).some((f) => f.restores) - byFile.get(x.path).some((f) => f.restores) || gain(y) - gain(x));
	return files.map((file) => {
		const items = byFile.get(file.path).sort((x, y) => fixOrder(x) - fixOrder(y));
		const meta = h("div", { class: "group-meta" });
		const options = h("div", {});
		const render = (focusId) => {
			const est = estimateSize(file);
			const ticked = new Set(items.filter((f) => selected.has(f.id)).flatMap((f) => f.saves));
			const saves = Object.keys(SAVES).filter((k) => ticked.has(k));
			const users = [...file.users];
			const sizeText = !tickedFor(file.path).length
				? `${size(file.size)}, unchanged`
				: Math.abs(est - file.size) < file.size * 0.02
					? `${size(file.size)}, about the same size`
					: `${size(file.size)} → about ${size(est)}`;
			meta.replaceChildren(
				h("span", {}, users.length ? `Used by ${users.length <= 3 ? joinAnd(users) : `${users.slice(0, 2).join(", ")} and ${users.length - 2} more`}` : ""),
				h("span", { class: "size-change" }, sizeText),
				// said only when it isn't the usual "CPU, memory and SD card reads"
				...(saves.length && saves.length < 3 ? [h("span", { class: "saves-line" }, `Saves ${joinAnd(saves.map((x) => SAVES[x]))}, not ${joinAnd(Object.keys(SAVES).filter((k) => !saves.includes(k)).map((x) => SAVES[x]))}`)] : []),
			);
			options.replaceChildren(...items.map((f) => fixOption(f, render)));
			if (focusId) options.querySelector(`[data-id="${CSS.escape(focusId)}"]`)?.focus();
		};
		render();
		return h("fieldset", { class: `fix-group${items.some((f) => f.restores) ? " restores" : ""}` }, h("legend", {}, base(file.path)), meta, options);
	});
}

function fixOption(f, rerender) {
	const implied = impliedFormat(f);
	const tags = [];
	if (f.restores) tags.push(h("span", { class: "tag restores" }, "makes it play"));
	if (f.changesSound) tags.push(h("span", { class: "tag sound" }, f.changesSound));
	return h(
		"label",
		{ class: "fix-option" },
		h("input", {
			type: "checkbox",
			"data-id": f.id,
			checked: selected.has(f.id),
			disabled: implied,
			onchange: (ev) => {
				if (ev.target.checked) selected.add(f.id);
				else selected.delete(f.id);
				syncImplied();
				rerender(f.id);
				choiceChanged();
			},
		}),
		h("span", { class: "option-head" }, h("span", { class: "label" }, f.label ?? f.title), ...tags),
		implied ? h("span", { class: "detail" }, "Included: every fix above saves a standard WAV.") : null,
		f.message ? h("span", { class: "detail" }, f.message) : null,
	);
}

function whyDetails(fixes) {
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

function findingList(items, extra = () => null, cls = () => "") {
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
function otherSongsOffer() {
	const others = pkg.songs.filter((s) => s !== analysis.songPath);
	if (!others.length) return null;
	if (analysis.otherUsers) {
		const shared = findings.some((f) => f.rule === "A-shared");
		return h(
			"p",
			{ class: "muted", id: "others-result", tabindex: "-1" },
			shared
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
				const start = pkg.stats.bytes;
				const meter = phaseMeter();
				meter.start(start);
				const stop = pkg.onBytes((st) => (note.textContent = `Reading the other songs: ${transferText(st.bytes - start, bytes, meter.rate(st.bytes))}`));
				try {
					analysis.otherUsers = await otherSongUsers(pkg, analysis);
					const keep = selected;
					findings = runRules(analysis);
					selected = new Set([...keep].filter((id) => findings.some((f) => f.id === id)));
					renderReport();
					renderApply();
					$("others-result")?.focus();
				} catch (e) {
					console.error(e);
					note.textContent = `Couldn't read the other songs: ${e.message}`;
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

function describeChannels(f) {
	if (f.info.channels !== 2) return f.info.channels === 1 ? "mono" : `${f.info.channels} ch`;
	if (!f.stereo) return "stereo";
	if (f.stereo.identical) return "stereo (L = R)";
	if (f.stereo.auto === "LEFT") return "stereo (R silent)";
	if (f.stereo.auto === "RIGHT") return "stereo (L silent)";
	return f.stereo.safe ? "stereo (L ≈ R)" : "stereo";
}

function describeFormat(info) {
	if (info.container === "aiff") return "AIFF";
	if (info.container === "aifc") return "AIFF-C";
	if (!info.container) return "not audio";
	if (info.extensible) return info.float ? "WAV float (variant)" : "WAV (variant)";
	return info.float ? "WAV float" : "WAV";
}

function samplesDetails() {
	const a = analysis;
	const files = [...a.files.values()];
	const sampleBytes = files.reduce((n, f) => n + f.size, 0);
	const kitRows = a.sounds.filter((s) => s.inKit).length;
	const missing = findings.filter((f) => f.rule === "E-missing").length;
	const stat = (label, value, ...more) => h("div", {}, h("dt", {}, label), h("dd", {}, value), ...more.map((m) => h("div", { class: "sub" }, m)));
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

function renderSampleTable() {
	if ($("sample-table")) $("sample-table").replaceChildren(sampleTable([...analysis.files.values()]));
}

function sampleTable(files) {
	const notesFor = (f) =>
		findings
			.filter((x) => x.file === f.path && x.kind !== "advice")
			.map((x) => (x.kind === "fix" && !selected.has(x.id) ? `${x.label ?? x.title} (not ticked)` : (x.label ?? x.title)));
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
	const th = (text, cls) => h("th", { scope: "col", class: cls }, text);
	return h(
		"div",
		{ class: "table-wrap", tabindex: "0", role: "region", "aria-label": "Samples" },
		h("table", {}, h("thead", {}, h("tr", {}, th("File"), th("Format"), th("Size", "num"), th("Used by"), th("Notes"))), h("tbody", {}, rows)),
	);
}

// ---- step 3: apply ----

// What step 3 has made: the zip (one at a time) and every write, each with the choice of fixes it was made with.
let results = { zip: null, writes: [] }; // zip: {key, song}; writes: [{key, song, files}]
let usedSongs = new Set(); // lower-case song paths this session wrote or zipped, so the next name is really free
let busy = false; // a zip is being built or a write is running: the fixes can't change meanwhile

/** "zip" or "write" when the latest result matches the current choice of fixes. */
function currentResult() {
	if (!analysis) return null;
	const k = choiceKey();
	if (pkg?.device && results.writes.at(-1)?.key === k) return "write";
	if (results.zip?.key === k) return "zip";
	return null;
}

/** The name the next optimized song gets (the planner's rule), as a title. */
function nextSongTitle() {
	if ($("replace-song").checked) return songTitle(analysis.songPath);
	const taken = new Set([...pkg.paths.map((p) => p.toLowerCase()), ...usedSongs]);
	return songTitle(optSongName(analysis.songPath, pkg.device ? taken : new Set()));
}

function setBusy(on) {
	busy = on;
	renderApply();
	// nothing that leaves or replaces this song while a zip builds or a write runs: a write cut short leaves a .TMP
	for (const el of [$("restart"), $("change-source"), $("song-go"), $("song-select"), $("another-song"), ...document.querySelectorAll(".verdict button")])
		el.disabled = on;
}

window.addEventListener("beforeunload", (ev) => {
	if (busy && device) ev.preventDefault(); // a write in progress: the browser asks before leaving
});

function renderApply() {
	if (!analysis) return;
	const n = fixFindings().filter((f) => selected.has(f.id)).length;
	const k = choiceKey();
	const lastWrite = results.writes.at(-1);
	const writeCurrent = lastWrite?.key === k;
	const zipCurrent = results.zip?.key === k;
	const next = `“${nextSongTitle()}”`;
	const ticked = `${plural(n, "fix", "fixes")} ticked.`;
	let note;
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
	const { replaceSong, replaceSamples } = replaceChoice();
	if (n && (replaceSong || replaceSamples) && !writeCurrent)
		note = `${ticked} ${pkg.device ? "Writing replaces" : "The zip's files replace, once copied to the card,"} ${joinAnd(
			[replaceSong && `the song ${next}`, replaceSamples && "the original samples it converts"].filter(Boolean),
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
	if ($("fixes")) $("fixes").disabled = busy;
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
	const latest = [results.zip, results.writes.at(-1)].filter(Boolean).sort((x, y) => y.at - x.at)[0];
	$("apply-left").textContent = latest?.left ?? "";
	$("another-song").hidden = !(pkg.songs.length > 1);
}

/** The experimental replace options' names and warnings, as of the current ticks. */
function renderReplace() {
	$("replace-song-name").textContent = songTitle(analysis.songPath);
	const { replaceSong, replaceSamples } = replaceChoice();
	const warn = [];
	if (replaceSamples) {
		const ticked = fixFindings().filter((f) => selected.has(f.id) && /\.wav$/i.test(f.file));
		const resampled = [...new Set(ticked.filter((f) => f.rule === "F-rate").map((f) => f.file))];
		const changed = [...new Set(ticked.filter((f) => f.changesSound).map((f) => f.file))];
		warn.push("Every song, kit and synth that uses a replaced sample gets the converted one.");
		if (resampled.length)
			warn.push(
				`${plural(resampled.length, "sample")} also ${resampled.length === 1 ? "gets" : "get"} a new sample rate: everywhere but in this song, ${resampled.length === 1 ? "its" : "their"} start, end and loop points will be off.${
					replaceSong ? "" : " That includes your original song: replace it too, or use the new one."
				}`,
			);
		if (changed.length) warn.push(`${plural(changed.length, "ticked fix", "ticked fixes")} change${changed.length === 1 ? "s" : ""} the sound, for everything that uses ${changed.length === 1 ? "that sample" : "those samples"}.`);
		const others = new Set(ticked.flatMap((f) => [...(analysis.otherUsers?.get(f.file) || [])]));
		if (others.size) warn.push(`Other songs that use them: ${joinAnd([...others].map(songTitle))}.`);
		else if (pkg.device && !analysis.otherUsers) warn.push("“Check the other songs” above shows which other songs use them.");
	}
	if (replaceSong && pkg.device) warn.push("Load another song on the Deluge before you write: replacing the song that's loaded can confuse it.");
	$("replace-warnings").replaceChildren(...warn.map((w) => h("li", {}, w)));
	$("replace-options").classList.toggle("on", replaceSong || replaceSamples);
}

/** "Still to sort out: …" for step 3's result, or nothing. */
function leftOverText() {
	const { missing, stuck, unticked } = leftOver();
	const parts = [];
	if (missing) parts.push(`${plural(missing, "sample")} missing`);
	if (stuck + unticked) parts.push(`${plural(stuck + unticked, "sample")} the Deluge can't play`);
	const n = missing + stuck + unticked;
	return parts.length
		? `Still to sort out on the Deluge: ${joinAnd(parts)} (see Problems above). ${n === 1 ? "That sound stays" : "Those sounds stay"} silent until then.`
		: "";
}

/** buildOptimized with progress; over USB the status shows the bytes read. */
async function optimize(opts = {}) {
	const start = pkg.stats?.bytes ?? 0;
	const show = (p) => {
		let text = `Working on ${base(p.file)} (${p.done + 1} of ${p.total})`;
		if (pkg.device && pkg.stats.bytes > start) text += `, ${size(pkg.stats.bytes - start)} read from the Deluge`;
		$("apply-status").textContent = text;
	};
	let last = null;
	const stop = pkg.onBytes?.(() => last && show(last));
	try {
		return await buildOptimized(pkg, analysis, findings, selected, {
			reserved: pkg.device ? usedSongs : new Set(),
			...replaceChoice(),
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
	setBusy(true);
	const key = choiceKey();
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
		$("apply-status").textContent = `Something went wrong: ${e.message}`;
	} finally {
		progress($("apply-progress"), null);
		setBusy(false);
	}
});

// ---- step 3b: write back to the Deluge ----

function confirmWrite(plan) {
	const total = plan.files.reduce((n, f) => n + f.data.length, 0);
	const r = rateOf(pkg.stats);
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
	setBusy(true);
	const key = choiceKey();
	let focusTo = null;
	try {
		const out = await optimize({ includeUnchanged: false });
		const plan = writePlan(pkg, out);
		progress($("apply-progress"), null);
		$("apply-status").textContent = "";
		if (!(await confirmWrite(plan))) {
			$("apply-status").textContent = results.writes.length
				? `Nothing written this time. ${results.writes.at(-1).song}, written before, is still on the card.`
				: "Nothing written.";
			focusTo = $("write-device");
			return;
		}
		$("device-result").hidden = true; // back (with this write added) when it ends
		const t0 = performance.now();
		const { written, leftovers } = await writeToDevice(device.fs, plan, {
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
		let msg = `Something went wrong: ${e.message}`;
		if (e.written) msg += e.written.length ? ` Written before it stopped (whole, under their real names): ${e.written.join(", ")}.` : " Nothing was written.";
		if (e.tempFile) msg += e.cleanedUp ? ` The unfinished ${base(e.tempFile)} was deleted.` : ` Couldn't delete the unfinished ${e.tempFile}: delete it on a computer.`;
		$("apply-status").textContent = msg;
		focusTo = $("write-device");
	} finally {
		progress($("apply-progress"), null);
		detailApply("");
		setBusy(false);
		// the dialog hands focus back to the button, which was disabled meanwhile: put it somewhere useful
		(focusTo?.disabled ? $("apply-note") : focusTo)?.focus();
	}
});

const detailApply = (text) => ($("apply-detail").textContent = text);

function reset() {
	originalsReplaced = false;
	$("replace-song").checked = $("replace-samples").checked = false;
	$("replace-options").open = false;
	adviceOpen = null;
	pkg = analysis = null;
	$("song-go").classList.add("primary");
	findings = [];
	selected = new Set();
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
