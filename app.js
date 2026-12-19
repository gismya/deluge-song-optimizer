// The page: drop -> report -> apply -> download. All the logic is in lib/ (no DOM there).

import { readZip, writeZip } from "./lib/zip.js";
import { packageFromFiles, packageFromDevice } from "./lib/package.js";
import { analyze, otherSongUsers } from "./lib/analyze.js";
import { runRules } from "./lib/rules.js";
import { buildOptimized } from "./lib/planner.js";
import { SysexFs } from "./lib/sysexfs.js";
import { writePlan, writeToDevice, touchedFolders } from "./lib/writeback.js";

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
	for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
	return el;
}

let device = null; // {fs, portName, inputs, lastClock}

const mib = (n) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 2 : 1)} MiB`;
const kib = (n) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KiB` : mib(n));
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const base = (p) => p.slice(p.lastIndexOf("/") + 1);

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

// ---- step 1: input ----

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

async function loadPackage(make) {
	reset();
	try {
		pkg = await make();
		if (!pkg.songs.length) {
			status("No song found. The package needs a SONGS folder with the song's .XML file in it.", true);
			return;
		}
		if (pkg.songs.length === 1) return checkSong(pkg.songs[0]);
		const sel = $("song-select");
		sel.replaceChildren(...pkg.songs.map((s) => h("option", { value: s }, s)));
		$("song-pick").hidden = false;
		status(`Found ${pkg.songs.length} songs.`);
	} catch (e) {
		console.error(e);
		status(`Couldn't read that: ${e.message}`, true);
	}
}

$("pick-zip").addEventListener("change", (ev) => {
	const f = ev.target.files[0];
	if (f) loadPackage(() => fromZipFile(f));
	ev.target.value = "";
});

$("pick-folder").addEventListener("change", (ev) => {
	const files = [...ev.target.files];
	if (files.length) loadPackage(async () => packageFromFiles(files.map((f) => fileEntry(f, f.webkitRelativePath || f.name))));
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
		loadPackage(() => fromZipFile(files[0]));
	} else if (entries.length) {
		loadPackage(async () => {
			status("Reading the folder…");
			const out = [];
			for (const e of entries) await walkEntry(e, out);
			return packageFromFiles(out);
		});
	}
});

$("song-go").addEventListener("click", () => checkSong($("song-select").value));

// ---- step 1b: a Deluge over USB (Web MIDI SysEx) ----

const secs = (s) => (s < 1 ? "under a second" : s < 90 ? `about ${Math.round(s)} s` : `about ${Math.round(s / 60)} min`);
const rateOf = (stats) => (stats.ms > 200 ? (stats.bytes / stats.ms) * 1000 : null);

/** "1.2 of 4.5 MiB, 190 KiB/s, about 17 s left" for a transfer that has moved done of total bytes. */
function transferText(done, total, rate) {
	const parts = [`${kib(done)} of ${kib(total)}`];
	if (rate) parts.push(`${kib(rate)}/s`, `${secs(Math.max(0, total - done) / rate)} left`);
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
	loadPackage(async () => {
		status(`Connected to the Deluge (${portName}). Reading the song list…`);
		return packageFromDevice(fs);
	});
}

$("pick-device").addEventListener("click", () => connectDeluge());

// ---- step 2: report ----

async function checkSong(songPath) {
	status(`Checking ${songPath}…`);
	let phase = null;
	let phaseStart = 0;
	const stopBytes = pkg.onBytes?.((stats) => phase && showPhase(stats));
	const showPhase = (stats) => {
		const p = phase;
		const what = p.phase === "audio" ? "Reading stereo samples to compare their channels" : "Reading sample headers";
		const bytes = transferText(Math.min(stats.bytes - phaseStart, p.bytesTotal), p.bytesTotal, rateOf(stats));
		status(`${what}: ${p.done + 1} of ${p.total} (${base(p.file)}), ${bytes}`);
	};
	try {
		analysis = await analyze(pkg, songPath, {
			onProgress: (p) => {
				progress($("progress"), p.file ? p : null);
				if (!p.file) return (phase = null);
				if (pkg.device) {
					if (p.phase !== phase?.phase) phaseStart = pkg.stats.bytes;
					phase = p;
					showPhase(pkg.stats);
				} else status(`Checking samples: ${p.done + 1} of ${p.total} (${base(p.file)})`);
			},
		});
	} catch (e) {
		console.error(e);
		progress($("progress"), null);
		status(`Couldn't check ${songPath}: ${e.message}`, true);
		return;
	} finally {
		stopBytes?.();
	}
	findings = runRules(analysis);
	selected = new Set(findings.filter((f) => f.kind === "fix" && f.defaultOn).map((f) => f.id));
	const r = rateOf(pkg.stats ?? {});
	status(`Checked ${songPath}.${pkg.device ? ` Read ${kib(pkg.stats.bytes)} from the Deluge${r ? ` at ${kib(r)}/s` : ""}.` : ""}`);
	renderReport();
	$("step-report").hidden = false;
	$("step-apply").hidden = false;
	updateApply();
}

function renderReport() {
	const a = analysis;
	const files = [...a.files.values()];
	const sampleBytes = files.reduce((n, f) => n + f.size, 0);
	const errors = findings.filter((f) => f.kind === "error");
	const fixes = findings.filter((f) => f.kind === "fix");
	const advice = findings.filter((f) => f.kind === "advice");
	const kitRows = a.sounds.filter((s) => s.inKit).length;

	const stats = h(
		"dl",
		{ class: "stats" },
		stat("Sounds", `${a.sounds.length}`, `${plural(a.sounds.length - kitRows, "synth")}, ${plural(kitRows, "kit row")}`),
		stat("Audio clips", `${a.audioClips.filter((c) => c.path).length}`),
		stat("Samples", `${files.length}`, errors.length ? `${errors.length} problem${errors.length > 1 ? "s" : ""}` : "all load"),
		stat(
			"Sample size",
			mib(sampleBytes),
			h("meter", { min: 0, max: AUDIO_RAM, high: AUDIO_RAM * 0.75, optimum: 0, value: Math.min(sampleBytes, AUDIO_RAM) }),
			`of about ${mib(AUDIO_RAM)} audio RAM`,
		),
	);

	const sections = [h("h3", {}, "Summary"), stats];
	if (sampleBytes > AUDIO_RAM)
		sections.push(
			h(
				"p",
				{ class: "bad" },
				"The samples are bigger than the Deluge's audio RAM. It streams from the SD card, but long samples playing at once will cut out.",
			),
		);
	if (errors.length) sections.push(h("h3", {}, "Problems"), list(errors));
	if (pkg.device && !a.otherUsers) sections.push(otherSongsOffer());
	sections.push(
		h("h3", {}, "Fixes this page can make"),
		fixes.length
			? [h("p", { class: "muted" }, "Ticked fixes don't change how the song sounds (or only inaudibly). Tick or untick as you like."), list(fixes)]
			: h("p", { class: "muted" }, "Nothing to fix in the samples."),
		h("h3", {}, "Things to change on the Deluge"),
		advice.length ? list(advice) : h("p", { class: "muted" }, "Nothing else stands out."),
		h("h3", {}, "Samples"),
		sampleTable(files),
	);
	$("report").replaceChildren(...sections.flat());
}

// Which other songs on the card use these samples: it reads each other song whole, so the page asks first.
function otherSongsOffer() {
	const others = pkg.songs.filter((s) => s !== analysis.songPath);
	if (!others.length) return null;
	const bytes = others.reduce((n, s) => n + (pkg.get(s)?.size ?? 0), 0);
	const r = rateOf(pkg.stats);
	const btn = h(
		"button",
		{
			onclick: async () => {
				btn.disabled = true;
				const start = pkg.stats.bytes;
				const stop = pkg.onBytes((st) => (note.textContent = `Reading the other songs: ${transferText(st.bytes - start, bytes, rateOf(st))}`));
				try {
					analysis.otherUsers = await otherSongUsers(pkg, analysis);
					const keep = selected;
					findings = runRules(analysis);
					selected = new Set([...keep].filter((id) => findings.some((f) => f.id === id)));
					renderReport();
					updateApply();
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
	const note = h(
		"span",
		{ class: "muted" },
		` Finds other songs on the card that use these samples. Reads ${plural(others.length, "song")} (${kib(bytes)}${r ? `, ${secs(bytes / r)}` : ""}).`,
	);
	return h("p", {}, btn, note);
}

function stat(label, value, ...more) {
	return h("div", {}, h("dt", {}, label), h("dd", {}, value), ...more.map((m) => h("div", { class: "muted" }, m)));
}

function list(items) {
	return h(
		"ul",
		{ class: "findings" },
		items.map((f) => {
			const id = `f-${f.id.replace(/[^a-z0-9]/gi, "_")}`;
			const text = h(
				"div",
				{},
				h("label", { for: f.kind === "fix" ? id : null }, h("span", { class: "title" }, f.title)),
				...(f.saves || []).map((s) => h("span", { class: "tag saves" }, `saves ${s}`)),
				f.kind === "fix" ? h("span", { class: f.changesSound ? "tag sound" : "tag" }, f.changesSound ? "changes the sound" : "no audible change") : null,
				h("div", {}, f.message),
				f.changesSound ? h("div", { class: "muted" }, f.changesSound) : null,
				h("div", { class: "cite" }, `Firmware: ${f.cite}`),
			);
			if (f.kind !== "fix") return h("li", { class: f.kind }, text);
			const box = h("input", {
				type: "checkbox",
				id,
				checked: selected.has(f.id),
				onchange: (ev) => {
					if (ev.target.checked) selected.add(f.id);
					else selected.delete(f.id);
					updateApply();
				},
			});
			return h("li", { class: "fix" }, box, text);
		}),
	);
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
	if (info.extensible) return info.float ? "WAV float (extensible)" : "WAV (extensible)";
	return info.float ? "WAV float" : "WAV";
}

function sampleTable(files) {
	const flagsFor = (f) => findings.filter((x) => x.file === f.path && x.kind !== "advice").map((x) => x.title);
	const rows = files
		.sort((x, y) => (x.path < y.path ? -1 : 1))
		.map((f) => {
			const i = f.info;
			const sd = i.rate * i.channels * Math.ceil(i.bits / 8);
			const flags = flagsFor(f);
			if (f.wavetable) flags.unshift("wavetable (left as is)");
			const viaFallback = f.refs.some((r) => r.viaFallback);
			return h(
				"tr",
				{},
				h("td", { class: "path" }, f.path, viaFallback ? h("div", { class: "muted" }, "found in the song's collected-media folder") : null),
				h("td", {}, describeFormat(i)),
				h("td", { class: "num" }, i.rate ? `${i.rate / 1000} kHz` : "–"),
				h("td", { class: "num" }, i.bits ? `${i.float ? "32f" : i.bits}` : "–"),
				h("td", {}, describeChannels(f)),
				h("td", { class: "num" }, kib(f.size)),
				h("td", { class: "num" }, sd ? `${Math.round(sd / 1024)} KiB/s` : "–"),
				h("td", {}, [...f.users].join(", ")),
				h("td", { class: f.problems.length ? "bad" : "" }, flags.join("; ")),
			);
		});
	return h(
		"div",
		{ class: "table-wrap" },
		h(
			"table",
			{},
			h(
				"thead",
				{},
				h(
					"tr",
					{},
					h("th", {}, "File"),
					h("th", {}, "Format"),
					h("th", { class: "num" }, "Rate"),
					h("th", { class: "num" }, "Bits"),
					h("th", {}, "Channels"),
					h("th", { class: "num" }, "Size"),
					h("th", { class: "num", title: "SD read rate for one voice playing it at its own pitch" }, "SD / voice"),
					h("th", {}, "Used by"),
					h("th", {}, "Flags"),
				),
			),
			h("tbody", {}, rows),
		),
	);
}

// ---- step 3: apply ----

function updateApply() {
	const n = findings.filter((f) => f.kind === "fix" && selected.has(f.id)).length;
	const ticked = `${n} fix${n > 1 ? "es" : ""} ticked.`;
	if (pkg?.device)
		$("apply-note").textContent = n
			? `${ticked} "Write to the Deluge" puts a new song and the converted samples on its card, next to the originals. Nothing on the card is replaced.`
			: "No fixes ticked. Writing to the Deluge would only add a copy of the song.";
	else
		$("apply-note").textContent = n
			? `${ticked} You get a zip with a new song (the original stays as it is) and the samples it uses.`
			: "No fixes ticked. You can still download the package: it repacks the song and its samples (useful if some were found in a collected-media folder).";
	$("apply").textContent = pkg?.device ? "Download a zip instead" : "Apply the ticked fixes";
	$("apply").classList.toggle("primary", !pkg?.device);
	$("write-device").hidden = !pkg?.device;
	$("result").hidden = true;
	$("device-result").hidden = true;
}

/** buildOptimized with progress; over USB the status shows the bytes read and the time left. */
async function optimize(opts = {}) {
	const start = pkg.stats?.bytes ?? 0;
	// what this run reads from the card: each file it converts (or, for a zip, every file), less what's already read
	const show = (p) => {
		let text = `Working: ${p.done + 1} of ${p.total} (${base(p.file)})`;
		if (pkg.device && pkg.stats.bytes > start) text += `, ${kib(pkg.stats.bytes - start)} read from the Deluge`;
		$("apply-status").textContent = text;
	};
	let last = null;
	const stop = pkg.onBytes?.(() => last && show(last));
	try {
		return await buildOptimized(pkg, analysis, findings, selected, {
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
	$("apply").disabled = true;
	$("result").hidden = true;
	try {
		const out = await optimize();
		$("apply-status").textContent = "Packing the zip…";
		await new Promise((r) => setTimeout(r, 0));
		const zip = writeZip(out.entries);
		if (downloadUrl) URL.revokeObjectURL(downloadUrl);
		downloadUrl = URL.createObjectURL(new Blob([zip], { type: "application/zip" }));
		const a = $("download");
		a.href = downloadUrl;
		a.download = `${base(out.songName).replace(/\.xml$/i, "")}.zip`;
		a.textContent = `Download your optimized song (${mib(zip.length)})`;
		$("notes").textContent = out.notes;
		$("result").hidden = false;
		$("apply-status").textContent = `Done: ${out.songName}, ${out.changes.filter((c) => c.from !== c.to).length} sample(s) converted.`;
	} catch (e) {
		console.error(e);
		$("apply-status").textContent = `Something went wrong: ${e.message}`;
	} finally {
		progress($("apply-progress"), null);
		$("apply").disabled = false;
	}
});

// ---- step 3b: write back to the Deluge ----

function confirmWrite(plan) {
	const total = plan.files.reduce((n, f) => n + f.data.length, 0);
	const r = rateOf(pkg.stats);
	$("confirm-files").replaceChildren(
		...plan.files.map((f) => h("li", {}, h("code", {}, f.path), ` (${kib(f.data.length)})`)),
		...plan.reused.map((p) => h("li", { class: "muted" }, h("code", {}, p), " is already on the card with the same audio: not written again")),
	);
	$("confirm-total").textContent = `${plural(plan.files.length, "file")}, ${kib(total)}${r ? `, ${secs(total / r)} at the read speed so far` : ""}.`;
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
	$("write-device").disabled = $("apply").disabled = true;
	$("device-result").hidden = true;
	try {
		const out = await optimize({ includeUnchanged: false });
		const plan = writePlan(pkg, out);
		progress($("apply-progress"), null);
		$("apply-status").textContent = "";
		if (!(await confirmWrite(plan))) {
			$("apply-status").textContent = "Nothing written.";
			return;
		}
		const t0 = performance.now();
		const { written } = await writeToDevice(device.fs, plan, {
			onProgress: (p) => {
				progress($("apply-progress"), { done: p.done, total: p.total });
				const s = (performance.now() - t0) / 1000;
				$("apply-status").textContent = `Writing ${p.index + 1} of ${p.count} (${base(p.file)}): ${transferText(p.done, p.total, s > 0.3 ? p.done / s : null)}`;
			},
		});
		for (const d of touchedFolders(plan)) pkg.forget(d);
		await Promise.all(touchedFolders(plan).map((d) => pkg.listDir(d)));
		const secsTaken = (performance.now() - t0) / 1000;
		const bytes = plan.files.reduce((n, f) => n + f.data.length, 0);
		const songName = base(out.songName).replace(/\.xml$/i, "");
		$("apply-status").textContent = `Wrote ${plural(written.length, "file")} (${kib(bytes)}) in ${secsTaken.toFixed(1)} s.`;
		$("device-song").textContent = songName;
		$("device-files").replaceChildren(...written.map((p) => h("li", {}, h("code", {}, p))));
		$("device-result").hidden = false;
	} catch (e) {
		console.error(e);
		let msg = `Something went wrong: ${e.message}`;
		if (e.written) msg += e.written.length ? ` Written before it stopped (whole, under their real names): ${e.written.join(", ")}.` : " Nothing was written.";
		if (e.tempFile) msg += e.cleanedUp ? ` The unfinished ${base(e.tempFile)} was deleted.` : ` Couldn't delete the unfinished ${e.tempFile}: delete it on a computer.`;
		$("apply-status").textContent = msg;
	} finally {
		progress($("apply-progress"), null);
		$("write-device").disabled = $("apply").disabled = false;
	}
});

function reset() {
	pkg = analysis = null;
	findings = [];
	selected = new Set();
	$("song-pick").hidden = true;
	$("step-report").hidden = true;
	$("step-apply").hidden = true;
	$("result").hidden = true;
	$("device-result").hidden = true;
	$("port-pick").hidden = true;
	$("apply-status").textContent = "";
	status("");
}

$("restart").addEventListener("click", () => {
	reset();
	window.scrollTo({ top: 0 });
});
