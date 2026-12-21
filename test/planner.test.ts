import { test } from "node:test";
import assert from "node:assert/strict";
import { packageFromFiles } from "../lib/package.ts";
import { analyze } from "../lib/analyze.ts";
import { runRules } from "../lib/rules.ts";
import { buildOptimized, optName, optSongName } from "../lib/planner.ts";
import { scanSong } from "../lib/songxml.ts";
import { parseAudio } from "../lib/audio.ts";
import { crc32 } from "../lib/zip.ts";
import { makeWav, stereoNoise, latin1, fromLatin1, must, first } from "./helpers.ts";
import type { Optimized } from "../lib/types.ts";

const mem = (files: Record<string, string | Uint8Array>) =>
	packageFromFiles(
		Object.entries(files).map(([name, data]) => ({
			name,
			size: data.length,
			read: async () => (typeof data === "string" ? fromLatin1(data) : data),
		})),
	);

// The output entry of that name
const entry = (out: Optimized, name: string) => {
	const e = out.entries.find((x) => x.name === name);
	assert.ok(e, name);
	return e;
};

const synthSong = (paths: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<song firmwareVersion="c1.3.0" earliestCompatibleFirmware="4.1.0-alpha">
	<instruments>
${paths
	.map(
		(p, i) => `		<sound name="S${i}" polyphonic="auto">
			<osc1 type="sample" fileName="${p}">
				<zone startSamplePos="0" endSamplePos="9999999" />
			</osc1>
		</sound>`,
	)
	.join("\n")}
	</instruments>
</song>
`;

test("optName names a converted file after its content: _OPT_<crc32>, then _2... when told the name is taken", () => {
	const a = new Uint8Array([1, 2, 3]);
	const b = new Uint8Array([1, 2, 4]);
	const tag = (d: Uint8Array) => crc32(d).toString(16).toUpperCase().padStart(8, "0");
	assert.equal(optName("SAMPLES/A/Snare.wav", a), `SAMPLES/A/Snare_OPT_${tag(a)}.wav`);
	assert.equal(optName("SAMPLES/A/pad.aif", a), `SAMPLES/A/pad_OPT_${tag(a)}.wav`, "an AIFF keeps its extension's case");
	assert.equal(optName("SAMPLES/A/PAD.AIFF", a), `SAMPLES/A/PAD_OPT_${tag(a)}.WAV`);
	assert.equal(optName("noext", a), `noext_OPT_${tag(a)}.WAV`);
	assert.equal(optName("SAMPLES/A/kick.wav", a, 2), `SAMPLES/A/kick_OPT_${tag(a)}_2.wav`);
	assert.equal(optName("SAMPLES/A/kick.wav", a), optName("SAMPLES/A/kick.wav", a), "same audio, same name");
	assert.notEqual(optName("SAMPLES/A/kick.wav", a), optName("SAMPLES/A/kick.wav", b), "other audio, other name");
});

test("optSongName adds ' OPT', then ' OPT2'...", () => {
	assert.equal(optSongName("SONGS/MY SONG.XML", new Set()), "SONGS/MY SONG OPT.XML");
	assert.equal(optSongName("SONGS/sub/X.xml", new Set(["songs/sub/x opt.xml"])), "SONGS/sub/X OPT2.XML");
});

test("packageFromFiles finds the card root under a top folder and lists songs", () => {
	const pkg = mem({
		"MyCard/SONGS/A.XML": "<song/>",
		"MyCard/SONGS/B.xml": "<song/>",
		"MyCard/SONGS/A/kick.wav": "x",
		"MyCard/SAMPLES/x.wav": "x",
		"MyCard/KITS/K.XML": "<kit/>",
	});
	assert.deepEqual(pkg.songs, ["SONGS/A.XML", "SONGS/B.xml"]);
	assert.ok(pkg.get("samples/X.WAV"), "case-insensitive lookup");
	assert.equal(pkg.get("samples/X.WAV")?.name, "SAMPLES/x.wav");
});

test("collected-media references resolve, and the new song names the resolved path explicitly", async () => {
	const st = makeWav({ frames: stereoNoise(1, 500) });
	const mono = makeWav({ frames: stereoNoise(2, 300).map((f) => [f[0]]) });
	const pkg = mem({
		"SONGS/COLL.XML": synthSong(["SAMPLES/Drums/Kick 1.wav", "SAMPLES/x/snare.wav", "SAMPLES/here.wav", "SAMPLES/gone.wav"]),
		"SONGS/COLL/Drums_Kick 1.wav": st,
		"SONGS/COLL/snare.wav": mono,
		"SAMPLES/here.wav": mono,
	});
	const a = await analyze(pkg, "SONGS/COLL.XML");
	const byPath = new Map(a.refs.map((r) => [r.path, r]));
	const ref = (path: string) => must(byPath.get(path), path);
	assert.equal(ref("SAMPLES/Drums/Kick 1.wav").resolved, "SONGS/COLL/Drums_Kick 1.wav");
	assert.equal(ref("SAMPLES/Drums/Kick 1.wav").viaFallback, true);
	assert.equal(ref("SAMPLES/x/snare.wav").resolved, "SONGS/COLL/snare.wav");
	assert.equal(ref("SAMPLES/here.wav").viaFallback, false);
	assert.equal(ref("SAMPLES/gone.wav").resolved, null);

	const findings = runRules(a);
	const missing = findings.filter((f) => f.rule === "E-missing");
	assert.equal(missing.length, 1);
	const [gone] = first(missing, 1);
	assert.match(gone.message, /gone\.wav/);
	assert.match(gone.message, /S3/, "names the track that goes silent");

	const out = await buildOptimized(pkg, a, findings, new Set());
	const names = out.entries.map((e) => e.name).sort();
	assert.deepEqual(names, ["OPTIMIZED.txt", "SAMPLES/here.wav", "SONGS/COLL OPT.XML", "SONGS/COLL/Drums_Kick 1.wav", "SONGS/COLL/snare.wav"]);
	const song = scanSong(latin1(entry(out, "SONGS/COLL OPT.XML").data));
	assert.deepEqual(
		song.refs.map((r) => r.path),
		["SONGS/COLL/Drums_Kick 1.wav", "SONGS/COLL/snare.wav", "SAMPLES/here.wav", "SAMPLES/gone.wav"],
	);
});

test("a converted file is named after its content, steps past a different file of that name, and all its references follow", async () => {
	const dual = makeWav({ frames: stereoNoise(3, 400).map((f) => [f[0], f[0]]) });
	const files = { "SONGS/S.XML": synthSong(["SAMPLES/k.wav", "samples/K.WAV"]), "SAMPLES/k.wav": dual };
	const run = async (extra: Record<string, string | Uint8Array>) => {
		const pkg = mem({ ...files, ...extra });
		const a = await analyze(pkg, "SONGS/S.XML");
		assert.equal(a.files.size, 1, "the two spellings are one file");
		const findings = runRules(a);
		const mono = findings.find((f) => f.rule === "F-mono-safe");
		assert.ok(mono?.defaultOn);
		return buildOptimized(pkg, a, findings, new Set([mono.id]));
	};
	const first = await run({});
	const converted = first.entries.find((e) => /_OPT_/.test(e.name));
	assert.ok(converted);
	const name = converted.name;
	assert.match(name, /^SAMPLES\/k_OPT_[0-9A-F]{8}\.wav$/);
	assert.equal(parseAudio(converted.data).channels, 1);

	// A different file already holds that name in the package: step past it.
	const clash = await run({ [name]: "someone else's file" });
	const name2 = name.replace(/\.wav$/, "_2.wav");
	assert.deepEqual(clash.entries.map((e) => e.name).sort(), ["OPTIMIZED.txt", name2, "SONGS/S OPT.XML"]);
	const song = scanSong(latin1(entry(clash, "SONGS/S OPT.XML").data));
	assert.deepEqual(
		song.refs.map((r) => r.path),
		[name2, name2],
	);
	assert.match(new TextDecoder().decode(entry(clash, "OPTIMIZED.txt").data), new RegExp(must(name2.split("/")[1]).replace(".", "\\.")));

	// The same conversion is already there (an earlier run copied onto the card): reuse its name.
	const again = await run({ [name]: converted.data });
	assert.deepEqual(again.entries.map((e) => e.name).sort(), ["OPTIMIZED.txt", name, "SONGS/S OPT.XML"]);
});

test("the notes don't promise what a zip can't check, and say a converted name means the same audio", async () => {
	const dual = makeWav({ frames: stereoNoise(3, 400).map((f) => [f[0], f[0]]) });
	const pkg = mem({ "SONGS/S.XML": synthSong(["SAMPLES/k.wav"]), "SAMPLES/k.wav": dual });
	const a = await analyze(pkg, "SONGS/S.XML");
	const findings = runRules(a);
	const out = await buildOptimized(pkg, a, findings, new Set(findings.filter((f) => f.defaultOn).map((f) => f.id)));
	const notes = new TextDecoder().decode(entry(out, "OPTIMIZED.txt").data);
	assert.doesNotMatch(notes, /Nothing on the card is overwritten/);
	assert.match(notes, /named after (its|their) content/);
	assert.match(notes, /S OPT\.XML/);
	assert.match(notes, /Merge/, "warns that Finder's Replace would delete the card's folder");
	assert.match(notes, /Option while you drag/, "Finder offers Merge only when Option is held during the drag");
	assert.match(notes, /stereo → mono/);
	assert.doesNotMatch(notes, /PCM|\(LEFT\)|\(MIX\)|\d{5} Hz/, "plain words, no converter jargon");
});

test("wavetables are never offered a fix and are copied untouched", async () => {
	const wt = makeWav({ frames: Array.from({ length: 2048 }, (_, i) => [i - 1024]), rate: 48000, bits: 24 });
	const song = `<song><instruments><sound name="W"><osc1 type="wavetable" fileName="SAMPLES/WT.wav"/></sound></instruments></song>\n`;
	const pkg = mem({ "SONGS/W.XML": song, "SAMPLES/WT.wav": wt });
	const a = await analyze(pkg, "SONGS/W.XML");
	const findings = runRules(a);
	assert.deepEqual(
		findings.filter((f) => f.kind === "fix"),
		[],
	);
	const out = await buildOptimized(pkg, a, findings, new Set(findings.map((f) => f.id)));
	assert.deepEqual(entry(out, "SAMPLES/WT.wav").data, wt);
});

test("advice rules read the XML", async () => {
	const song = `<song><instruments>
<sound name="U" polyphonic="poly"><osc1 type="sample" fileName="" timeStretchEnable="1"/><unison num="4" spread="0"/><arpeggiator mode="up"/></sound>
<sound name="D" lpfMode="24dBDrive" modFXType="grain" voicePriority="0"><osc1 type="dx7"/></sound>
</instruments></song>\n`;
	const pkg = mem({ "SONGS/A.XML": song });
	const a = await analyze(pkg, "SONGS/A.XML");
	const rules = new Set(runRules(a).map((f) => f.rule));
	for (const r of ["A-unison", "A-timestretch", "A-poly", "A-drive", "A-grain", "A-dx7"] as const) assert.ok(rules.has(r), r);
});

test("reserved song names (a zip made earlier this session) aren't used again", async () => {
	const dual = makeWav({ frames: stereoNoise(3, 400).map((f) => [f[0], f[0]]) });
	const pkg = mem({ "SONGS/S.XML": synthSong(["SAMPLES/k.wav"]), "SAMPLES/k.wav": dual, "SONGS/S OPT.XML": "written before" });
	const a = await analyze(pkg, "SONGS/S.XML");
	const findings = runRules(a);
	const sel = new Set(findings.filter((f) => f.defaultOn).map((f) => f.id));
	assert.equal((await buildOptimized(pkg, a, findings, sel)).songName, "SONGS/S OPT2.XML");
	const out = await buildOptimized(pkg, a, findings, sel, { reserved: new Set(["songs/s opt2.xml"]) });
	assert.equal(out.songName, "SONGS/S OPT3.XML");
});
