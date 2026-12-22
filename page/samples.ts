// Step 2's "All samples and numbers": the song's numbers (sounds, clips, sample size before and after the ticked
// fixes, against the Deluge's sample memory) and the table of every sample with its format and what the checks say
// about it.

import { AUDIO_RAM } from "../lib/verdict.ts";
import { base, plural, size } from "../lib/words.ts";
import type { AnalysisFile, AudioInfo, Finding } from "../lib/types.ts";
import { $, h } from "./dom.ts";
import type { Child } from "./dom.ts";
import { checked } from "./state.ts";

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

export function samplesDetails(): HTMLDetailsElement {
	const session = checked();
	const a = session.analysis;
	const files = [...a.files.values()];
	const kitRows = a.sounds.filter((s) => s.inKit).length;
	const { missing } = session.summary().left;
	const stat = (label: string, value: string, ...more: Child[]) => h("div", {}, h("dt", {}, label), h("dd", {}, value), ...more.map((m) => h("div", { class: "sub" }, m)));
	const stats = h(
		"dl",
		{ class: "stats" },
		stat("Sounds", `${a.sounds.length}`, `${plural(a.sounds.length - kitRows, "synth")}, ${plural(kitRows, "kit row")}`),
		stat("Audio clips", `${a.audioClips.filter((c) => c.path).length}`),
		stat("Samples", `${files.length}`, missing ? `plus ${missing} missing` : "none missing"),
		h("div", { id: "sample-size" }),
	);
	const details = h("details", { class: "table" }, h("summary", {}, `All samples and numbers (${files.length})`), stats, h("div", { id: "sample-table" }));
	queueMicrotask(() => {
		renderSampleSize();
		renderSampleTable();
	});
	return details;
}

/** The samples' size together, before and after the ticked fixes, each against the Deluge's sample memory. */
export function renderSampleSize(): void {
	const el = $("sample-size");
	if (!el) return;
	const session = checked();
	const { before, after, ticked } = session.summary();
	if (!before) {
		el.replaceChildren(h("dt", {}, "Sample size"), h("dd", {}, "none"));
		return;
	}
	const line = (when: string, text: string, bytes: number) =>
		h(
			"dd",
			{},
			h("span", { class: "sub" }, when),
			text,
			h("meter", { min: 0, max: AUDIO_RAM, high: AUDIO_RAM * 0.75, optimum: 0, value: Math.min(bytes, AUDIO_RAM), "aria-label": `${when}: share of the Deluge's sample memory` }),
		);
	el.replaceChildren(
		h("dt", {}, "Sample size"),
		line("Before", size(before), before),
		line(ticked.length ? "After the ticked fixes" : session.fixes.length ? "After (no fixes ticked)" : "After (nothing to fix)", ticked.length ? `about ${size(after)}` : size(after), after),
		h("dd", { class: "sub" }, `The Deluge has ${size(AUDIO_RAM)} for samples.`),
	);
}

export function renderSampleTable(): void {
	const table = $("sample-table");
	const files = [...checked().analysis.files.values()];
	if (table) table.replaceChildren(...(files.length ? [sampleTable(files)] : []));
}

// A finding's short text: a fix's label, else its title.
const labelOf = (x: Finding) => (x.kind === "fix" ? x.label : undefined) ?? x.title;

function sampleTable(files: AnalysisFile[]): HTMLDivElement {
	const session = checked();
	const notesFor = (f: AnalysisFile) =>
		session.findings.filter((x) => x.file === f.path && x.kind !== "advice").map((x) => (x.kind === "fix" && !session.isTicked(x.id) ? `${labelOf(x)} (not ticked)` : labelOf(x)));
	const rows = files
		.sort((x, y) => (x.path < y.path ? -1 : 1))
		.map((f) => {
			const i = f.info;
			const notes = notesFor(f);
			if (f.wavetable) notes.unshift("wavetable (left as is)");
			const viaFallback = f.refs.some((r) => r.viaFallback);
			const folder = f.path.slice(0, f.path.lastIndexOf("/") + 1);
			const format = [describeFormat(i), i.rate ? `${i.rate / 1000} kHz` : null, i.bits ? (i.float ? "32-bit float" : `${i.bits}-bit`) : null, describeChannels(f)].filter(Boolean);
			return h(
				"tr",
				{},
				h(
					"td",
					{ class: "path" },
					h("span", { class: "filename" }, base(f.path)),
					// a break opportunity after each slash, so long folders wrap between names, not inside them
					h(
						"div",
						{ class: "folder muted" },
						folder.split("/").flatMap((part, k, all) => (k < all.length - 1 ? [`${part}/`, h("wbr")] : [])),
					),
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
