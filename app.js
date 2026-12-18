// The page: drop -> report -> apply -> download. All the logic is in lib/ (no DOM there).

import { readZip, writeZip } from "./lib/zip.js";
import { packageFromFiles } from "./lib/package.js";
import { analyze } from "./lib/analyze.js";
import { runRules } from "./lib/rules.js";
import { buildOptimized } from "./lib/planner.js";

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

// ---- step 2: report ----

async function checkSong(songPath) {
	status(`Checking ${songPath}…`);
	try {
		analysis = await analyze(pkg, songPath, {
			onProgress: (p) => {
				progress($("progress"), p.file ? p : null);
				if (p.file) status(`Checking samples: ${p.done + 1} of ${p.total} (${base(p.file)})`);
			},
		});
	} catch (e) {
		console.error(e);
		progress($("progress"), null);
		status(`Couldn't check ${songPath}: ${e.message}`, true);
		return;
	}
	findings = runRules(analysis);
	selected = new Set(findings.filter((f) => f.kind === "fix" && f.defaultOn).map((f) => f.id));
	status(`Checked ${songPath}.`);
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
	$("apply-note").textContent = n
		? `${n} fix${n > 1 ? "es" : ""} ticked. You get a zip with a new song (the original stays as it is) and the samples it uses.`
		: "No fixes ticked. You can still download the package: it repacks the song and its samples (useful if some were found in a collected-media folder).";
	$("result").hidden = true;
}

$("apply").addEventListener("click", async () => {
	$("apply").disabled = true;
	$("result").hidden = true;
	try {
		const out = await buildOptimized(pkg, analysis, findings, selected, {
			onProgress: (p) => {
				progress($("apply-progress"), p.file ? p : null);
				if (p.file) $("apply-status").textContent = `Working: ${p.done + 1} of ${p.total} (${base(p.file)})`;
			},
		});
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

function reset() {
	pkg = analysis = null;
	findings = [];
	selected = new Set();
	$("song-pick").hidden = true;
	$("step-report").hidden = true;
	$("step-apply").hidden = true;
	$("result").hidden = true;
	$("apply-status").textContent = "";
	status("");
}

$("restart").addEventListener("click", () => {
	reset();
	window.scrollTo({ top: 0 });
});
