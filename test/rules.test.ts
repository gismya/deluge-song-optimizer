import { test } from "node:test";
import assert from "node:assert/strict";
import { runRules, RULES } from "../lib/rules.ts";
import { citeParts, FIRMWARE_COMMIT } from "../lib/firmware.ts";
import { parseXml } from "../lib/xml.ts";
import { parseAudio } from "../lib/audio.ts";
import { soundRecords } from "../lib/load.ts";
import { adviceGroups } from "../lib/report.ts";
import { first, must } from "./helpers.ts";
import type { AdviceFinding, Analysis, AnalysisFile, AudioClipInfo, AudioInfo, ClipInfo, Finding, ResolvedRef, Rule, RuleId, Sound } from "../lib/types.ts";
import type { XmlNode } from "../lib/xml.ts";

const node = (xml: string): XmlNode => must(parseXml(xml).roots[0]);

// An analysis built for the advice rules: the fields they read as the test sets them, the rest neutral (empty, off or
// null, which the rules read as they read a missing field).
const sound = (name: string, more: Partial<Sound> = {}): Sound => ({
	name,
	node: node("<sound/>"),
	inKit: false,
	kitNode: null,
	kitName: null,
	unison: 1,
	unisonSpread: 0,
	noise: false,
	timeStretch: false,
	polyphonic: "auto",
	mode: "subtractive",
	arp: false,
	arpNotes: { ratchets: false, chords: false },
	delay: { analog: false, on: false },
	filters: { lpf: null, hpf: null },
	release: null,
	env: { decay: null, sustain: null, release: null },
	lpfMode: "24dB",
	modFXType: "none",
	oscTypes: [],
	dx7EngineMode: null,
	voicePriority: 1,
	maxVoices: null,
	pitchMovers: [],
	clips: [],
	loopModes: [],
	...more,
});
const analysis = (sounds: Sound[], more: Partial<Analysis> = {}): Analysis => ({
	songPath: "SONGS/T.XML",
	songText: "",
	scan: { firmwareVersion: null, samplesPerTick: null, refs: [], sounds, audioClips: [], reverbSenders: [], analogDelays: [] },
	sounds,
	audioClips: [],
	refs: [],
	files: new Map(),
	reverbSenders: [],
	analogDelays: [],
	onCard: false,
	...more,
});
// A file's header as parseAudio gives it for an empty file, with these fields
const info = (fields: Partial<AudioInfo>): AudioInfo => ({ ...parseAudio(new Uint8Array(0)), ...fields });
const file = (path: string, fields: Partial<AudioInfo>): AnalysisFile => ({
	path,
	refs: [],
	users: new Set(),
	wavetable: false,
	size: 0,
	info: info(fields),
	problems: [],
	decodable: false,
	stereo: null,
});
const ref = (fields: Partial<ResolvedRef> & Pick<ResolvedRef, "owner" | "path" | "context">): ResolvedRef => ({
	attr: "fileName",
	span: { start: 0, end: 0 },
	form: "attr",
	active: false,
	wavetable: false,
	positions: {},
	resolved: null,
	viaFallback: false,
	...fields,
});
// The findings of an advice rule
const advice = (findings: Finding[], rule: RuleId) => findings.filter((f): f is AdviceFinding => f.kind === "advice" && f.rule === rule);

test("advice says the setting's why once, and each sound it applies to as a subject with a short detail", () => {
	const findings = runRules(
		analysis([
			sound("VOX_D", { timeStretch: true }),
			sound("VOX_D2", { timeStretch: true }),
			sound("PAD", { unison: 4, polyphonic: "poly", arp: true, release: 10 }),
			sound("BASS", { unison: 2 }),
		]),
	);
	const stretch = advice(findings, "A-timestretch");
	assert.deepEqual(
		stretch.map((f) => f.subject),
		["VOX_D", "VOX_D2"],
	);
	const [vox, vox2] = first(stretch, 2);
	assert.match(vox.why ?? "", /most expensive way to play a sample/);
	assert.equal(vox.why, vox2.why, "one explanation for the whole setting");
	assert.doesNotMatch(vox.detail ?? "", /most expensive/, "the per-sound detail doesn't repeat the why");

	const unison = advice(findings, "A-unison");
	assert.deepEqual(
		unison.map((f) => [f.subject, f.detail]),
		[
			["PAD", "UNISON 4"],
			["BASS", "UNISON 2"],
		],
	);
	const [poly] = first(advice(findings, "A-poly"), 1);
	assert.equal(poly.subject, "PAD");
	assert.equal(poly.detail, "arpeggiator on, long release, Max Voices 8");
	assert.match(poly.why ?? "", /MAX VOICES/);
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
		advice(findings, "A-poly").map((f) => [f.subject, f.detail]),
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
	const findings = runRules(analysis([sound("LEAD", { pitchMovers: ["LFO 1", "portamento"] }), sound("KICK", { pitchMovers: [] }), sound("OLD")]));
	const moving = advice(findings, "A-pitch-moves");
	assert.deepEqual(
		moving.map((f) => [f.subject, f.detail]),
		[["LEAD", "LFO 1, portamento"]],
	);
	assert.match(moving[0]?.why ?? "", /INTERPOLATION/);
	assert.match(moving[0]?.why ?? "", /LINEAR/);
});

test("kit rows with no notes: one line per kit, only for kits some clip plays", () => {
	const played: ClipInfo = { section: 0, length: 96, rows: [{ length: null, muted: false, notes: [[0, 24]] }] };
	const empty: ClipInfo = { section: 0, length: 96, rows: [{ length: null, muted: true, notes: [] }] };
	const kitA = node("<kit/>");
	const kitB = node("<kit/>");
	const kitC = node("<kit/>");
	const row = (name: string, kitNode: XmlNode, kitName: string, clips: ClipInfo[]) => sound(name, { inKit: true, kitNode, kitName, clips });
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
		advice(findings, "A-unused-rows").map((f) => [f.subject, f.detail]),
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

test("a cite's firmware references are links to the file and lines at the pinned commit (help.html)", () => {
	const url = (path: string, lines = "") => `https://github.com/gismya/deluge-generative/blob/${FIRMWARE_COMMIT}/src/deluge/${path}${lines}`;
	assert.deepEqual(citeParts("processing/sound/sound.cpp:1612-1644 (a, 2, 3); sound.cpp:1926-1960; model/voice/voice.cpp:581+; sound.h:121, 5-6"), [
		{ text: "processing/sound/sound.cpp:1612-1644", url: url("processing/sound/sound.cpp", "#L1612-L1644") },
		" (a, 2, 3); ",
		{ text: "sound.cpp:1926-1960", url: url("processing/sound/sound.cpp", "#L1926-L1960") },
		"; ",
		{ text: "model/voice/voice.cpp:581", url: url("model/voice/voice.cpp", "#L581") },
		"+; ",
		{ text: "sound.h:121", url: url("processing/sound/sound.h", "#L121") },
		", ",
		{ text: "5-6", url: url("processing/sound/sound.h", "#L5-L6") },
	]);
	assert.deepEqual(citeParts("storage/audio/audio_file.cpp:159-166 (x), 336-340; audio_file_manager.cpp; ff.h:1"), [
		{ text: "storage/audio/audio_file.cpp:159-166", url: url("storage/audio/audio_file.cpp", "#L159-L166") },
		" (x), ",
		{ text: "336-340", url: url("storage/audio/audio_file.cpp", "#L336-L340") },
		"; ",
		{ text: "audio_file_manager.cpp", url: url("storage/audio/audio_file_manager.cpp") },
		"; ",
		{ text: "ff.h:1", url: url("storage/audio/ff.h", "#L1") },
	]);
	assert.deepEqual(citeParts("sound.cpp:12 (no folder before it)"), ["sound.cpp:12 (no folder before it)"]);
	for (const r of RULES) {
		const parts = citeParts(r.cite);
		assert.equal(parts.map((p) => (typeof p === "string" ? p : p.text)).join(""), r.cite, r.id);
		const text = parts.filter((p) => typeof p === "string").join(" ");
		assert.doesNotMatch(text, /\.(cpp|h|c)\b/, `${r.id}: a file name that isn't a link`);
	}
});

test("filters on: open filters first (Y-only first of all), Drive left to its own card; the card leaves a silent sound out", () => {
	const played: ClipInfo[] = [{ section: 0, length: 96, rows: [{ length: null, muted: false, notes: [[0, 24]] }] }];
	const a = analysis([
		sound("SET", { filters: { lpf: "set", hpf: null }, clips: played }),
		sound("CABLE", { filters: { lpf: "cable", hpf: "set" }, clips: played }),
		sound("MORPH", { filters: { lpf: null, hpf: "morph" }, clips: played }),
		sound("DRIVE", { filters: { lpf: "drive", hpf: null }, clips: played }),
		sound("SILENT", { filters: { lpf: "set", hpf: null }, clips: [] }),
		sound("Y", { filters: { lpf: "expression", hpf: null }, clips: played }),
	]);
	const findings = runRules(a);
	assert.deepEqual(
		advice(findings, "A-filters").map((f) => [f.subject, f.detail]),
		[
			["Y", "LPF (open, kept on only by the Y cable)"],
			["MORPH", "HPF (open, kept on by MORPH)"],
			["SET", "LPF"],
			["CABLE", "LPF (open, kept on by a cable), HPF"],
			["SILENT", "LPF"],
		],
	);
	const card = must(adviceGroups(findings, soundRecords(a), new Set()).find((g) => g.rule === "A-filters"));
	assert.deepEqual(
		card.items.map((i) => i.finding.subject),
		["Y", "MORPH", "SET", "CABLE"],
	);
	assert.equal(card.silent, 1, "SILENT has no notes: left out, and counted");
});

test("audio clip stretched in real time: by rate, transpose or a length that doesn't fit the tempo", () => {
	const spt = 22050 / 96; // 120 BPM: a beat is 96 ticks, half a second
	const clip = (name: string, more: Partial<AudioClipInfo>): AudioClipInfo => ({
		name,
		node: node("<audioClip/>"),
		path: `SAMPLES/${name}.wav`,
		pitchSpeedIndependent: true,
		section: 0,
		length: 384,
		start: 0,
		end: null,
		transpose: 0,
		cents: 0,
		delay: { analog: false, on: false },
		...more,
	});
	const clipFile = (name: string, rate: number, frames: number): [string, AnalysisFile] => [
		`SAMPLES/${name}.wav`,
		file(`SAMPLES/${name}.wav`, { rate, frames, channels: 1, bits: 16, container: "wav", formatTag: 1 }),
	];
	const clips = [
		clip("FITS", {}), // 2 s at 44.1 kHz = 4 beats: no stretch
		clip("SLOW", {}), // recorded at a slower tempo
		clip("RATE", {}), // 48 kHz, fits otherwise
		clip("UP", { transpose: 2 }),
		clip("LINKED", { pitchSpeedIndependent: false }), // speeds up like a record: light
		clip("LINKEDUP", { pitchSpeedIndependent: false, cents: 10 }),
	];
	const a = analysis([], {
		scan: { firmwareVersion: null, samplesPerTick: spt, refs: [], sounds: [], audioClips: clips, reverbSenders: [], analogDelays: [] },
		audioClips: clips,
		refs: clips.map((c) => ref({ owner: "audioClip", attr: "filePath", path: c.path, resolved: c.path, context: { kind: "audioClip", name: c.name } })),
		files: new Map([
			clipFile("FITS", 44100, 88200),
			clipFile("SLOW", 44100, 92610),
			clipFile("RATE", 48000, 96000),
			clipFile("UP", 44100, 88200),
			clipFile("LINKED", 44100, 92610),
			clipFile("LINKEDUP", 44100, 88200),
		]),
	});
	const got = advice(runRules(a), "A-clip-stretch").map((f) => [f.subject, f.detail, f.solvedBy]);
	assert.deepEqual(got, [
		["audio clip SLOW", "SLOW.wav: 5% faster to fit the tempo", null],
		["audio clip RATE", "RATE.wav: 48 kHz", "F-rate"], // the 44.1 kHz fix alone takes care of it
		["audio clip UP", "UP.wav: transposed", null],
		["audio clip LINKEDUP", "LINKEDUP.wav: transposed with PITCH/SPEED linked", null],
	]);
});

test("every learn-more link points at the Deluge Community docs", () => {
	for (const r of RULES) {
		if (!r.learnMore) continue;
		assert.match(r.learnMore.url, /^https:\/\/delugecommunity\.com\/[\w/.-]+\/(#[\w-]+)?$/, r.id);
		assert.ok(r.learnMore.label.length > 3, r.id);
	}
});

test("a row whose notes are all muted: not a row with no notes, but the filters card leaves it out as it plays nothing", () => {
	const clip = (muted: boolean, notes: ClipInfo["rows"][number]["notes"]): ClipInfo => ({ section: 0, length: 96, rows: [{ length: null, muted, notes }] });
	const kit = node("<kit/>");
	const row = (name: string, clips: ClipInfo[]) => sound(name, { inKit: true, kitNode: kit, kitName: "808", filters: { lpf: "set", hpf: null }, clips });
	const a = analysis([row("KICK", [clip(false, [[0, 24]])]), row("RIM", [clip(true, [[0, 24]])]), row("COWB", [clip(false, [])])]);
	const findings = runRules(a);
	assert.deepEqual(
		advice(findings, "A-unused-rows").map((f) => f.detail),
		["1 of 3 rows: COWB"],
	);
	const card = must(adviceGroups(findings, soundRecords(a), new Set()).find((g) => g.rule === "A-filters"));
	assert.deepEqual(
		card.items.map((i) => i.finding.subject),
		["KICK"],
	);
	assert.equal(card.silent, 2);
});

test("unison: the stereo files are the sound's own, even when another sound has the same name", () => {
	const kickRef = (soundIndex: number, path: string) => ref({ owner: "osc1", path, active: true, resolved: path, context: { kind: "sound", name: "KICK", inKit: false, soundIndex } });
	const wav = (path: string, channels: number) => file(path, { container: "wav", rate: 44100, frames: 100, channels, bits: 16, dataOffset: 44, formatTag: 1 });
	const a = analysis([sound("KICK", { unison: 2 }), sound("KICK")], {
		refs: [kickRef(0, "SAMPLES/mono.wav"), kickRef(1, "SAMPLES/wide.wav")],
		files: new Map([
			["SAMPLES/mono.wav", wav("SAMPLES/mono.wav", 1)],
			["SAMPLES/wide.wav", wav("SAMPLES/wide.wav", 2)],
		]),
	});
	const unison = advice(runRules(a), "A-unison");
	assert.equal(unison.length, 1);
	assert.deepEqual(unison[0]?.stereoFiles, []);
});

test("voice priority: only a heavy check's finding on a sound that plays counts", () => {
	const playing: Partial<Sound> = { clips: [{ section: 0, length: 96, rows: [{ length: null, muted: false, notes: [[0, 24]] }] }] };
	const priority = (sounds: Sound[]) => runRules(analysis(sounds)).filter((f) => f.rule === "A-priority").length;
	// UNISON 2 is heavy, reverb isn't
	assert.equal(priority([sound("BASS", { unison: 2, ...playing }), sound("PAD", playing)]), 1);
	assert.equal(priority([sound("BASS", { unison: 2 }), sound("PAD", playing)]), 0, "the page leaves a sound no clip plays out of its cards");
	assert.equal(priority([sound("BASS", { unison: 2, ...playing }), sound("PAD", { voicePriority: 2, ...playing })]), 0, "priorities differ already");
	assert.equal(priority([sound("BASS", playing), sound("PAD", playing)]), 0, "nothing heavy");
});

test("every heavy check sits above voice priority, which reads their findings", () => {
	const at = (id: string) => RULES.findIndex((r) => r.id === id);
	const heavy = RULES.filter((r) => r.heavy);
	assert.deepEqual(heavy.map((r) => r.id).sort(), ["A-drive", "A-dx7", "A-grain", "A-many-sounds", "A-poly", "A-timestretch", "A-unison"]);
	for (const r of heavy) {
		assert.equal(r.kind, "advice", r.id);
		assert.ok(at(r.id) < at("A-priority"), r.id);
	}
});

test("the rules table lists errors, then fixes, then advice heaviest first (the page's cards and help.html follow it)", () => {
	const kinds = RULES.map((r) => r.kind);
	assert.deepEqual(
		kinds,
		[...kinds].sort((x, y) => ["error", "fix", "advice"].indexOf(x) - ["error", "fix", "advice"].indexOf(y)),
	);
	assert.deepEqual(
		RULES.filter((r) => r.kind === "advice").map((r) => r.id),
		[
			"A-timestretch",
			"A-clip-stretch",
			"A-unison",
			"A-poly",
			"A-arp-notes",
			"A-pitch-moves",
			"A-delay",
			"A-dx7",
			"A-grain",
			"A-drive",
			"A-filters",
			"A-reverb",
			"A-many-sounds",
			"A-unused-rows",
			"A-priority",
			"A-shared",
		],
	);
});

// A kit row on POLY playing an 8 s one-shot crash with its release at the middle: one 24-tick note per 96-tick clip.
// A one-shot sample ignores note-offs and plays to its end, so each note's voice lasts the whole 8 s.
function oneShotCrash(more: Partial<Sound> = {}) {
	const spt = 22050 / 96; // 120 BPM: a 96-tick clip is half a second
	const playing: ClipInfo[] = [{ section: 0, length: 96, rows: [{ length: null, muted: false, notes: [[0, 24]] }] }];
	const kit = node("<kit/>");
	const crash = sound("CRASH", {
		inKit: true,
		kitNode: kit,
		kitName: "808",
		polyphonic: "poly",
		oscTypes: ["sample"],
		loopModes: ["1"],
		release: 0,
		env: { decay: null, sustain: null, release: 0 },
		clips: playing,
		...more,
	});
	const kick = sound("KICK", { inKit: true, kitNode: kit, kitName: "808", clips: playing });
	const path = "SAMPLES/crash.wav";
	return analysis([crash, kick], {
		scan: { firmwareVersion: null, samplesPerTick: spt, refs: [], sounds: [crash, kick], audioClips: [], reverbSenders: [], analogDelays: [] },
		refs: [ref({ owner: "osc1", path, active: true, resolved: path, context: { kind: "sound", name: "CRASH", inKit: true, soundIndex: 0 } })],
		files: new Map([[path, file(path, { container: "wav", rate: 44100, frames: 8 * 44100, channels: 1, bits: 16, dataOffset: 44, formatTag: 1 })]]),
	});
}

test("voices piling up: a long one-shot sample on POLY plays each note to its end, so its voices stack up", () => {
	const a = oneShotCrash();
	const findings = runRules(a);
	const poly = advice(findings, "A-poly");
	assert.deepEqual(
		poly.map((f) => [f.subject, f.detail]),
		[["CRASH", "long one-shot sample, Max Voices 8"]],
	);
	assert.match(poly[0]?.message ?? "", /plays to its end/);
	assert.equal(advice(findings, "A-priority").length, 1, "a heavy finding on a sound that plays");
	const [crash] = soundRecords(a);
	assert.deepEqual([crash?.avg, crash?.peak], [8, 8], "one voice per half second, each lasting 8 s, up to MAX VOICES");
});

test("voices piling up: a one-shot sample with the arpeggiator has tails, so its release counts", () => {
	const findings = runRules(oneShotCrash({ arp: true }));
	assert.deepEqual(
		advice(findings, "A-poly").map((f) => f.detail),
		["arpeggiator on, long release, Max Voices 8"],
	);
	const short = runRules(oneShotCrash({ arp: true, release: -2147483648, env: { decay: null, sustain: null, release: -2147483648 } }));
	assert.deepEqual(
		advice(short, "A-poly").map((f) => f.detail),
		["arpeggiator on, Max Voices 8"],
	);
});

test("voices piling up: a short one-shot sample doesn't pile up", () => {
	const a = oneShotCrash();
	const f = must(a.files.get("SAMPLES/crash.wav"));
	const short = { ...a, files: new Map([[f.path, { ...f, info: { ...f.info, frames: 0.2 * 44100 } }]]) };
	assert.deepEqual(advice(runRules(short), "A-poly"), []);
});

test("voice priority: many sounds, a heavy check about the song and no sound, is enough", () => {
	const sounds = Array.from({ length: 51 }, (_, i) => sound(`S${i}`));
	const findings = runRules(analysis(sounds));
	assert.equal(advice(findings, "A-many-sounds").length, 1);
	assert.equal(advice(findings, "A-priority").length, 1, "no sound plays, but A-many-sounds is about the song");
});

test("voice priority reads `heavy` from the table runRules runs", () => {
	const playing: Partial<Sound> = { clips: [{ section: 0, length: 96, rows: [{ length: null, muted: false, notes: [[0, 24]] }] }] };
	const a = analysis([sound("BASS", { unison: 2, ...playing }), sound("PAD", playing)]);
	const light = RULES.map((r): Rule => (r.kind === "advice" && r.id === "A-unison" ? { ...r, heavy: false } : r));
	assert.equal(advice(runRules(a), "A-priority").length, 1);
	assert.equal(advice(runRules(a, { rules: light }), "A-priority").length, 0, "unison isn't heavy in this table");
});

test("RuleId is exactly the rules table's ids", () => {
	// a Record over RuleId: a missing or extra id is a type error here, and a table id the type lacks fails below
	const ids: Record<RuleId, true> = {
		"E-missing": true,
		"E-unloadable": true,
		"F-rate": true,
		"F-mono-safe": true,
		"F-mono-side": true,
		"F-mono-stereo": true,
		"F-bits": true,
		"F-format": true,
		"A-timestretch": true,
		"A-clip-stretch": true,
		"A-unison": true,
		"A-poly": true,
		"A-arp-notes": true,
		"A-pitch-moves": true,
		"A-delay": true,
		"A-dx7": true,
		"A-grain": true,
		"A-drive": true,
		"A-filters": true,
		"A-reverb": true,
		"A-many-sounds": true,
		"A-unused-rows": true,
		"A-priority": true,
		"A-shared": true,
	};
	assert.deepEqual(
		Object.keys(ids),
		RULES.map((r) => r.id),
	);
});
