import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseSamples, decaySamples, voiceModel, simulate, estimateVoices } from "../lib/load.js";
import { scanSong, rowNotes, parseXml } from "../lib/songxml.js";

test("release times follow the firmware's table: shortest ~6 ms, middle ~2.4 s, longest ~27 s", () => {
	assert.ok(Math.abs(releaseSamples(-2147483648) - 256.5) < 1);
	assert.ok(Math.abs(releaseSamples(0) / 44100 - 2.41) < 0.05);
	assert.ok(Math.abs(releaseSamples(2147483647) / 44100 - 27.2) < 0.5);
	assert.ok(decaySamples(0) > releaseSamples(0), "decay's neutral value is half release's: twice as long");
});

test("note hex: position and length from every per-note width", () => {
	const row = (attr) => parseXml(`<noteRow ${attr}/>`).roots[0];
	const hex = (pos, len) => pos.toString(16).padStart(8, "0") + len.toString(16).padStart(8, "0") + "40" + "40" + "14" + "0000" + "00";
	assert.deepEqual(rowNotes(row(`noteDataWithSplitProb="0x${hex(0, 24)}${hex(96, 24)}"`)), [
		[0, 24],
		[96, 24],
	]);
	assert.deepEqual(rowNotes(row('noteData="0x0000000C0000000C4014"')), [[12, 12]]);
	assert.deepEqual(rowNotes(parseXml("<noteRow><notes><note pos='48' length='6'/></notes></noteRow>").roots[0]), [[48, 6]]);
});

const synth = (more = {}) => ({ oscTypes: ["saw"], loopModes: [], polyphonic: "poly", mode: "subtractive", maxVoices: null, arp: false, env: { release: -2147483648 }, ...more });

test("POLY overlaps long releases up to MAX VOICES; AUTO cuts the releasing ones", () => {
	const notes = Array.from({ length: 4 }, (_, i) => [i * 1000, 100]);
	const longRelease = { env: { release: 0 } }; // ~2.4 s, far past the 4000-sample loop
	const poly = simulate(notes, 4000, voiceModel(synth(longRelease), null));
	assert.equal(poly.peak, 8, "capped at the default 8");
	const capped = simulate(notes, 4000, voiceModel(synth({ ...longRelease, maxVoices: 3 }), null));
	assert.equal(capped.peak, 3);
	const auto = simulate(notes, 4000, voiceModel(synth({ ...longRelease, polyphonic: "auto" }), null));
	assert.equal(auto.peak, 1, "each new note cuts the previous one's release");
	assert.ok(auto.avg > 0.99 && auto.avg <= 1);
	// A chord: AUTO keeps held notes
	const chord = simulate([[0, 2000], [0, 2000], [0, 2000]], 4000, voiceModel(synth({ polyphonic: "auto" }), null));
	assert.equal(chord.peak, 3);
});

test("one-shot samples play to their end whatever the note, and cut each other", () => {
	const hit = { oscTypes: ["sample"], loopModes: ["1"], polyphonic: "auto", mode: "subtractive", env: {} };
	const r = simulate([[0, 10], [2000, 10]], 4000, voiceModel(hit, 3000));
	assert.equal(r.peak, 1);
	// First hit lasts 2000 (cut by the second), second 2000 (cut by the wrapped first): always one voice
	assert.ok(Math.abs(r.avg - 1) < 1e-9);
	const poly = simulate([[0, 10], [2000, 10]], 4000, voiceModel({ ...hit, polyphonic: "poly" }, 3000));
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
	const files = new Map([["SAMPLES/h.wav", { info: { container: "wav", rate: 44100, frames: 1000, channels: 1, bits: 16, dataOffset: 44, formatTag: 1 } }]]);
	const refs = scan.refs.map((r) => ({ ...r, resolved: r.path }));
	const est = estimateVoices({ scan, sounds: scan.sounds, refs, files, audioClips: scan.audioClips });
	const pad = est.sounds.find((s) => s.name === "PAD");
	const hat = est.sounds.find((s) => s.name === "HAT");
	assert.equal(pad.peak, 8, "two notes a loop and a 2.4 s release over a 0.2 s loop: the tails pile up to MAX VOICES");
	assert.ok(hat.avg > 0 && hat.peak === 1);
	assert.equal(est.busiest.section, 1);
	assert.ok(Math.abs(est.busiest.avg - (pad.avg + hat.avg)) < 1e-9);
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
	const clip = (rows) => `<instrumentClip instrumentPresetName="PAD" length="96" section="0"><noteRows>${rows}</noteRows></instrumentClip>`;
	const row = '<noteRow y="60" noteData="0x00000000000000604014"/>'; // one note held the whole loop
	const song = `<song timePerTimerTick="100" timerTickFraction="0">
	<instruments><sound presetName="PAD" polyphonic="poly"><osc1 type="saw"/></sound></instruments>
	<sessionClips>${clip(row)}${clip(row + row.replace('y="60"', 'y="64"'))}</sessionClips>
</song>`;
	const scan = scanSong(song);
	const est = estimateVoices({ scan, sounds: scan.sounds, audioClips: [], refs: [], files: new Map() });
	assert.ok(Math.abs(est.busiest.avg - 2) < 0.1, `the two-note clip alone (plus its short release), not 1 + 2 (got ${est.busiest.avg})`);
});
