// Step 3, the zip: "Make the optimized zip" (or "Download a zip instead" over USB) builds the package, packs it and
// offers it for download.

import { writeZip } from "../lib/zip.ts";
import { plural, size, songTitle } from "../lib/words.ts";
import { $, messageOf, progress } from "./dom.ts";
import { checked, opened, state, words } from "./state.ts";
import { optimize, setBusy } from "./apply.ts";
import { renderVerdict } from "./report.ts";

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
		if (state.downloadUrl) URL.revokeObjectURL(state.downloadUrl);
		state.downloadUrl = URL.createObjectURL(new Blob([zip], { type: "application/zip" }));
		const a = $("download");
		const name = songTitle(out.songName);
		a.href = state.downloadUrl;
		a.download = `${name}.zip`;
		a.textContent = `Download “${name}” (${size(zip.length)})`;
		const zipSize = size(zip.length);
		$("result-song").textContent = name;
		$("notes").textContent = out.notes;
		const converted = out.changes.filter((c) => c.from !== c.to).length;
		$("apply-status").textContent = `Done: ${plural(converted, "sample")} converted.`;
		state.results.zip = { key, song: name, newOnly: !!pkg.device, size: zipSize, left: words().leftOver, at: performance.now() };
		if (pkg.device) state.usedSongs.add(out.songName.toLowerCase());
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
