// Checking a song: checkSong() reads it (with progress over USB), makes the session and shows the report and step 3.
// A check dropped because something else was opened or checked meanwhile leaves no trace (state.checkRun). And the song
// picker's button and list.

import { analyze } from "../lib/analyze.ts";
import { checkSession } from "../lib/session.ts";
import { base, size, songTitle } from "../lib/words.ts";
import type { AnalyzeProgress } from "../lib/analyze.ts";
import type { TransferStats } from "../lib/types.ts";
import { $, detail, goTo, messageOf, progress, status } from "./dom.ts";
import { phaseMeter, rateOf, transferText } from "./transfer.ts";
import { opened, replaceChoice, state } from "./state.ts";
import { renderReport } from "./report.ts";
import { renderApply } from "./apply.ts";

export async function checkSong(songPath: string): Promise<void> {
	const pkg = opened();
	const run = ++state.checkRun;
	const stale = () => run !== state.checkRun;
	state.originalsReplaced = false;
	$("replace-song").checked = $("replace-samples").checked = false; // a choice for one song only
	$("replace-options").open = false;
	state.session?.setReplace(replaceChoice());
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
		state.session = checkSession(pkg, analysis, { reserved: state.usedSongs });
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
	state.results = { zip: null, writes: [] };
	state.padPage = 0;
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

$("song-go").addEventListener("click", () => checkSong($("song-select").value));
$("song-select").addEventListener("change", () => {
	$("song-go").classList.toggle("primary", $("song-select").value !== state.session?.analysis.songPath);
	if (!state.session) return;
	$("step-report").hidden = $("step-apply").hidden = true;
	status(`Press “Check this song” to check ${songTitle($("song-select").value)}.`);
});
