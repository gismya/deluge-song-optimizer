// Step 3 over USB, the whole write-back sequence: the confirm dialog, writing the files to the Deluge, refreshing the
// card's listing, recording the song name and the result, a failed write's message, and the browser's warning before
// leaving while a write runs. (Kept in one file to move into lib/: issue #1.)

import { writePlan, writeToDevice, touchedFolders, WriteError } from "../lib/writeback.ts";
import { base, joinAnd, plural, size, songTitle } from "../lib/words.ts";
import type { WritePlan } from "../lib/writeback.ts";
import type { TransferStats } from "../lib/types.ts";
import { $, h, messageOf, progress } from "./dom.ts";
import { rateOf, secs, transferText } from "./transfer.ts";
import { checked, opened, state, words } from "./state.ts";
import { optimize, setBusy } from "./apply.ts";
import { renderVerdict } from "./report.ts";

window.addEventListener("beforeunload", (ev) => {
	if (state.busy && state.device) ev.preventDefault(); // a write in progress: the browser asks before leaving
});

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
	const playing = state.device && performance.now() - state.device.lastClock < 2000;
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
	const dev = state.device;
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
			$("apply-status").textContent = state.results.writes.length
				? `Nothing written this time. ${state.results.writes.at(-1)?.song}, written before, is still on the card.`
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
		state.usedSongs.add(out.songName.toLowerCase());
		const replaced = plan.files.filter((f) => f.replace).length;
		if (replaced) state.originalsReplaced = true;
		state.results.writes.push({ key, song: songTitle(out.songName), files: written, replaced, left: words().leftOver, at: performance.now() });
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
