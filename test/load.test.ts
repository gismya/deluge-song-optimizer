import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseSamples, decaySamples, voiceModel, simulate, estimateVoices, soundRecords, tailOf } from "../lib/load.ts";
import { scanSong, rowNotes } from "../lib/songxml.ts";
import { parseXml } from "../lib/xml.ts";
import { parseAudio } from "../lib/audio.ts";
import { first, must } from "./helpers.ts";
import type { SoundVoicing } from "../lib/load.ts";
import type { AnalysisFile, Note } from "../lib/types.ts";
import type { XmlNode } from "../lib/xml.ts";

// A complete AudioInfo with these fields (the rest as for an empty file)
const info = (fields: Partial<AnalysisFile["info"]>): AnalysisFile["info"] => ({ ...parseAudio(new Uint8Array(0)), ...fields });

test("release times follow the firmware's table: shortest ~6 ms, middle ~2.4 s, longest ~27 s", () => {
	assert.ok(Math.abs(releaseSamples(-2147483648) - 256.5) < 1);
	assert.ok(Math.abs(releaseSamples(0) / 44100 - 2.41) < 0.05);
	assert.ok(Math.abs(releaseSamples(2147483647) / 44100 - 27.2) < 0.5);
	assert.ok(decaySamples(0) > releaseSamples(0), "decay's neutral value is half release's: twice as long");
});

test("note hex: position and length from every per-note width", () => {
	const row = (attr: string): XmlNode => must(parseXml(`<noteRow ${attr}/>`).roots[0]);
	const hex = (pos: number, len: number) => `${pos.toString(16).padStart(8, "0")}${len.toString(16).padStart(8, "0")}404014000000`;
	assert.deepEqual(rowNotes(row(`noteDataWithSplitProb="0x${hex(0, 24)}${hex(96, 24)}"`)), [
		[0, 24],
		[96, 24],
	]);
	assert.deepEqual(rowNotes(row('noteData="0x0000000C0000000C4014"')), [[12, 12]]);
	assert.deepEqual(rowNotes(must(parseXml("<noteRow><notes><note pos='48' length='6'/></notes></noteRow>").roots[0])), [[48, 6]]);
});

const synth = (more: SoundVoicing = {}): SoundVoicing => ({
	oscTypes: ["saw"],
	loopModes: [],
	polyphonic: "poly",
	mode: "subtractive",
	maxVoices: null,
	arp: false,
	env: { release: -2147483648 },
	...more,
});

test("POLY overlaps long releases up to MAX VOICES; AUTO cuts the releasing ones", () => {
	const notes = Array.from({ length: 4 }, (_, i): Note => [i * 1000, 100]);
	const longRelease = { env: { release: 0 } }; // ~2.4 s, far past the 4000-sample loop
	const poly = simulate(notes, 4000, voiceModel(synth(longRelease), null));
	assert.equal(poly.peak, 8, "capped at the default 8");
	const capped = simulate(notes, 4000, voiceModel(synth({ ...longRelease, maxVoices: 3 }), null));
	assert.equal(capped.peak, 3);
	const auto = simulate(notes, 4000, voiceModel(synth({ ...longRelease, polyphonic: "auto" }), null));
	assert.equal(auto.peak, 1, "each new note cuts the previous one's release");
	assert.ok(auto.avg > 0.99 && auto.avg <= 1);
	// A chord: AUTO keeps held notes
	const chord = simulate(
		[
			[0, 2000],
			[0, 2000],
			[0, 2000],
		],
		4000,
		voiceModel(synth({ polyphonic: "auto" }), null),
	);
	assert.equal(chord.peak, 3);
});

test("one-shot samples play to their end whatever the note, and cut each other", () => {
	const hit = { oscTypes: ["sample"], loopModes: ["1"], polyphonic: "auto", mode: "subtractive", env: {} };
	const r = simulate(
		[
			[0, 10],
			[2000, 10],
		],
		4000,
		voiceModel(hit, 3000),
	);
	assert.equal(r.peak, 1);
	// First hit lasts 2000 (cut by the second), second 2000 (cut by the wrapped first): always one voice
	assert.ok(Math.abs(r.avg - 1) < 1e-9);
	const poly = simulate(
		[
			[0, 10],
			[2000, 10],
		],
		4000,
		voiceModel({ ...hit, polyphonic: "poly" }, 3000),
	);
	assert.equal(poly.peak, 2);
	assert.ok(Math.abs(poly.avg - 1.5) < 1e-9);
});

test("estimateVoices: a kit row and a synth from a song's clips, by section", () => {
	const song = `<song timePerTimerTick="100" timerTickFraction="0">
	<instruments>
		<sound presetName="PAD" polyphonic="poly"><osc1 type="saw"/><defaultParams><envelope1 release="0x00000000"/></defaultParams></sound>
		<kit presetName="K"><soundSources><sound name="HAT" polyphonic="auto"><osc1 type="sample" loopMode="1" fileName="SAMPLES/h.wav"/></sound></soundSources></kit>
	</instruments>
	<sessionClips>
		<instrumentClip instrumentPresetName="PAD" length="96" section="1">
			<noteRows><noteRow y="60" noteData="0x00000000000000184014"/><noteRow y="64" noteData="0x00000000000000184014"/></noteRows>
		</instrumentClip>
		<instrumentClip instrumentPresetName="K" length="96" section="1">
			<noteRows><noteRow drumIndex="0" noteData="0x00000000000000064014000000180000000640140000003000000006401400000048000000064014"/></noteRows>
		</instrumentClip>
	</sessionClips>
</song>`;
	const scan = scanSong(song);
	const files = new Map([["SAMPLES/h.wav", { info: info({ container: "wav", rate: 44100, frames: 1000, channels: 1, bits: 16, dataOffset: 44, formatTag: 1 }), wavetable: false }]]);
	const refs = scan.refs.map((r) => ({ ...r, resolved: r.path, viaFallback: false }));
	const est = estimateVoices({ scan, sounds: scan.sounds, refs, files, audioClips: scan.audioClips });
	assert.ok(est);
	const pad = est.sounds.find((s) => s.name === "PAD");
	const hat = est.sounds.find((s) => s.name === "HAT");
	assert.ok(pad && hat);
	assert.equal(pad.peak, 8, "two notes a loop and a 2.4 s release over a 0.2 s loop: the tails pile up to MAX VOICES");
	assert.ok(hat.avg! > 0 && hat.peak === 1);
	assert.equal(est.busiest?.section, 1);
	assert.ok(Math.abs(est.busiest!.avg - (pad.avg! + hat.avg!)) < 1e-9);
});

test("sustain 0: note-offs are ignored, so the voice plays its whole decay, unless the arpeggiator is on", () => {
	const drum = synth({ env: { decay: -2147483648, sustain: -2147483648, release: 2147483647 } });
	const m = voiceModel(drum, null);
	assert.ok(m.duration(5000) < 600, "a ~12 ms decay ends the voice long before the 27 s release");
	const env = { decay: -1889785613, sustain: -2147483648, release: 2147483647 }; // decay ~0.34 s
	const kick = voiceModel(synth({ env }), null);
	assert.ok(Math.abs(kick.duration(1000) - decaySamples(env.decay)) < 1, "a short note still plays the whole decay");
	const arp = voiceModel(synth({ env, arp: true }), null);
	assert.ok(Math.abs(arp.duration(1000) - (1000 + releaseSamples(env.release))) < 1, "arp: the note-off starts the release");
	assert.ok(Math.abs(arp.duration(20000) - decaySamples(env.decay)) < 1, "arp: the decay ends it first");
});

test("envelope knobs reach the lookup at a quarter scale (the patcher's 2^30 range)", () => {
	assert.ok(Math.abs(releaseSamples(1275068416) / 44100 - 7.3) < 0.1, "knob ~40 is about 7 s, not the 27 s maximum");
	assert.ok(Math.abs(decaySamples(-1889785613) / 44100 - 0.34) < 0.01);
});

test("estimateVoices: a track plays one clip at a time, so a section counts a sound's busiest clip, not the sum", () => {
	const clip = (rows: string) => `<instrumentClip instrumentPresetName="PAD" length="96" section="0"><noteRows>${rows}</noteRows></instrumentClip>`;
	const row = '<noteRow y="60" noteData="0x00000000000000604014"/>'; // one note held the whole loop
	const song = `<song timePerTimerTick="100" timerTickFraction="0">
	<instruments><sound presetName="PAD" polyphonic="poly"><osc1 type="saw"/></sound></instruments>
	<sessionClips>${clip(row)}${clip(row + row.replace('y="60"', 'y="64"'))}</sessionClips>
</song>`;
	const scan = scanSong(song);
	const est = estimateVoices({ scan, sounds: scan.sounds, audioClips: [], refs: [], files: new Map() });
	assert.ok(Math.abs(est!.busiest!.avg - 2) < 0.1, `the two-note clip alone (plus its short release), not 1 + 2 (got ${est!.busiest!.avg})`);
});

// One record per sound (soundRecords): what plays, its tail, its voices and its stereo files, read by the rules and the
// page alike.
const kitSong = `<song timePerTimerTick="100" timerTickFraction="0">
	<instruments>
		<kit presetName="K"><soundSources>
			<sound name="KICK"><osc1 type="sample" loopMode="1" fileName="SAMPLES/k.wav"/></sound>
			<sound name="RIM"><osc1 type="sample" loopMode="1" fileName="SAMPLES/r.wav"/></sound>
			<sound name="COWB"><osc1 type="sample" loopMode="1" fileName="SAMPLES/c.wav"/></sound>
		</soundSources></kit>
	</instruments>
	<sessionClips>
		<instrumentClip instrumentPresetName="K" length="96">
			<noteRows>
				<noteRow drumIndex="0" noteData="0x00000000000000064014"/>
				<noteRow drumIndex="1" muted="1" noteData="0x00000000000000064014"/>
				<noteRow drumIndex="2"/>
			</noteRows>
		</instrumentClip>
	</sessionClips>
</song>`;
const mono = { info: info({ container: "wav", rate: 44100, frames: 1000, channels: 1, bits: 16, dataOffset: 44, formatTag: 1 }), wavetable: false };
const analysisOf = (song: string, files: Map<string, Pick<AnalysisFile, "info" | "wavetable">>) => {
	const scan = scanSong(song);
	return { scan, sounds: scan.sounds, audioClips: scan.audioClips, refs: scan.refs.map((r) => ({ ...r, resolved: r.active ? r.path : null, viaFallback: false })), files };
};

test("plays: a note in a row that isn't muted; a row whose notes are all muted plays nothing but isn't empty", () => {
	const files = new Map(["k", "r", "c"].map((n) => [`SAMPLES/${n}.wav`, mono]));
	const [kick, rim, cowb] = first(soundRecords(analysisOf(kitSong, files)), 3);
	assert.deepEqual([kick.plays, kick.hasNotes], [true, true]);
	assert.deepEqual([rim.plays, rim.hasNotes], [false, true], "a muted row plays nothing (note_row.cpp:2153), but deleting it loses notes");
	assert.deepEqual([cowb.plays, cowb.hasNotes], [false, false]);
	assert.ok(kick.peak === 1 && kick.avg! > 0);
	assert.deepEqual([rim.avg, rim.peak], [0, 0], "no voices from a muted row");
});

test("a sound's record without a tempo still says whether it plays, but has no voice counts", () => {
	const files = new Map(["k", "r", "c"].map((n) => [`SAMPLES/${n}.wav`, mono]));
	const [kick] = first(soundRecords(analysisOf(kitSong.replace(' timePerTimerTick="100"', ""), files)), 1);
	assert.equal(kick.plays, true);
	assert.deepEqual([kick.avg, kick.peak], [null, null]);
});

test("tails: what keeps a voice going after its note, and whether it's long enough to pile voices up", () => {
	const MIN = -2147483648;
	assert.deepEqual(tailOf(synth({ env: { release: 0 } }), null), { kind: "release", long: true }, "release at the middle (~2.4 s)");
	assert.deepEqual(tailOf(synth({ env: { release: MIN } }), null), { kind: "release", long: false });
	assert.deepEqual(tailOf(synth({ release: 10, env: undefined }), null), { kind: "release", long: true }, "the scanned release when there's no envelope");
	// sustain 0 without the arpeggiator: note-offs are ignored and the decay ends the voice, whatever the release
	assert.deepEqual(tailOf(synth({ env: { decay: 0, sustain: MIN, release: MIN } }), null), { kind: "decay", long: true }, "a 5 s decay");
	assert.deepEqual(tailOf(synth({ env: { decay: -1889785613, sustain: MIN, release: 2147483647 } }), null), { kind: "decay", long: false }, "a 0.34 s decay");
	// with the arpeggiator a note-off starts the release, unless a short decay switches the envelope off first
	assert.deepEqual(tailOf(synth({ arp: true, env: { decay: 0, sustain: MIN, release: 0 } }), null), { kind: "release", long: true });
	assert.deepEqual(tailOf(synth({ arp: true, env: { decay: -1889785613, sustain: MIN, release: 0 } }), null), { kind: "release", long: false });
	// a one-shot sample ignores note-offs and plays to its end (sound.cpp:1926), so its release never runs: the sample's
	// length is the tail, long from half a second
	const hit = { oscTypes: ["sample"], loopModes: ["1"], polyphonic: "poly", mode: "subtractive", env: { release: 0 } };
	assert.deepEqual(tailOf(hit, 8 * 44100), { kind: "sample", long: true }, "an 8 s one-shot");
	assert.deepEqual(tailOf(hit, 0.2 * 44100), { kind: "sample", long: false }, "a 0.2 s one-shot");
	assert.deepEqual(tailOf(hit, null), { kind: "sample", long: false }, "no sample to play");
	assert.deepEqual(tailOf({ ...hit, arp: true }, 8 * 44100), { kind: "release", long: true }, "the arpeggiator always has tails");
	assert.deepEqual(tailOf({ ...hit, loopModes: ["0"] }, 8 * 44100), { kind: "release", long: true }, "a sample cut at the note's end has the release");
	// tails are allowed when the synth mode isn't subtractive or the noise is on (sound.cpp:1936-1945), one-shot or not
	assert.deepEqual(tailOf({ ...hit, mode: "ringmod" }, 0.2 * 44100), { kind: "release", long: true }, "ring mod");
	assert.deepEqual(tailOf({ ...hit, noise: true }, 0.2 * 44100), { kind: "release", long: true }, "noise on");
	// SUSTAIN 0: the decay ends the voice, or the sample's end if that comes first
	const decayHit = { ...hit, env: { decay: 0, sustain: MIN, release: MIN } }; // a 5 s decay
	assert.deepEqual(tailOf(decayHit, 8 * 44100), { kind: "decay", long: true });
	assert.deepEqual(tailOf(decayHit, 0.2 * 44100), { kind: "decay", long: false }, "a 0.2 s one-shot ends before its decay");
	assert.deepEqual(tailOf({ ...decayHit, noise: true }, 0.2 * 44100), { kind: "decay", long: true }, "the noise keeps the voice going past the sample");
	// the voice model follows the tail: no release tail, so AUTO cuts each voice at the next note
	assert.equal(voiceModel({ ...hit, polyphonic: "auto" }, 1000).rule, "mono");
	assert.equal(voiceModel({ ...hit, polyphonic: "auto", mode: "ringmod" }, 1000).rule, "auto");
	// a one-shot plays to its end; with tails allowed, the note-off starts the release, and the sample's end still ends it
	assert.equal(voiceModel(hit, 3000).duration(10), 3000);
	assert.equal(voiceModel({ ...hit, mode: "ringmod" }, 3000).duration(10), 3000, "ring mod: the release outlasts the sample");
	assert.equal(voiceModel({ ...hit, mode: "ringmod", env: { release: MIN } }, 3000).duration(10), 10 + releaseSamples(MIN), "ring mod: a short release ends it first");
	assert.ok(voiceModel({ ...hit, noise: true }, 3000).duration(10) > 3000, "noise on: the voice lasts the note and its release");
	assert.equal(voiceModel(synth({ polyphonic: "auto", env: { decay: 0, sustain: MIN } }), null).rule, "mono");
	assert.equal(voiceModel(synth({ polyphonic: "auto", env: { release: 0 } }), null).rule, "auto");
});

test("stereo files: the stereo samples a sound plays, matched by the sound, not by its name", () => {
	const song = kitSong.replace('<sound name="RIM">', '<sound name="KICK">').replace('<noteRow drumIndex="1" muted="1"', '<noteRow drumIndex="1"');
	const stereo = { ...mono, info: { ...mono.info, channels: 2 } };
	const files = new Map([
		["SAMPLES/k.wav", mono],
		["SAMPLES/r.wav", stereo],
		["SAMPLES/c.wav", stereo],
	]);
	const [kick, kick2, cowb] = first(soundRecords(analysisOf(song, files)), 3);
	assert.deepEqual(kick.stereoFiles, [], "the first KICK plays a mono file, whatever the other KICK plays");
	assert.deepEqual(kick2.stereoFiles, ["SAMPLES/r.wav"]);
	assert.deepEqual(cowb.stereoFiles, ["SAMPLES/c.wav"]);
});

test("stereo files: a wavetable renders mono and no stereo fix touches it, so it isn't one", () => {
	const song = kitSong.replace('<osc1 type="sample" loopMode="1" fileName="SAMPLES/k.wav"/>', '<osc1 type="wavetable" fileName="SAMPLES/k.wav"/>');
	const stereo = { ...mono, info: { ...mono.info, channels: 2 } };
	const files = new Map([
		["SAMPLES/k.wav", stereo], // a wavetable oscillator's file
		["SAMPLES/r.wav", { ...stereo, wavetable: true }], // a file with a wavetable chunk, played by a sample oscillator
		["SAMPLES/c.wav", stereo],
	]);
	const [kick, rim, cowb] = first(soundRecords(analysisOf(song, files)), 3);
	assert.deepEqual([kick.stereoFiles, rim.stereoFiles, cowb.stereoFiles], [[], [], ["SAMPLES/c.wav"]]);
});

test("a voice simulation that fails leaves the records without voice counts, and the estimate out", () => {
	const a = analysisOf(kitSong, new Map(["k", "r", "c"].map((n) => [`SAMPLES/${n}.wav`, mono])));
	const notes = must(a.sounds[0]?.clips[0]?.rows[0]).notes;
	notes[Symbol.iterator] = () => {
		throw new Error("a note the simulation can't read");
	};
	const warn = console.warn;
	const warned: unknown[] = [];
	console.warn = (...args: unknown[]) => warned.push(args);
	try {
		const [kick, rim, cowb] = first(soundRecords(a), 3);
		assert.deepEqual(
			[kick, rim, cowb].map((r) => [r.plays, r.hasNotes, r.avg, r.peak]),
			[
				[true, true, null, null],
				[false, true, null, null],
				[false, false, null, null],
			],
		);
		assert.deepEqual(kick.tail, { kind: "sample", long: false });
		assert.deepEqual(kick.stereoFiles, []);
		assert.equal(estimateVoices(a), null);
		assert.equal(warned.length, 1, "said once");
	} finally {
		console.warn = warn;
	}
});
