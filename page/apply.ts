// Step 3 as it shows: the buttons, results and notes (renderApply), the replace options' names and warnings, the busy
// state while a zip builds or a write runs (setBusy), and building the package with progress (optimize), which the zip
// and the write both use.

import { base, joinAnd, plural, size, songTitle } from "../lib/words.ts";
import type { BuildOptions, BuildProgress } from "../lib/planner.ts";
import type { Optimized } from "../lib/types.ts";
import { $, h, progress } from "./dom.ts";
import { checked, opened, state, words } from "./state.ts";

export function setBusy(on: boolean): void {
	state.busy = on;
	renderApply();
	// nothing that leaves or replaces this song while a zip builds or a write runs: a write cut short leaves a .TMP
	for (const el of [$("restart"), $("change-source"), $("song-go"), $("song-select"), $("another-song"), ...document.querySelectorAll<HTMLButtonElement>(".verdict button")])
		el.disabled = on;
}

export function renderApply(): void {
	if (!state.session) return;
	const pkg = opened();
	const n = state.session.summary().ticked.length;
	const k = state.session.key();
	const lastWrite = state.results.writes.at(-1);
	const writeCurrent = lastWrite?.key === k;
	const zipCurrent = state.results.zip?.key === k;
	const text = words();
	$("apply-note").textContent = text.applyNote;
	renderReplace(text.replaceWarnings);

	const w = $("write-device");
	w.hidden = !pkg.device;
	w.disabled = state.busy || !n || writeCurrent || state.originalsReplaced;
	w.textContent = state.results.writes.length ? "Write a new version…" : "Write to the Deluge…";
	w.classList.toggle("primary", !w.disabled);
	const a = $("apply");
	a.hidden = zipCurrent;
	a.disabled = state.busy || (pkg.device && !n) || state.originalsReplaced; // from the card, a zip without fixes would only copy the song
	const fixesBox = $("fixes");
	if (fixesBox) fixesBox.disabled = state.busy;
	a.textContent = pkg.device ? "Download a zip instead" : state.results.zip ? "Make the zip again" : "Make the optimized zip";
	a.classList.toggle("primary", !pkg.device);
	$("apply-row").hidden = a.hidden && w.hidden;

	$("result").hidden = !state.results.zip;
	$("result-stale").hidden = !state.results.zip || zipCurrent;
	$("download").classList.toggle("primary", zipCurrent);
	if (state.results.zip)
		$("download").textContent = `${zipCurrent ? "Download" : "Download the earlier zip"} “${state.results.zip.song}” (${state.results.zip.size})`;
	$("zip-new-only").hidden = !state.results.zip?.newOnly;
	$("usb-tip").hidden = !!pkg.device;
	$("device-stale").hidden = !lastWrite || writeCurrent;
	$("device-result").hidden = !state.results.writes.length;
	if (lastWrite) {
		$("device-song").textContent = lastWrite.song;
		$("device-originals").textContent = lastWrite.replaced
			? `It replaced ${plural(lastWrite.replaced, "original file")}, as you chose.`
			: "The original song and samples are as they were.";
		$("device-history").textContent =
			state.results.writes.length > 1 ? `Written so far: ${joinAnd(state.results.writes.map((x) => `“${x.song}”`))}. The latest is ${lastWrite.song}.` : "";
		$("device-files").replaceChildren(...lastWrite.files.map((p) => h("li", {}, h("code", {}, p))));
	}
	// what's left to sort out, as of the latest result (not the current ticks)
	const latest = [state.results.zip, state.results.writes.at(-1)].filter((x) => x != null).sort((x, y) => y.at - x.at)[0];
	$("apply-left").textContent = latest?.left ?? "";
	$("another-song").hidden = !(pkg.songs.length > 1);
}

/** The experimental replace options' names and warnings (lib/verdict.ts), as of the current ticks. */
function renderReplace(warnings: readonly string[]): void {
	const session = checked();
	$("replace-song-name").textContent = songTitle(session.analysis.songPath);
	const { replaceSong, replaceSamples } = session.replace;
	$("replace-warnings").replaceChildren(...warnings.map((w) => h("li", {}, w)));
	$("replace-options").classList.toggle("on", replaceSong || replaceSamples);
}

/** buildOptimized with the current choice (lib/session.ts), with progress; over USB the status shows the bytes read. */
export async function optimize(opts: BuildOptions = {}): Promise<Optimized> {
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
