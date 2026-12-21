// End to end: the firmware-saved kit_song.XML with generated WAVs -> an optimized package.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readZip, writeZip } from "../lib/zip.ts";
import { packageFromZip } from "../lib/package.ts";
import { analyze } from "../lib/analyze.ts";
import { runRules } from "../lib/rules.ts";
import { buildOptimized } from "../lib/planner.ts";
import { scanSong } from "../lib/songxml.ts";
import { parseAudio, decodeAudio, chunkOrder } from "../lib/audio.ts";
import { latin1, must, first } from "./helpers.ts";
import { buildTestPackage } from "../tools/make_test_package.ts";

test("kit_song package -> optimized package", async () => {
	const zip = writeZip(buildTestPackage({ longFrames: 200000 }));
	const pkg = await packageFromZip(readZip(zip));
	assert.deepEqual(pkg.songs, ["SONGS/KITSONG.XML"]);

	const a = await analyze(pkg, "SONGS/KITSONG.XML");
	const findings = runRules(a);
	const fixes = findings.filter((f) => f.kind === "fix");
	const by = (rule: string, file: string) => fixes.find((f) => f.rule === rule && f.file.endsWith(file));
	assert.ok(by("F-rate", "ST24R.WAV")?.defaultOn, "48 kHz file: resample, ticked");
	assert.equal(by("F-mono-safe", "ST24R.WAV"), undefined, "one silent channel isn't a no-change fix");
	const side = by("F-mono-side", "ST24R.WAV");
	assert.equal(side?.defaultOn, false, "right channel silent: mono offered, not ticked (it moves the sound to the centre)");
	assert.ok(side?.changesSound);
	assert.ok(by("F-bits", "ST24R.WAV")?.defaultOn, "24-bit: 16-bit, ticked");
	assert.ok(by("F-mono-safe", "KICK.WAV")?.defaultOn, "dual-mono kick");
	assert.equal(by("F-mono-stereo", "SHARED.WAV")?.defaultOn, false, "real stereo: offered, not ticked");
	assert.ok(by("F-format", "ST16.WAV")?.defaultOn, "extensible ST16");
	assert.ok(
		findings.some((f) => f.rule === "E-unloadable" && f.file?.endsWith("ST16.WAV")),
		"extensible is an error: silent on the Deluge",
	);
	assert.equal(fixes.filter((f) => f.file.endsWith("LONG.WAV")).length, 0, "LONG is fine as it is");

	const selected = new Set(findings.filter((f) => f.defaultOn).map((f) => f.id));
	const out = await buildOptimized(pkg, a, findings, selected);
	const outZip = writeZip(out.entries);
	const back = await packageFromZip(readZip(outZip));
	const names = back.paths.slice().sort();
	const opt = (stem: string) => {
		const hits = names.filter((n) => new RegExp(`^SAMPLES/MONOTEST/${stem}_OPT_[0-9A-F]{8}\\.WAV$`).test(n));
		assert.equal(hits.length, 1, `${stem}: one converted file`);
		return must(hits[0]);
	};
	const [KICK, ST16, ST24R] = [opt("KICK"), opt("ST16"), opt("ST24R")];
	assert.deepEqual(names, [
		"OPTIMIZED.txt",
		KICK,
		"SAMPLES/MONOTEST/LONG.WAV",
		"SAMPLES/MONOTEST/SHARED.WAV",
		ST16,
		ST24R,
		"SONGS/KITSONG OPT.XML",
	].sort());

	// The song references only files that are in the output zip.
	const songText = latin1(await must(back.get("SONGS/KITSONG OPT.XML")).read());
	const song = scanSong(songText);
	const refs = song.refs.filter((r) => r.active && r.path !== "");
	for (const r of refs) assert.ok(back.paths.includes(r.path), `${r.path} is in the zip under that exact path`);

	// Positions rescaled for the 48 kHz file: 25013 frames -> 22981 at 44.1 kHz.
	const st24 = refs.filter((r) => r.path === ST24R);
	assert.equal(st24.length, 1);
	const [st24ref] = first(st24, 1);
	assert.equal(st24ref.positions.startSamplePos?.value, 0);
	assert.equal(st24ref.positions.endSamplePos?.value, 22981);
	// Positions of files that weren't resampled are unchanged.
	const st16 = refs.filter((r) => r.path === ST16).map((r) => [r.positions.startSamplePos?.value, r.positions.endSamplePos?.value]);
	assert.deepEqual(st16, [
		[500, 25000],
		[0, 264600],
		[1500, 28000],
		[0, 30011],
	]);
	const kick = refs.find((r) => r.path === KICK);
	assert.equal(kick?.positions.endSamplePos?.value, 440999955, "sentinel kept");

	// Everything else in the song is byte-identical: only the paths and the ST24R end position changed.
	const orig = latin1(await must(pkg.get("SONGS/KITSONG.XML")).read());
	const strip = (t: string) =>
		t
			.replace(/(fileName|filePath)="[^"]*"/g, "$1=…")
			.replace(/(<audioClip[^>]*?filePath=…\s*startSamplePos="\d+"\s*endSamplePos=")\d+"/g, "$1…");
	assert.equal(strip(songText), strip(orig));

	// Every output WAV obeys the firmware's load rules.
	for (const name of names.filter((n) => /\.wav$/i.test(n))) {
		const data = await must(back.get(name)).read();
		const info = parseAudio(data);
		assert.equal(info.formatTag, 1, `${name}: tag 1`);
		assert.ok(info.channels === 1 || info.channels === 2, `${name}: channels`);
		assert.ok(info.rate >= 5000 && info.rate <= 96000, `${name}: rate`);
		assert.ok(info.dataLast, `${name}: data chunk last`);
	}
	const st24info = parseAudio(await must(back.get(ST24R)).read());
	assert.deepEqual([st24info.rate, st24info.channels, st24info.bits, st24info.frames], [44100, 2, 16, 22981]);
	const st16data = await must(back.get(ST16)).read();
	const st16info = parseAudio(st16data);
	assert.deepEqual([st16info.rate, st16info.channels, st16info.bits, st16info.frames], [44100, 2, 16, 30011]);
	assert.deepEqual(st16info.smpl?.loops, [{ start: 1000, end: 20000 }], "smpl loop kept");
	assert.deepEqual(chunkOrder(st16info), ["fmt ", "smpl", "data"], "junk dropped");
	// The format fix alone is lossless: same samples as the source.
	const srcData = await must(pkg.get("SAMPLES/MONOTEST/ST16.WAV")).read();
	assert.deepEqual(decodeAudio(st16data, st16info), decodeAudio(srcData, parseAudio(srcData)));
	const kickInfo = parseAudio(await must(back.get(KICK)).read());
	assert.equal(kickInfo.channels, 1);

	// Unchanged files are byte-identical copies.
	assert.deepEqual(await must(back.get("SAMPLES/MONOTEST/SHARED.WAV")).read(), await must(pkg.get("SAMPLES/MONOTEST/SHARED.WAV")).read());

	const notes = new TextDecoder().decode(await must(back.get("OPTIMIZED.txt")).read());
	assert.match(notes, /same folders on your SD card/i);
	assert.match(notes, /ST24R\.WAV/);
});
