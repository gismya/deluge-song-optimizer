// A song on a Deluge's card over USB, end to end against the fake Deluge: packageFromDevice -> analyze -> optimize ->
// write back. Also the write-back's rules: temp name then rename, cleanup on an error, never overwrite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { SysexFs } from "../lib/sysexfs.ts";
import { packageFromDevice, packageFromFiles } from "../lib/package.ts";
import { analyze, otherSongUsers, HEAD_BYTES } from "../lib/analyze.ts";
import { runRules } from "../lib/rules.ts";
import type { Analysis } from "../lib/types.ts";
import { writePlan, writeToDevice, WriteError } from "../lib/writeback.ts";
import { scanSong } from "../lib/songxml.ts";
import { buildTestPackage } from "../tools/make_test_package.ts";
import { FakeDeluge } from "./fake_deluge.ts";
import { latin1, must, makeWav, chunk, smplBody, stereoNoise } from "./helpers.ts";
import { checkSession } from "../lib/session.ts";

const SONG = "SONGS/KITSONG.XML";
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function card() {
	const files = Object.fromEntries(buildTestPackage({ longFrames: 200000 }).map((e) => [e.name, e.data]));
	// the rest of a card: another song that uses KICK.WAV, a song in a subfolder, an unrelated sample, a preset, and
	// a song already called "KITSONG OPT" (so the new one must be OPT2)
	files["SONGS/OTHER.XML"] = ascii('<song><instruments><sound name="K"><osc1 type="sample" fileName="SAMPLES/MONOTEST/KICK.WAV" /></sound></instruments></song>');
	files["SONGS/LIVE/SET1.XML"] = ascii('<song><instruments><sound name="Q"><osc1 type="sample" fileName="SAMPLES/OTHER/PAD.WAV" /></sound></instruments></song>');
	files["SONGS/KITSONG OPT.XML"] = ascii("<song></song>");
	files["SAMPLES/OTHER/PAD.WAV"] = new Uint8Array(3000).fill(7);
	files["SYNTHS/SYNT000.XML"] = ascii("<sound/>");
	return files;
}

test("device package: lists SONGS/ with subfolders, reads headers first, then only the stereo files whole", async () => {
	const files = card();
	const dev = new FakeDeluge(files);
	const fs = new SysexFs(dev.transport(), { timeoutMs: 200 });
	const pkg = await packageFromDevice(fs);
	assert.deepEqual(pkg.songs, ["SONGS/KITSONG OPT.XML", SONG, "SONGS/LIVE/SET1.XML", "SONGS/OTHER.XML"]);
	assert.equal(pkg.get("SAMPLES/MONOTEST/KICK.WAV"), null, "sample folders aren't listed before a song asks");

	const phases: string[] = [];
	const a = await analyze(pkg, SONG, { onProgress: (p) => p.phase && phases.push(p.phase) });
	assert.ok(phases.indexOf("audio") > phases.lastIndexOf("header"), "headers first, then the audio");
	const sampleBytes = [...a.files.values()].reduce((n, f) => n + f.size, 0);
	const stereoBytes = [...a.files.values()].filter((f) => f.info.channels === 2).reduce((n, f) => n + f.size, 0);
	const songBytes = must(files[SONG]).length;
	assert.ok(pkg.stats.bytes <= songBytes + a.files.size * HEAD_BYTES + stereoBytes, `${pkg.stats.bytes} bytes read`);
	assert.ok(pkg.stats.bytes < sampleBytes, "less than reading every sample");
	const long = must(a.files.get("SAMPLES/MONOTEST/LONG.WAV"));
	assert.equal(long.info.channels, 1);
	assert.equal(long.info.frames, 200000, "frames from the header and the file size, not the bytes read");

	// the findings match a zip of the same files
	const zipPkg = packageFromFiles(Object.entries(files).map(([name, data]) => ({ name, size: data.length, read: async () => data })));
	const za = await analyze(zipPkg, SONG);
	const ids = (x: Analysis) =>
		runRules(x)
			.map((f) => f.id)
			.sort();
	assert.deepEqual(ids(a), ids(za));
	fs.close();
});

test("end to end on the fake card: analyze -> optimize -> write back; the card gains exactly the new files", async () => {
	const files = card();
	const dev = new FakeDeluge(files);
	const before = dev.snapshot();
	const fs = new SysexFs(dev.transport(), { timeoutMs: 200 });
	const pkg = await packageFromDevice(fs);
	const a = await analyze(pkg, SONG);

	// the page's sequence: a session with its default fixes, the other songs read, then a build of the new files only
	const s = checkSession(pkg, a);
	// other songs on the card that use a sample this song converts
	const otherUsers = await otherSongUsers(pkg, a);
	assert.deepEqual([...otherUsers.keys()], ["SAMPLES/MONOTEST/KICK.WAV"]);
	s.setOtherUsers(otherUsers);
	const shared = s.findings.filter((f) => f.rule === "A-shared");
	assert.equal(shared.length, 1);
	assert.match(must(shared[0]).message, /KICK\.WAV is also used by OTHER\./);

	const readBefore = pkg.stats.bytes;
	assert.equal(s.songName(), "SONGS/KITSONG OPT2.XML", "KITSONG OPT is taken on the card");
	const out = await s.build({ includeUnchanged: false });
	assert.equal(out.songName, s.songName());
	// the size the page shows for each converted file, from a header read over USB, is the size written
	const converted = out.changes.filter((c) => c.fixes.length);
	assert.ok(converted.length >= 3);
	for (const c of converted) assert.equal(s.sizeOf(c.from), must(out.entries.find((e) => e.name === c.to)).data.length, c.from);
	assert.ok(!out.entries.some((e) => e.name === "SAMPLES/MONOTEST/LONG.WAV"), "unchanged samples aren't read or written");
	const plan = writePlan(pkg, out);
	assert.equal(plan.files.at(-1)?.path, out.songName, "the song goes last");
	const progress: number[] = [];
	const { written } = await writeToDevice(fs, plan, { onProgress: (p) => progress.push(p.done) });
	assert.equal(
		progress.at(-1),
		plan.files.reduce((n, f) => n + f.data.length, 0),
	);
	assert.ok(pkg.stats.bytes - readBefore < must(files["SAMPLES/MONOTEST/LONG.WAV"]).length, "LONG.WAV was never read whole");

	const after = dev.snapshot();
	const added = Object.keys(after)
		.filter((p) => !(p in before))
		.sort();
	assert.deepEqual(added, [...written].sort());
	assert.ok(added.includes("SONGS/KITSONG OPT2.XML"));
	const opt = added.filter((p) => p.startsWith("SAMPLES/"));
	assert.ok(opt.length >= 3 && opt.every((p) => /^SAMPLES\/MONOTEST\/[A-Z0-9]+_OPT_[0-9A-F]{8}\.WAV$/.test(p)), opt.join());
	for (const p of Object.keys(before)) assert.deepEqual(after[p], before[p], `${p} unchanged`);
	assert.ok(!Object.keys(after).some((p) => /\.TMP\d*$/i.test(p)), "no temp files left");
	for (const f of plan.files) assert.deepEqual(after[f.path], f.data);

	// every reference in the new song resolves on the card
	const song = scanSong(latin1(must(after["SONGS/KITSONG OPT2.XML"])));
	for (const r of song.refs.filter((x) => x.active && x.path)) assert.ok(r.path in after, `${r.path} is on the card`);

	// each file went to a temp name first, then was renamed
	for (const f of plan.files) {
		const i = dev.log.findIndex((l) => l.op === "open" && l.args.write === 1 && l.args.path === `/${f.path}.TMP`);
		const j = dev.log.findIndex((l) => l.op === "rename" && l.args.from === `/${f.path}.TMP` && l.args.to === `/${f.path}`);
		assert.ok(i >= 0 && j > i, `${f.path}: written as .TMP, then renamed`);
	}
	assert.ok(!dev.log.some((l) => l.op === "open" && l.args.write && !/\.TMP$/.test(l.args.path ?? "")), "nothing opened for writing under a real name");

	// run it again: the converted files are on the card with the same bytes, so only a new song is written
	pkg.forget("SONGS");
	pkg.forget("SAMPLES/MONOTEST");
	await pkg.listDir("SONGS");
	await pkg.listDir("SAMPLES/MONOTEST");
	assert.equal(s.songName(), "SONGS/KITSONG OPT3.XML", "the next name is past the song just written");
	const again = await s.build({ includeUnchanged: false });
	const plan2 = writePlan(pkg, again);
	assert.deepEqual(
		plan2.files.map((f) => f.path),
		["SONGS/KITSONG OPT3.XML"],
	);
	assert.equal(plan2.reused.length, opt.length);
	fs.close();
});

test("write-back: an error mid-file deletes the temp file and stops; files done before it stay whole", async () => {
	const dev = new FakeDeluge({ "SONGS/A.XML": ascii("<song/>") });
	const fs = new SysexFs(dev.transport(), { timeoutMs: 30, retries: 1 });
	const big = new Uint8Array(5000).fill(3);
	const plan = {
		files: [
			{ path: "SAMPLES/X/ONE_OPT_00000001.WAV", data: new Uint8Array(2000).fill(1) },
			{ path: "SAMPLES/X/TWO_OPT_00000002.WAV", data: big },
			{ path: "SONGS/A OPT.XML", data: ascii("<song/>") },
		],
	};
	let writes = 0;
	dev.fault = ({ op, args }) => (op === "write" && /TWO/.test(dev.slots.find((s) => s.fileID === args.fid)?.node?.name ?? "") && ++writes >= 3 ? "dropRequest" : null);
	await assert.rejects(writeToDevice(fs, plan), (e) => {
		assert.ok(e instanceof WriteError);
		assert.match(e.message, /no reply/);
		assert.equal(e.tempFile, "SAMPLES/X/TWO_OPT_00000002.WAV.TMP");
		assert.deepEqual(e.written, ["SAMPLES/X/ONE_OPT_00000001.WAV"]);
		assert.equal(e.cleanedUp, true);
		return true;
	});
	dev.fault = () => null;
	const after = dev.snapshot();
	assert.deepEqual(Object.keys(after).sort(), ["SAMPLES/X/ONE_OPT_00000001.WAV", "SONGS/A.XML"]);
	assert.deepEqual(after["SAMPLES/X/ONE_OPT_00000001.WAV"], must(plan.files[0]).data);
	fs.close();
});

test("write-back never overwrites: a planned name on the card is refused before anything is written", async () => {
	const dev = new FakeDeluge({ "SONGS/A.XML": ascii("<song/>"), "SONGS/A OPT.XML": ascii("mine") });
	const fs = new SysexFs(dev.transport(), { timeoutMs: 50 });
	const pkg = await packageFromDevice(fs);
	assert.throws(
		() => writePlan(pkg, { songName: "SONGS/A OPT.XML", changes: [], notes: "", entries: [{ name: "SONGS/A OPT.XML", data: ascii("new"), kind: "song", existing: false }] }),
		/already on the card/,
	);
	// and if it appears after planning, the write stops without touching it
	const plan = { files: [{ path: "SONGS/B OPT.XML", data: ascii("new") }] };
	dev.put("SONGS/B OPT.XML", ascii("theirs"));
	await assert.rejects(writeToDevice(fs, plan), (e) => e instanceof WriteError && /appeared on the card/.test(e.message) && e.written.length === 0 && e.tempFile === null);
	assert.equal(latin1(must(dev.get("SONGS/B OPT.XML"))), "theirs");
	// a temp name that's taken gets the next one
	dev.put("SONGS/C OPT.XML.TMP", ascii("x"));
	await writeToDevice(fs, { files: [{ path: "SONGS/C OPT.XML", data: ascii("c") }] });
	assert.equal(latin1(must(dev.get("SONGS/C OPT.XML.TMP"))), "x");
	assert.equal(latin1(must(dev.get("SONGS/C OPT.XML"))), "c");
	assert.equal(dev.get("SONGS/C OPT.XML.TMP2"), null);
	fs.close();
});

test("experimental: replace the original song and samples (WAVs keep their names; no .TMP or .OLD left)", async () => {
	const files = card();
	const dev = new FakeDeluge(files);
	const before = dev.snapshot();
	const fs = new SysexFs(dev.transport(), { timeoutMs: 200 });
	const pkg = await packageFromDevice(fs);
	const s = checkSession(pkg, await analyze(pkg, SONG));
	s.setReplace({ replaceSong: true, replaceSamples: true });
	const out = await s.build({ includeUnchanged: false });
	assert.equal(out.songName, SONG, "the song keeps its name");
	const converted = out.entries.filter((e) => e.kind === "converted");
	assert.ok(converted.length >= 3 && converted.every((e) => e.replaces === e.name && !/_OPT_/.test(e.name)), converted.map((e) => e.name).join());
	assert.match(out.notes, /EXPERIMENTAL/);

	const plan = writePlan(pkg, out);
	assert.ok(plan.files.every((f) => f.replace));
	const { written, leftovers } = await writeToDevice(fs, plan);
	assert.deepEqual(leftovers, []);
	const after = dev.snapshot();
	assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), "no file added or lost");
	for (const f of plan.files) assert.deepEqual(after[f.path], f.data, `${f.path} replaced`);
	for (const p of Object.keys(before)) if (!written.includes(p)) assert.deepEqual(after[p], before[p], `${p} unchanged`);
	// the replaced song points at the replaced samples under their own names
	const scan = scanSong(latin1(must(after[SONG])));
	for (const r of scan.refs.filter((x) => x.active && x.path)) assert.ok(r.path in after, `${r.path} on the card`);
	fs.close();
});

test("over USB, a stereo file read whole for its channels keeps what the whole read found (a smpl chunk after the data)", async () => {
	const wav = makeWav({ frames: stereoNoise(7, 3000), rate: 48000, after: [chunk("smpl", smplBody({ rate: 48000, loops: [[100, 2000]] }))] });
	assert.ok(wav.length > HEAD_BYTES, "the header read doesn't reach the chunk after the data");
	const song = '<song><instruments><sound name="W"><osc1 type="sample" fileName="SAMPLES/W.WAV"><zone startSamplePos="0" endSamplePos="3000" /></osc1></sound></instruments></song>';
	const dev = new FakeDeluge({ "SONGS/W.XML": ascii(song), "SAMPLES/W.WAV": wav });
	const fs = new SysexFs(dev.transport(), { timeoutMs: 200 });
	const pkg = await packageFromDevice(fs);
	const a = await analyze(pkg, "SONGS/W.XML");
	const f = must(a.files.get("SAMPLES/W.WAV"));
	assert.ok(f.stereo, "read whole for its channels");
	assert.ok(f.info.smpl, "the smpl chunk after the data");
	const s = checkSession(pkg, a);
	const out = await s.build({ includeUnchanged: false });
	const conv = must(out.entries.find((e) => e.kind === "converted"));
	assert.equal(s.sizeOf("SAMPLES/W.WAV"), conv.data.length);
	fs.close();
});
