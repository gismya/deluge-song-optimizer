import { test } from "node:test";
import assert from "node:assert/strict";
import { runRules, RULES } from "../lib/rules.ts";

// An analysis with only the fields the advice rules read.
const sound = (name, more = {}) => ({
	name,
	unison: 1,
	timeStretch: false,
	polyphonic: "auto",
	arp: false,
	release: null,
	lpfMode: "24dB",
	modFXType: "none",
	oscTypes: [],
	dx7EngineMode: null,
	voicePriority: "1",
	...more,
});
const analysis = (sounds) => ({ sounds, audioClips: [], refs: [], files: new Map() });

test("advice says the setting's why once, and each sound it applies to as a subject with a short detail", () => {
	const findings = runRules(
		analysis([
			sound("VOX_D", { timeStretch: true }),
			sound("VOX_D2", { timeStretch: true }),
			sound("PAD", { unison: 4, polyphonic: "poly", arp: true, release: 10 }),
			sound("BASS", { unison: 2 }),
		]),
	);
	const stretch = findings.filter((f) => f.rule === "A-timestretch");
	assert.deepEqual(
		stretch.map((f) => f.subject),
		["VOX_D", "VOX_D2"],
	);
	assert.match(stretch[0].why, /most expensive way to play a sample/);
	assert.equal(stretch[0].why, stretch[1].why, "one explanation for the whole setting");
	assert.doesNotMatch(stretch[0].detail ?? "", /most expensive/, "the per-sound detail doesn't repeat the why");

	const unison = findings.filter((f) => f.rule === "A-unison");
	assert.deepEqual(
		unison.map((f) => [f.subject, f.detail]),
		[
			["PAD", "UNISON 4"],
			["BASS", "UNISON 2"],
		],
	);
	const poly = findings.find((f) => f.rule === "A-poly");
	assert.equal(poly.subject, "PAD");
	assert.equal(poly.detail, "arpeggiator on, long release, Max Voices 8");
	assert.match(poly.why, /MAX VOICES/);
});

test("voices piling up: says the current Max Voices, and leaves a sound already capped low alone", () => {
	const findings = runRules(
		analysis([
			sound("OFF", { polyphonic: "poly", arp: true, maxVoices: 127 }),
			sound("SIX", { polyphonic: "poly", release: 10, maxVoices: 6 }),
			sound("CAPPED", { polyphonic: "poly", arp: true, maxVoices: 4 }),
			sound("OLD SONG", { polyphonic: "poly", arp: true, maxVoices: null }),
			sound("DRUM", { polyphonic: "poly", release: 2147483647, env: { decay: -1889785613, sustain: -2147483648, release: 2147483647 } }),
			sound("TOM", { polyphonic: "poly", release: -2147483648, env: { decay: 0, sustain: -2147483648, release: -2147483648 } }),
		]),
	);
	assert.deepEqual(
		findings.filter((f) => f.rule === "A-poly").map((f) => [f.subject, f.detail]),
		[
			["OFF", "arpeggiator on, Max Voices off"],
			["SIX", "long release, Max Voices 6"],
			["OLD SONG", "arpeggiator on, Max Voices 8"],
			["TOM", "long decay, Max Voices 8"],
		],
		"sustain 0 ignores note-offs: DRUM's 0.3 s decay is short whatever its release, TOM's 5 s decay is long",
	);
});

test("samples with moving pitch: one card, the sounds and what moves them", () => {
	const findings = runRules(
		analysis([sound("LEAD", { pitchMovers: ["LFO 1", "portamento"] }), sound("KICK", { pitchMovers: [] }), sound("OLD")]),
	);
	const moving = findings.filter((f) => f.rule === "A-pitch-moves");
	assert.deepEqual(
		moving.map((f) => [f.subject, f.detail]),
		[["LEAD", "LFO 1, portamento"]],
	);
	assert.match(moving[0].why, /INTERPOLATION/);
	assert.match(moving[0].why, /LINEAR/);
});

test("kit rows with no notes: one line per kit, only for kits some clip plays", () => {
	const played = { section: 0, length: 96, rows: [{ length: null, muted: false, notes: [[0, 24]] }] };
	const empty = { section: 0, length: 96, rows: [{ length: null, muted: true, notes: [] }] };
	const kitA = {};
	const kitB = {};
	const kitC = {};
	const row = (name, kitNode, kitName, clips) => sound(name, { inKit: true, kitNode, kitName, clips });
	const findings = runRules(
		analysis([
			row("KICK", kitA, "808", [played]),
			row("CLAP", kitA, "808", [empty]),
			row("COWB", kitA, "808", []),
			row("HAT", kitB, "UNMATCHED", []),
			row("RIDE", kitC, "SILENT", [empty]),
			row("CRASH", kitC, "SILENT", [empty]),
			sound("PAD", { clips: [] }),
		]),
	);
	assert.deepEqual(
		findings.filter((f) => f.rule === "A-unused-rows").map((f) => [f.subject, f.detail]),
		[
			["808", "2 of 3 rows: CLAP, COWB"],
			["SILENT", "none of its 2 rows has notes"],
		],
		"an empty or missing row in a played kit; a kit no clip matched, and synths, are left alone",
	);
});

test("every rule has its help lines (help.html)", () => {
	assert.equal(new Set(RULES.map((r) => r.id)).size, RULES.length);
	for (const r of RULES) {
		assert.ok(["error", "fix", "advice"].includes(r.kind), r.id);
		assert.ok(r.title && r.cite, r.id);
		assert.ok(typeof r.when === "string" && r.when.length > 20 && r.when.endsWith("."), `${r.id}: when`);
		assert.ok(typeof r.gist === "string" && r.gist.split(" ").length <= 12 && r.gist.endsWith("."), `${r.id}: gist`);
		assert.equal(r.kind === "fix", typeof r.ticked === "boolean", `${r.id}: ticked`);
	}
});

test("filters on: sounds with notes, open filters first (Y-only first of all), Drive left to its own card", () => {
	const played = [{ rows: [{ notes: [[0, 24]] }] }];
	const a = {
		sounds: [
			sound("SET", { filters: { lpf: "set", hpf: null }, clips: played }),
			sound("CABLE", { filters: { lpf: "cable", hpf: "set" }, clips: played }),
			sound("MORPH", { filters: { lpf: null, hpf: "morph" }, clips: played }),
			sound("DRIVE", { filters: { lpf: "drive", hpf: null }, clips: played }),
			sound("SILENT", { filters: { lpf: "set", hpf: null }, clips: [] }),
			sound("Y", { filters: { lpf: "expression", hpf: null }, clips: played }),
		],
		audioClips: [],
		refs: [],
		files: new Map(),
	};
	const got = runRules(a).filter((f) => f.rule === "A-filters").map((f) => [f.subject, f.detail]);
	assert.deepEqual(got, [
		["Y", "LPF (open, kept on only by the Y cable)"],
		["MORPH", "HPF (open, kept on by MORPH)"],
		["SET", "LPF"],
		["CABLE", "LPF (open, kept on by a cable), HPF"],
	]);
});

test("audio clip stretched in real time: by rate, transpose or a length that doesn't fit the tempo", () => {
	const spt = 22050 / 96; // 120 BPM: a beat is 96 ticks, half a second
	const clip = (name, more) => ({ name, path: `SAMPLES/${name}.wav`, pitchSpeedIndependent: true, length: 384, start: 0, end: null, transpose: 0, cents: 0, ...more });
	const file = (name, rate, frames) => [`SAMPLES/${name}.wav`, { path: `SAMPLES/${name}.wav`, problems: [], users: new Set(), info: { rate, frames, channels: 1, bits: 16, container: "wav", formatTag: 1 } }];
	const clips = [
		clip("FITS", {}), // 2 s at 44.1 kHz = 4 beats: no stretch
		clip("SLOW", {}), // recorded at a slower tempo
		clip("RATE", {}), // 48 kHz, fits otherwise
		clip("UP", { transpose: 2 }),
		clip("LINKED", { pitchSpeedIndependent: false }), // speeds up like a record: light
		clip("LINKEDUP", { pitchSpeedIndependent: false, cents: 10 }),
	];
	const a = {
		scan: { samplesPerTick: spt },
		sounds: [],
		audioClips: clips,
		refs: clips.map((c) => ({ owner: "audioClip", path: c.path, resolved: c.path })),
		files: new Map([file("FITS", 44100, 88200), file("SLOW", 44100, 92610), file("RATE", 48000, 96000), file("UP", 44100, 88200), file("LINKED", 44100, 92610), file("LINKEDUP", 44100, 88200)]),
	};
	const got = runRules(a).filter((f) => f.rule === "A-clip-stretch").map((f) => [f.subject, f.detail, f.solvedBy]);
	assert.deepEqual(got, [
		["audio clip SLOW", "SLOW.wav: 5% faster to fit the tempo", null],
		["audio clip RATE", "RATE.wav: 48 kHz", "F-rate"], // the 44.1 kHz fix alone takes care of it
		["audio clip UP", "UP.wav: transposed", null],
		["audio clip LINKEDUP", "LINKEDUP.wav: transposed with PITCH/SPEED linked", null],
	]);
});

test("every learn-more link points at the Deluge Community docs", () => {
	for (const r of RULES.filter((x) => x.learnMore)) {
		assert.match(r.learnMore.url, /^https:\/\/delugecommunity\.com\/[\w/.-]+\/(#[\w-]+)?$/, r.id);
		assert.ok(r.learnMore.label.length > 3, r.id);
	}
});

test("a row whose notes are all muted: not a row with no notes, but the filters card leaves it out as it plays nothing", () => {
	const clip = (muted, notes) => ({ section: 0, length: 96, rows: [{ length: null, muted, notes }] });
	const kit = {};
	const row = (name, clips) => sound(name, { inKit: true, kitNode: kit, kitName: "808", filters: { lpf: "set", hpf: null }, clips });
	const findings = runRules(analysis([row("KICK", [clip(false, [[0, 24]])]), row("RIM", [clip(true, [[0, 24]])]), row("COWB", [clip(false, [])])]));
	assert.deepEqual(
		findings.filter((f) => f.rule === "A-unused-rows").map((f) => f.detail),
		["1 of 3 rows: COWB"],
	);
	assert.deepEqual(
		findings.filter((f) => f.rule === "A-filters").map((f) => f.subject),
		["KICK"],
	);
});

test("unison: the stereo files are the sound's own, even when another sound has the same name", () => {
	const ref = (soundIndex, path) => ({ active: true, resolved: path, positions: {}, context: { kind: "sound", name: "KICK", soundIndex } });
	const info = (channels) => ({ problems: [], users: new Set(), info: { container: "wav", rate: 44100, frames: 100, channels, bits: 16, dataOffset: 44, formatTag: 1 } });
	const a = {
		sounds: [sound("KICK", { unison: 2 }), sound("KICK")],
		audioClips: [],
		refs: [ref(0, "SAMPLES/mono.wav"), ref(1, "SAMPLES/wide.wav")],
		files: new Map([["SAMPLES/mono.wav", info(1)], ["SAMPLES/wide.wav", info(2)]]),
	};
	const unison = runRules(a).filter((f) => f.rule === "A-unison");
	assert.equal(unison.length, 1);
	assert.deepEqual(unison[0].stereoFiles, []);
});

test("voice priority: only a heavy check's finding on a sound that plays counts", () => {
	const playing = { clips: [{ section: 0, length: 96, rows: [{ length: null, muted: false, notes: [[0, 24]] }] }] };
	const priority = (sounds) => runRules(analysis(sounds)).filter((f) => f.rule === "A-priority").length;
	// UNISON 2 is heavy, reverb isn't
	assert.equal(priority([sound("BASS", { unison: 2, ...playing }), sound("PAD", playing)]), 1);
	assert.equal(priority([sound("BASS", { unison: 2 }), sound("PAD", playing)]), 0, "the page leaves a sound no clip plays out of its cards");
	assert.equal(priority([sound("BASS", { unison: 2, ...playing }), sound("PAD", { voicePriority: "2", ...playing })]), 0, "priorities differ already");
	assert.equal(priority([sound("BASS", playing), sound("PAD", playing)]), 0, "nothing heavy");
});

test("every heavy check sits above voice priority, which reads their findings", () => {
	const at = (id) => RULES.findIndex((r) => r.id === id);
	const heavy = RULES.filter((r) => r.heavy);
	assert.deepEqual(heavy.map((r) => r.id).sort(), ["A-drive", "A-dx7", "A-grain", "A-many-sounds", "A-poly", "A-timestretch", "A-unison"]);
	for (const r of heavy) {
		assert.equal(r.kind, "advice", r.id);
		assert.ok(at(r.id) < at("A-priority"), r.id);
	}
});

test("the rules table lists errors, then fixes, then advice heaviest first (the page's cards and help.html follow it)", () => {
	const kinds = RULES.map((r) => r.kind);
	assert.deepEqual(kinds, [...kinds].sort((x, y) => ["error", "fix", "advice"].indexOf(x) - ["error", "fix", "advice"].indexOf(y)));
	assert.deepEqual(
		RULES.filter((r) => r.kind === "advice").map((r) => r.id),
		["A-timestretch", "A-clip-stretch", "A-unison", "A-poly", "A-arp-notes", "A-pitch-moves", "A-delay", "A-dx7", "A-grain", "A-drive", "A-filters", "A-reverb", "A-many-sounds", "A-unused-rows", "A-priority", "A-shared"],
	);
});
