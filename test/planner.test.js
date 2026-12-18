import { test } from "node:test";
import assert from "node:assert/strict";
import { packageFromFiles } from "../lib/package.js";
import { analyze } from "../lib/analyze.js";
import { runRules } from "../lib/rules.js";
import { buildOptimized, optName, optSongName } from "../lib/planner.js";
import { scanSong } from "../lib/songxml.js";
import { parseAudio } from "../lib/audio.js";
import { makeWav, stereoNoise, latin1, fromLatin1 } from "./helpers.js";

const mem = (files) =>
	packageFromFiles(
		Object.entries(files).map(([name, data]) => ({
			name,
			size: data.length,
			read: async () => (typeof data === "string" ? fromLatin1(data) : data),
		})),
	);

const synthSong = (paths) => `<?xml version="1.0" encoding="UTF-8"?>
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

test("optName puts _OPT before the extension, then _OPT2..., case-insensitively", () => {
	const taken = new Set(["samples/a/kick_opt.wav", "samples/a/kick_opt2.wav"]);
	assert.equal(optName("SAMPLES/A/Snare.wav", taken), "SAMPLES/A/Snare_OPT.wav");
	assert.equal(optName("SAMPLES/A/kick.wav", taken), "SAMPLES/A/kick_OPT3.wav");
	assert.equal(optName("SAMPLES/A/pad.aif", taken), "SAMPLES/A/pad_OPT.WAV");
	assert.equal(optName("noext", taken), "noext_OPT.WAV");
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
	assert.equal(pkg.get("samples/X.WAV").name, "SAMPLES/x.wav");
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
	const byPath = Object.fromEntries(a.refs.map((r) => [r.path, r]));
	assert.equal(byPath["SAMPLES/Drums/Kick 1.wav"].resolved, "SONGS/COLL/Drums_Kick 1.wav");
	assert.equal(byPath["SAMPLES/Drums/Kick 1.wav"].viaFallback, true);
	assert.equal(byPath["SAMPLES/x/snare.wav"].resolved, "SONGS/COLL/snare.wav");
	assert.equal(byPath["SAMPLES/here.wav"].viaFallback, false);
	assert.equal(byPath["SAMPLES/gone.wav"].resolved, null);

	const findings = runRules(a);
	const missing = findings.filter((f) => f.rule === "E-missing");
	assert.equal(missing.length, 1);
	assert.match(missing[0].message, /gone\.wav/);
	assert.match(missing[0].message, /S3/, "names the track that goes silent");

	const out = await buildOptimized(pkg, a, findings, new Set());
	const names = out.entries.map((e) => e.name).sort();
	assert.deepEqual(names, ["OPTIMIZED.txt", "SAMPLES/here.wav", "SONGS/COLL OPT.XML", "SONGS/COLL/Drums_Kick 1.wav", "SONGS/COLL/snare.wav"]);
	const song = scanSong(latin1(out.entries.find((e) => e.name === "SONGS/COLL OPT.XML").data));
	assert.deepEqual(
		song.refs.map((r) => r.path),
		["SONGS/COLL/Drums_Kick 1.wav", "SONGS/COLL/snare.wav", "SAMPLES/here.wav", "SAMPLES/gone.wav"],
	);
});

test("a converted file gets a new name that collides with nothing in the package, and all its references follow", async () => {
	const dual = makeWav({ frames: stereoNoise(3, 400).map((f) => [f[0], f[0]]) });
	const pkg = mem({
		"SONGS/S.XML": synthSong(["SAMPLES/k.wav", "samples/K.WAV"]),
		"SAMPLES/k.wav": dual,
		"SAMPLES/k_OPT.wav": "someone else's file",
	});
	const a = await analyze(pkg, "SONGS/S.XML");
	assert.equal(a.files.size, 1, "the two spellings are one file");
	const findings = runRules(a);
	const mono = findings.find((f) => f.rule === "F-mono-safe");
	assert.ok(mono && mono.defaultOn);
	const out = await buildOptimized(pkg, a, findings, new Set([mono.id]));
	const names = out.entries.map((e) => e.name).sort();
	assert.deepEqual(names, ["OPTIMIZED.txt", "SAMPLES/k_OPT2.wav", "SONGS/S OPT.XML"]);
	const song = scanSong(latin1(out.entries.find((e) => e.name === "SONGS/S OPT.XML").data));
	assert.deepEqual(
		song.refs.map((r) => r.path),
		["SAMPLES/k_OPT2.wav", "SAMPLES/k_OPT2.wav"],
	);
	const info = parseAudio(out.entries.find((e) => e.name === "SAMPLES/k_OPT2.wav").data);
	assert.equal(info.channels, 1);
	assert.match(new TextDecoder().decode(out.entries.find((e) => e.name === "OPTIMIZED.txt").data), /k_OPT2\.wav/);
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
	assert.deepEqual(out.entries.find((e) => e.name === "SAMPLES/WT.wav").data, wt);
});

test("advice rules read the XML", async () => {
	const song = `<song><instruments>
<sound name="U" polyphonic="poly"><osc1 type="sample" fileName="" timeStretchEnable="1"/><unison num="4" spread="0"/><arpeggiator mode="up"/></sound>
<sound name="D" lpfMode="24dBDrive" modFXType="grain" voicePriority="0"><osc1 type="dx7"/></sound>
</instruments></song>\n`;
	const pkg = mem({ "SONGS/A.XML": song });
	const a = await analyze(pkg, "SONGS/A.XML");
	const rules = new Set(runRules(a).map((f) => f.rule));
	for (const r of ["A-unison", "A-timestretch", "A-poly", "A-drive", "A-grain", "A-dx7"]) assert.ok(rules.has(r), r);
});
