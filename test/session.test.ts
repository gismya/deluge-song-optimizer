import { test } from "node:test";
import assert from "node:assert/strict";
import { packageFromFiles } from "../lib/package.ts";
import { analyze, otherSongUsers } from "../lib/analyze.ts";
import { exampleFiles } from "../lib/example.ts";
import { checkSession } from "../lib/session.ts";
import { makeWav, chunk, smplBody, stereoNoise, fromLatin1, must } from "./helpers.ts";
import { RULES } from "../lib/rules.ts";
import type { DevicePackage, Package, Rule } from "../lib/types.ts";

const mem = (files: Record<string, string | Uint8Array>) =>
	packageFromFiles(
		Object.entries(files).map(([name, data]) => ({
			name,
			size: data.length,
			read: async () => (typeof data === "string" ? fromLatin1(data) : data),
		})),
	);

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

const dual = () => makeWav({ frames: stereoNoise(3, 400).map((f) => [f[0], f[0]]) });
const noYield = { yieldEvery: async () => {} };

async function open(
	files: Record<string, string | Uint8Array>,
	song = must(
		Object.keys(files).find((p) => /^SONGS\/[^/]+\.xml$/i.test(p)),
		"a song",
	),
	opts?: { reserved?: ReadonlySet<string> },
) {
	const pkg = mem(files);
	const a = await analyze(pkg, song, noYield);
	return checkSession(pkg, a, opts);
}

const example = () => open(Object.fromEntries(exampleFiles().map((f) => [f.name, f.data])), "SONGS/DEMO.XML");

test("the song name the page promises is the one the planner writes, when an opened folder holds X OPT already", async () => {
	const s = await open({ "SONGS/X.XML": synthSong(["SAMPLES/k.wav"]), "SAMPLES/k.wav": dual(), "SONGS/X OPT.XML": "written before" });
	assert.equal(s.songName(), "SONGS/X OPT2.XML");
	assert.equal((await s.build(noYield)).songName, s.songName());

	const reserved = new Set(["songs/x opt2.xml"]); // a zip made from the card earlier
	const r = await open({ "SONGS/X.XML": synthSong(["SAMPLES/k.wav"]), "SAMPLES/k.wav": dual(), "SONGS/X OPT.XML": "written before" }, "SONGS/X.XML", { reserved });
	assert.equal(r.songName(), "SONGS/X OPT3.XML");
	assert.equal((await r.build(noYield)).songName, "SONGS/X OPT3.XML");
	reserved.add("songs/x opt3.xml"); // the page owns the set: a name it records counts at once
	assert.equal(r.songName(), "SONGS/X OPT4.XML");

	r.setReplace({ replaceSong: true });
	assert.equal(r.songName(), "SONGS/X.XML");
	assert.equal((await r.build(noYield)).songName, "SONGS/X.XML");
});

test("the fixes start ticked as the rules say; a format fix comes with any other fix on its file and can't be unticked", async () => {
	const s = await example();
	const hat = (rule: string) => s.fixes.find((f) => f.rule === rule && f.file === "SAMPLES/DEMO/Hat float.wav");
	for (const f of s.fixes) assert.equal(s.isTicked(f.id), f.defaultOn, f.id);

	// Hat float.wav: 16-bit and format fixes. Untick both: the format fix comes back while 16-bit is ticked.
	const [bits, format] = [hat("F-bits"), hat("F-format")];
	assert.ok(bits && format);
	assert.ok(s.isImplied(format.id));
	s.tick(format.id, false);
	assert.ok(s.isTicked(format.id), "an implied fix stays ticked");
	s.tick(bits.id, false);
	assert.ok(!s.isTicked(bits.id));
	assert.ok(s.isTicked(format.id), "unticking the other fix doesn't untick the format fix");
	assert.ok(!s.isImplied(format.id));
	s.tick(format.id, false);
	assert.ok(!s.isTicked(format.id), "on its own it can be unticked");
	s.tick(bits.id, true);
	assert.ok(s.isTicked(format.id), "ticking 16-bit ticks the format fix again");

	const key = s.key();
	s.tick("A-unison:0", true); // not a fix: nothing changes
	assert.equal(s.key(), key);
	s.setReplace({ replaceSamples: true });
	assert.notEqual(s.key(), key, "the replace options are part of the choice");
	s.setReplace({ replaceSamples: false });
	assert.equal(s.key(), key);
});

test("the size estimate is the size the planner writes", async () => {
	const s = await example();
	const check = async (label: string) => {
		const out = await s.build(noYield);
		const sizes = new Map(out.entries.map((e) => [e.name, e.data.length]));
		const changes = out.changes.filter((c) => c.fixes.length);
		assert.ok(changes.length, label);
		for (const c of changes) assert.equal(s.sizeOf(c.from), sizes.get(c.to), `${label}: ${c.from}`);
		const unchanged = [...s.analysis.files.values()].filter((f) => !changes.some((c) => c.from === f.path));
		for (const f of unchanged) assert.equal(s.sizeOf(f.path), f.size, `${label}: ${f.path} unchanged`);
		const { before, after } = s.summary();
		assert.equal(
			before,
			[...s.analysis.files.values()].reduce((n, f) => n + f.size, 0),
		);
		assert.equal(
			after,
			[...s.analysis.files.values()].reduce((n, f) => n + (sizes.get(changes.find((c) => c.from === f.path)?.to ?? "") ?? f.size), 0),
		);
	};
	await check("default fixes");
	for (const f of s.fixes) s.tick(f.id, true);
	await check("every fix");

	// a kept smpl chunk, and an odd-length data chunk (24-bit mono, an odd number of frames) padded to even
	const odd = makeWav({ frames: stereoNoise(5, 4801, -8000000, 8000000).map((f) => [f[0]]), bits: 24, rate: 48000, before: [chunk("smpl", smplBody({ rate: 48000, loops: [[100, 4000]] }))] });
	const t = await open({ "SONGS/O.XML": synthSong(["SAMPLES/odd.wav"]), "SAMPLES/odd.wav": odd });
	t.tick(must(t.fixes.find((f) => f.rule === "F-bits")).id, false);
	const out = await t.build(noYield);
	const conv = must(out.entries.find((e) => e.kind === "converted"));
	assert.equal(conv.data.length % 2, 0);
	assert.equal(t.sizeOf("SAMPLES/odd.wav"), conv.data.length);
});

test("the replace options: the samples the planner replaces, and what that does", async () => {
	const s = await example();
	assert.deepEqual(s.replaceEffects(), { samples: [], resampled: [], soundChanged: [], otherSongs: null });
	s.tick(must(s.fixes.find((f) => f.rule === "F-mono-side")).id, true); // Kick left.wav: moves it to the centre
	s.setReplace({ replaceSamples: true });
	const e = s.replaceEffects();
	const out = await s.build(noYield);
	const replaced = out.changes.filter((c) => c.replaced).map((c) => c.from);
	assert.deepEqual([...e.samples].sort(), [...replaced].sort());
	assert.ok(!e.samples.includes("SAMPLES/DEMO/Pad R&B.aif"), "an AIFF gets a new name, so its original stays");
	assert.ok(out.changes.some((c) => c.from === "SAMPLES/DEMO/Pad R&B.aif" && /_OPT_[0-9A-F]{8}\.wav$/.test(c.to)));
	assert.deepEqual(e.samples, ["SONGS/DEMO/DEMO_Perc_Clap.wav", "SAMPLES/DEMO/Loop 48k.wav", "SAMPLES/DEMO/Kick left.wav", "SAMPLES/DEMO/Hat float.wav", "SAMPLES/DEMO/Snare.wav"]);
	assert.deepEqual(e.resampled, ["SONGS/DEMO/DEMO_Perc_Clap.wav", "SAMPLES/DEMO/Loop 48k.wav"]);
	assert.deepEqual(e.soundChanged, ["SAMPLES/DEMO/Kick left.wav"]);
	assert.equal(e.otherSongs, null, "unknown until the other songs are read");
});

test("reading the other songs adds who else uses the samples and keeps the choice", async () => {
	const files = {
		"SONGS/A.XML": synthSong(["SAMPLES/k.wav", "SAMPLES/t.wav"]),
		"SONGS/B.XML": synthSong(["SAMPLES/k.wav"]),
		"SAMPLES/k.wav": dual(),
		"SAMPLES/t.wav": makeWav({ frames: stereoNoise(4, 300).map((f) => [f[0]]), rate: 48000, bits: 24 }),
	};
	const s = await open(files, "SONGS/A.XML");
	const bits = must(s.fixes.find((f) => f.rule === "F-bits"));
	s.tick(bits.id, false);
	const key = s.key();
	const before = s.summary();
	s.setOtherUsers(await otherSongUsers(s.pkg, s.analysis));
	assert.equal(s.key(), key, "the choice stays");
	assert.notEqual(s.summary(), before, "worked out again");
	const shared = s.findings.filter((f) => f.rule === "A-shared");
	assert.deepEqual(
		shared.map((f) => f.file),
		["SAMPLES/k.wav"],
	);
	assert.deepEqual(s.summary().shared, ["SAMPLES/k.wav"]);
	assert.ok(s.summary().advice.some((g) => g.rule === "A-shared"));
	s.setReplace({ replaceSamples: true });
	assert.deepEqual(s.replaceEffects().otherSongs, ["SONGS/B.XML"]);
});

test("the summary: what the ticked fixes do, and what's left over", async () => {
	const s = await example();
	const sum = s.summary();
	assert.equal(s.summary(), sum, "worked out once per choice");
	assert.equal(s.replaceEffects(), s.replaceEffects(), "so are the replace effects");
	assert.deepEqual(
		sum.errors.map((f) => f.rule),
		["E-missing", "E-unloadable"],
	);
	assert.equal(sum.soundChanging, 0);
	assert.equal(sum.shared, null, "unknown until the other songs are read");
	assert.deepEqual(sum.restored, ["SAMPLES/DEMO/Snare.wav"]);
	assert.ok(!sum.converted.some((c) => c.path === "SAMPLES/DEMO/Snare.wav"));
	for (const c of sum.converted) assert.equal(c.after, s.sizeOf(c.path), c.path);
	assert.deepEqual(sum.left, { missing: 1, stuck: 0, unticked: 0 });
	assert.deepEqual(sum.changesSound, []);
	const snare = must(s.fixes.find((f) => f.restores));
	s.tick(snare.id, false);
	assert.deepEqual(s.summary().left, { missing: 1, stuck: 0, unticked: 1 });
	assert.deepEqual(s.summary().restored, []);
	assert.ok(s.summary().after < s.summary().before);
	assert.ok(s.summary().advice.length);
});

test("a missing sample says where it's missing from: the card, over USB", async () => {
	const pkg = mem({ "SONGS/M.XML": synthSong(["SAMPLES/gone.wav"]) });
	const a = await analyze(pkg, "SONGS/M.XML", noYield);
	assert.equal(a.onCard, false);
	assert.match(must(checkSession(pkg, a).findings.find((f) => f.rule === "E-missing")).message, /in what you opened/);
	// A files package that says it's the card: device is all analyze() and the rules read of it (no prepare, so no
	// listing), so the rest of a device package isn't needed.
	const card: Package = { ...pkg, device: true } as unknown as DevicePackage;
	const b = await analyze(card, "SONGS/M.XML", noYield);
	assert.equal(b.onCard, true);
	assert.match(must(checkSession(card, b).findings.find((f) => f.rule === "E-missing")).message, /isn't on the card/);
});

test("a song without a tempo still leaves out the sounds no clip plays", async () => {
	const song = '<song><instruments><sound name="PAD"><osc1 type="saw"/><unison num="4"/></sound><sound name="LEAD"><osc1 type="saw"/></sound></instruments></song>';
	const s = await open({ "SONGS/N.XML": song });
	assert.equal(s.analysis.scan.samplesPerTick, null);
	assert.deepEqual(
		s.findings.filter((f) => f.kind === "advice").map((f) => f.rule),
		["A-unison"],
	);
	assert.deepEqual(s.summary().advice, [], "no card: the page says nothing stands out, not “Change these” over an empty list");
});

test("other songs read, none shares a sample: no other songs, and nothing shared", async () => {
	const files = {
		"SONGS/A.XML": synthSong(["SAMPLES/k.wav"]),
		"SONGS/B.XML": synthSong(["SAMPLES/other.wav"]),
		"SAMPLES/k.wav": dual(),
		"SAMPLES/other.wav": dual(),
	};
	const s = await open(files, "SONGS/A.XML");
	s.setReplace({ replaceSamples: true });
	assert.equal(s.replaceEffects().otherSongs, null);
	s.setOtherUsers(await otherSongUsers(s.pkg, s.analysis));
	assert.deepEqual(s.replaceEffects().samples, ["SAMPLES/k.wav"]);
	assert.deepEqual(s.replaceEffects().otherSongs, []);
	assert.deepEqual(s.summary().shared, []);
});

test("reading the other songs: a fix that only then appears starts as the rules say; the rest keep their ticks", async () => {
	// a table with a fix that fires only once the other songs are known, ticked by default
	const late: Rule = {
		id: "F-bits",
		kind: "fix",
		title: "Late",
		gist: "a fix that waits for the other songs.",
		when: "Once the other songs are read, for a test.",
		ticked: true,
		cite: "test",
		detect: (a, _earlier, { otherUsers }) =>
			otherUsers ? [...a.files.values()].map((f) => ({ file: f.path, label: "late", message: "", saves: [], changesSound: false, defaultOn: true, apply: () => {} })) : [],
	};
	const rules = [...RULES.filter((r) => r.id !== "F-bits"), late];
	const files = { "SONGS/A.XML": synthSong(["SAMPLES/k.wav"]), "SAMPLES/k.wav": dual() };
	const pkg = mem(files);
	const s = checkSession(pkg, await analyze(pkg, "SONGS/A.XML", noYield), { rules });
	const mono = must(s.fixes.find((f) => f.rule === "F-mono-safe"));
	s.tick(mono.id, false);
	assert.ok(!s.fixes.some((f) => f.rule === "F-bits"));
	s.setOtherUsers(new Map());
	assert.ok(!s.isTicked(mono.id), "unticked before, unticked after");
	assert.ok(s.isTicked(must(s.fixes.find((f) => f.rule === "F-bits")).id), "the new fix starts ticked, as its defaultOn says");
});
