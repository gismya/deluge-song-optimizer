import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseXml, field, spliceText } from "../lib/xml.ts";
import { scanSong } from "../lib/songxml.ts";
import { paramValues } from "../lib/params.ts";
import { latin1, first, must } from "./helpers.ts";
import type { Span } from "../lib/xml.ts";

const kitSong = latin1(readFileSync(new URL("./fixtures/kit_song.XML", import.meta.url)));
const at = (text: string, span: Span) => text.slice(span.start, span.end);

test("parseXml reads attributes in either quote style and element text", () => {
	const t = `<?xml version="1.0"?>\n<a x="1" y='two'><b>text & more</b><c/></a>`;
	const { roots } = parseXml(t);
	assert.equal(roots.length, 1);
	const [a] = first(roots, 1);
	assert.equal(a.name, "a");
	assert.equal(field(a, "x")?.value, "1");
	assert.equal(field(a, "y")?.value, "two");
	const b = field(a, "b");
	assert.ok(b);
	assert.equal(b.value, "text & more");
	assert.equal(b.form, "element");
	assert.equal(at(t, b), "text & more");
	assert.equal(a.children.map((c) => c.name).join(), "b,c");
});

test("parseXml tolerates several top-level elements and a raw & in attributes", () => {
	const t = `<firmwareVersion>2.1.0</firmwareVersion>\n<earliestCompatibleFirmware>2.0</earliestCompatibleFirmware>\n<song name="R&B"><x/></song>\n`;
	const { roots } = parseXml(t);
	assert.deepEqual(
		roots.map((r) => r.name),
		["firmwareVersion", "earliestCompatibleFirmware", "song"],
	);
	assert.equal(field(roots[2], "name")?.value, "R&B");
});

test("kit_song: finds every sample reference, attribute form, with value positions", () => {
	const s = scanSong(kitSong);
	const active = s.refs.filter((r) => r.active && r.path !== "");
	assert.deepEqual(
		active.map((r) => `${r.owner}:${r.path}`),
		[
			"osc1:SAMPLES/MONOTEST/KICK.WAV",
			"osc1:SAMPLES/MONOTEST/SHARED.WAV",
			"osc1:SAMPLES/MONOTEST/ST16.WAV",
			"osc1:SAMPLES/MONOTEST/ST16.WAV",
			"audioClip:SAMPLES/MONOTEST/ST16.WAV",
			"audioClip:SAMPLES/MONOTEST/ST16.WAV",
			"audioClip:SAMPLES/MONOTEST/ST24R.WAV",
			"audioClip:SAMPLES/MONOTEST/LONG.WAV",
		],
	);
	for (const r of active) assert.equal(at(kitSong, r.span), r.path, "span covers exactly the path");
	const kick = must(active[0]);
	assert.equal(kick.positions.startSamplePos?.value, 0);
	assert.equal(kick.positions.endSamplePos?.value, 440999955);
	assert.equal(at(kitSong, kick.positions.endSamplePos!), "440999955");
	assert.equal(kick.context.kind, "sound");
	assert.equal(kick.context.name, "KICK");
	const synth = must(active[2]);
	assert.deepEqual([synth.positions.startSamplePos?.value, synth.positions.endSamplePos?.value], [500, 25000]);
	const aud3 = must(active[6]);
	assert.equal(aud3.context.kind, "audioClip");
	assert.equal(aud3.context.name, "AUD3");
	assert.deepEqual([aud3.positions.startSamplePos?.value, aud3.positions.endSamplePos?.value], [0, 25013]);
	assert.equal(at(kitSong, aud3.positions.endSamplePos!), "25013");
});

test("kit_song: lists the sounds with their cost signals", () => {
	const s = scanSong(kitSong);
	const names = s.sounds.map((x) => x.name);
	assert.ok(names.includes("KICK") && names.includes("SNARE"));
	const kick = s.sounds.find((x) => x.name === "KICK");
	assert.ok(kick);
	assert.equal(kick.polyphonic, "auto");
	assert.equal(kick.unison, 1);
	assert.equal(kick.inKit, true);
	assert.equal(s.firmwareVersion, "c1.4.0");
	assert.ok(s.audioClips.length >= 4);
});

const elementSong = `<?xml version="1.0" encoding="UTF-8"?>
<firmwareVersion>3.1.5</firmwareVersion>
<earliestCompatibleFirmware>3.0.0</earliestCompatibleFirmware>
<song>
	<instruments>
		<sound>
			<name>PAD</name>
			<polyphonic>poly</polyphonic>
			<osc1>
				<type>sample</type>
				<sampleRanges>
					<sampleRange>
						<rangeTopNote>60</rangeTopNote>
						<fileName>SAMPLES/Pads/R&B low.wav</fileName>
						<zone>
							<startSamplePos>100</startSamplePos>
							<endSamplePos>48000</endSamplePos>
							<startLoopPos>1000</startLoopPos>
							<endLoopPos>40000</endLoopPos>
						</zone>
					</sampleRange>
					<sampleRange fileName='SAMPLES/Pads/high.wav'>
						<zone startSamplePos="0" endSamplePos="9999999"/>
					</sampleRange>
				</sampleRanges>
			</osc1>
			<osc2>
				<type>wavetable</type>
				<fileName>SAMPLES/WAVETABLES/Basic.wav</fileName>
			</osc2>
			<unison><num>4</num><spread>0x10000000</spread></unison>
		</sound>
		<sound name="OLD" fileName="SAMPLES/old.wav"><zone><startMilliseconds>0</startMilliseconds></zone></sound>
		<sound name="SAW">
			<osc1 type="saw" fileName="SAMPLES/stale.wav"/>
		</sound>
	</instruments>
</song>
`;

test("official element form, sampleRanges, wavetables, old sound-level fileName, stale fileName", () => {
	const s = scanSong(elementSong);
	const refs = s.refs.map((r) => ({ owner: r.owner, path: r.path, wt: r.wavetable, active: r.active }));
	assert.deepEqual(refs, [
		{ owner: "sampleRange", path: "SAMPLES/Pads/R&B low.wav", wt: false, active: true },
		{ owner: "sampleRange", path: "SAMPLES/Pads/high.wav", wt: false, active: true },
		{ owner: "osc2", path: "SAMPLES/WAVETABLES/Basic.wav", wt: true, active: true },
		{ owner: "sound", path: "SAMPLES/old.wav", wt: false, active: true },
		{ owner: "osc1", path: "SAMPLES/stale.wav", wt: false, active: false },
	]);
	const low = must(s.refs[0]);
	assert.equal(at(elementSong, low.span), "SAMPLES/Pads/R&B low.wav");
	assert.deepEqual(
		Object.fromEntries(Object.entries(low.positions).map(([k, v]) => [k, v.value])),
		{ startSamplePos: 100, endSamplePos: 48000, startLoopPos: 1000, endLoopPos: 40000 },
	);
	assert.equal(at(elementSong, low.positions.endLoopPos!), "40000");
	assert.equal(s.refs[1]?.positions.endSamplePos?.value, 9999999);
	assert.equal(s.firmwareVersion, "3.1.5");
	const pad = s.sounds.find((x) => x.name === "PAD");
	assert.ok(pad);
	assert.equal(pad.unison, 4);
	assert.equal(pad.polyphonic, "poly");
});

test("spliceText replaces only the given spans; untouched bytes stay identical", () => {
	const s = scanSong(kitSong);
	const aud3 = s.refs.find((r) => r.path.endsWith("ST24R.WAV"));
	assert.ok(aud3);
	const end = aud3.positions.endSamplePos;
	assert.ok(end);
	const edits = [
		{ ...aud3.span, value: "SAMPLES/MONOTEST/ST24R_OPT.WAV" },
		{ ...end, value: "22981" },
	];
	const out = spliceText(kitSong, edits);
	const a = aud3.span.start;
	assert.equal(out.slice(0, a), kitSong.slice(0, a));
	assert.equal(out.slice(a, a + 30), "SAMPLES/MONOTEST/ST24R_OPT.WAV");
	const delta = out.length - kitSong.length;
	assert.equal(delta, 4 + 0); // "_OPT" in, "25013" -> "22981" same length
	assert.equal(out.slice(end.end + delta), kitSong.slice(end.end));
	// the rest of the file between the two edits is untouched too
	assert.equal(
		out.slice(aud3.span.end + 4, end.start + 4),
		kitSong.slice(aud3.span.end, end.start),
	);
	const again = scanSong(out).refs.find((r) => r.path.includes("ST24R"));
	assert.equal(again?.path, "SAMPLES/MONOTEST/ST24R_OPT.WAV");
	assert.equal(again?.positions.endSamplePos?.value, 22981);
});

test("spliceText refuses overlapping edits", () => {
	assert.throws(
		() =>
			spliceText("abcdef", [
				{ start: 1, end: 3, value: "x" },
				{ start: 2, end: 4, value: "y" },
			]),
		/overlap/,
	);
});

test("latin1 bytes survive a scan and splice untouched", () => {
	const t = `<song><instruments><sound name="K\x81ck"><osc1 type="sample" fileName="SAMPLES/K\x81ck.wav"><zone startSamplePos="0" endSamplePos="10"/></osc1></sound></instruments></song>\n`;
	const s = scanSong(t);
	const [ref] = first(s.refs, 1);
	assert.equal(ref.path, "SAMPLES/K\x81ck.wav");
	const out = spliceText(t, [{ ...ref.positions.endSamplePos!, value: "9" }]);
	assert.equal(out, t.replace('endSamplePos="10"', 'endSamplePos="9"'));
});

// Params that play live in the clips: a synth clip names its sound by instrumentPresetName (+ slot), a kit clip's
// note row by drumIndex into the kit's soundSources.
const clipParamsSong = `<?xml version="1.0" encoding="UTF-8"?>
<song>
	<instruments>
		<sound presetName="LEAD" polyphonic="poly" maxVoices="127">
			<osc1 type="sample" fileName="SAMPLES/lead.wav"/>
			<osc2 type="sample" fileName="SAMPLES/lead2.wav" linearInterpolation="1"/>
		</sound>
		<sound presetName="LEAD" presetSlot="2" polyphonic="poly">
			<osc1 type="sample" fileName="SAMPLES/lead.wav"/>
		</sound>
		<sound presetName="SAWS">
			<osc1 type="saw"/>
			<defaultParams portamento="0x80000000">
				<patchCables>
					<patchCable source="lfo1" destination="pitch" amount="0x10000000"/>
				</patchCables>
			</defaultParams>
		</sound>
		<kit presetName="KIT 1">
			<soundSources>
				<midiOutput channel="1" note="36"/>
				<sound name="TOM" polyphonic="auto">
					<osc1 type="sample" fileName="SAMPLES/tom.wav"/>
				</sound>
				<sound name="HAT">
					<osc1 type="sample" linearInterpolation="1" fileName="SAMPLES/hat.wav"/>
				</sound>
			</soundSources>
		</kit>
	</instruments>
	<sessionClips>
		<instrumentClip instrumentPresetName="LEAD">
			<soundParams portamento="0xB333332A">
				<patchCables>
					<patchCable source="lfo1" destination="oscBPitch" amount="0x20000000"/>
					<patchCable source="envelope2" destination="pitch" amount="0x00000000"/>
					<patchCable source="velocity" destination="pitch" amount="0x20000000"/>
					<patchCable source="random" destination="volume" amount="0x20000000"/>
				</patchCables>
				<envelope1 release="0x10000000"/>
			</soundParams>
		</instrumentClip>
		<instrumentClip instrumentPresetName="LEAD" instrumentPresetSlot="2">
			<soundParams>
				<patchCables>
					<patchCable source="lfo3" destination="oscAPitch" amountLayered="1:20000000"/>
				</patchCables>
			</soundParams>
		</instrumentClip>
		<instrumentClip instrumentPresetName="KIT 1">
			<noteRows>
				<noteRow drumIndex="1">
					<soundParams>
						<patchCables>
							<patchCable source="envelope2" destination="pitch" amount="0x40000000">
								<depthControlledBy>
									<patchCable source="aftertouch" amount="0x10000000"/>
								</depthControlledBy>
							</patchCable>
						</patchCables>
					</soundParams>
				</noteRow>
				<noteRow drumIndex="2">
					<soundParams>
						<patchCables>
							<patchCable source="envelope2" destination="pitch" amount="0x40000000"/>
						</patchCables>
					</soundParams>
				</noteRow>
			</noteRows>
		</instrumentClip>
	</sessionClips>
</song>
`;

test("what moves a sample's pitch, read from the sound and from the clips that play it", () => {
	const s = scanSong(clipParamsSong);
	const by = (name: string, i = 0) => must(s.sounds.filter((x) => x.name === name)[i], name);
	const lead = by("LEAD");
	// osc2 (the oscBPitch target) is linear already; portamento moves osc1. Velocity sets pitch once per note: no move.
	assert.deepEqual(lead.pitchMovers, ["portamento"]);
	assert.equal(lead.release, 0x10000000, "the clip's release counts");
	assert.equal(lead.maxVoices, 127);
	assert.deepEqual(by("LEAD", 1).pitchMovers, ["LFO 3"], "the clip with the same name and slot 2");
	assert.deepEqual(by("SAWS").pitchMovers, [], "no sample oscillator");
	assert.deepEqual(by("TOM").pitchMovers, ["envelope 2"], "drumIndex counts the kit's non-sound rows too");
	assert.deepEqual(by("HAT").pitchMovers, [], "linear interpolation already");
});

test("reverb senders: sounds a clip plays, kits, audio clips and clip params; not silent sounds (no notes, or only muted ones) or a send of 0", () => {
	const note = "0x" + "00000000" + "00000018" + "40" + "14"; // pos 0, length 24, velocity, probability
	const s = scanSong(`<?xml version="1.0" encoding="UTF-8"?>
<song>
	<instruments>
		<sound presetName="WET"><osc1 type="saw"/><defaultParams reverbAmount="0x00000000"/></sound>
		<sound presetName="UNPLAYED"><osc1 type="saw"/><defaultParams reverbAmount="0x00000000"/></sound>
		<sound presetName="MUTED"><osc1 type="saw"/><defaultParams reverbAmount="0x00000000"/></sound>
		<sound presetName="DRY"><osc1 type="saw"/><defaultParams reverbAmount="0x80000000"/></sound>
		<sound presetName="DRY14"><osc1 type="saw"/><defaultParams reverbAmount="1:80000000"/></sound>
		<sound presetName="AUTOMATED"><osc1 type="saw"/></sound>
	</instruments>
	<sessionClips>
		<instrumentClip instrumentPresetName="WET"><noteRows><noteRow y="60" noteData="${note}"/></noteRows></instrumentClip>
		<instrumentClip instrumentPresetName="DRY14"><noteRows><noteRow y="60" noteData="${note}"/></noteRows></instrumentClip>
		<instrumentClip instrumentPresetName="DRY"><noteRows><noteRow y="60" noteData="${note}"/></noteRows></instrumentClip>
		<instrumentClip instrumentPresetName="MUTED"><noteRows><noteRow y="60" muted="1" noteData="${note}"/></noteRows></instrumentClip>
		<instrumentClip instrumentPresetName="AUTOMATED"><soundParams reverbAmount="0x800000000000000000000000"/><noteRows/></instrumentClip>
		<audioClip trackName="VOX" filePath="SAMPLES/vox.wav"><params reverbAmount="0x10000000"/></audioClip>
	</sessionClips>
</song>`);
	assert.deepEqual(s.reverbSenders.toSorted(), ["AUTOMATED", "VOX", "WET"]);
});

test("param strings: both of the firmware's forms, with and without automation", () => {
	assert.deepEqual(paramValues("0x80000000"), [-2147483648]);
	assert.deepEqual(paramValues("-2147483648"), [-2147483648]);
	// 1.3: the value, then per node its value and position
	assert.deepEqual(paramValues("0x80000000" + "40000000" + "00000000" + "7FFFFFFF" + "80000060"), [-2147483648, 0x40000000, 0x7fffffff]);
	// 1.4: "1:", the clip value, then per node its position and its offset from the clip value
	assert.deepEqual(paramValues("1:80000000"), [-2147483648]);
	assert.deepEqual(paramValues("1:00000000" + "00000000" + "10000000" + "80000060" + "F0000000"), [0, 0x10000000, -0x10000000]);
	assert.deepEqual(paramValues("1:w0000000080000000"), [2147483647]); // a wide value is clamped to 32 bits
	assert.equal(paramValues("1:zz"), null);
});

const synthSong = (sound: string, clip = "") => `<?xml version="1.0"?>
<song timePerTimerTick="229"><instruments>${sound}</instruments><sessionClips>
	<instrumentClip instrumentPresetName="S">${clip}<noteRows><noteRow y="60" noteData="0x00000000000000184014"/></noteRows></instrumentClip>
</sessionClips></song>`;

test("clip automation counts: the longest release a clip automates to", () => {
	const flat = scanSong(synthSong(`<sound presetName="S"><osc1 type="saw"/><defaultParams><envelope1 release="0x80000000"/></defaultParams></sound>`));
	assert.equal(must(flat.sounds[0]).release, -2147483648);
	const auto = scanSong(
		synthSong(
			`<sound presetName="S"><osc1 type="saw"/><defaultParams><envelope1 release="0x80000000"/></defaultParams></sound>`,
			`<soundParams><envelope1 release="0x80000000${"30000000"}${"00000000"}"/></soundParams>`,
		),
	);
	assert.equal(must(auto.sounds[0]).release, 0x30000000);
});

test("a synth's arpeggiator is in its clips; a kit clip's doesn't turn on its rows'", () => {
	const off = scanSong(synthSong(`<sound presetName="S"><osc1 type="saw"/></sound>`, `<arpeggiator mode="off"/>`));
	const on = scanSong(synthSong(`<sound presetName="S"><osc1 type="saw"/></sound>`, `<arpeggiator mode="up"/>`));
	assert.equal(must(off.sounds[0]).arp, false);
	assert.equal(must(on.sounds[0]).arp, true);
	const kit = scanSong(`<?xml version="1.0"?>
<song><instruments><kit presetName="K"><soundSources><sound name="A"><osc1 type="saw"/></sound></soundSources></kit></instruments>
<sessionClips><instrumentClip instrumentPresetName="K"><arpeggiator mode="up"/><noteRows><noteRow drumIndex="0" noteData="0x00000000000000184014"/></noteRows></instrumentClip></sessionClips></song>`);
	assert.equal(must(kit.sounds[0]).arp, false);
});

test("filters: on as the firmware decides, and what keeps each on", () => {
	const f = (attrs: string, cables = "", mode = "") =>
		scanSong(synthSong(`<sound presetName="S" ${mode}><osc1 type="saw"/><defaultParams ${attrs}><patchCables>${cables}</patchCables></defaultParams></sound>`)).sounds[0]?.filters;
	const open = 'lpfFrequency="0x7FFFFFFF" hpfFrequency="0x80000000"';
	assert.deepEqual(f(open), { lpf: null, hpf: null });
	assert.deepEqual(f('lpfFrequency="0x40000000" hpfFrequency="0x00000000"'), { lpf: "set", hpf: "set" });
	assert.deepEqual(f(`${open} lpfMorph="0x00000000"`), { lpf: "morph", hpf: null });
	assert.deepEqual(f(open, '<patchCable source="velocity" destination="lpfFrequency" amount="0x20000000"/>'), { lpf: "cable", hpf: null });
	assert.deepEqual(f(open, '<patchCable source="velocity" destination="hpfFrequency" amount="0x00000000"/>'), { lpf: null, hpf: null });
	assert.deepEqual(f(open, '<patchCable source="y" destination="lpfFrequency" amount="0x19999990"/>'), { lpf: "expression", hpf: null });
	assert.deepEqual(
		f(open, '<patchCable source="y" destination="lpfFrequency" amount="0x19999990"/><patchCable source="envelope2" destination="lpfFrequency" amount="0x20000000"/>'),
		{ lpf: "cable", hpf: null },
	);
	assert.deepEqual(f('lpfFrequency="0x7FFFFFFF00000000000000007FFFFFFF00000060" hpfFrequency="0x80000000"'), { lpf: "set", hpf: null });
	assert.deepEqual(f('lpfFrequency="0x40000000"', "", 'lpfMode="Off"'), { lpf: null, hpf: null });
	assert.deepEqual(f(open, "", 'lpfMode="24dBDrive"'), { lpf: "drive", hpf: null });
});

test("analog delay: on when ANALOG and feedback above 0, for played sounds (not muted ones), kits (kitParams) and the song (songParams)", () => {
	const song = scanSong(`<?xml version="1.0"?>
<song timePerTimerTick="229"><delay analog="1"/><songParams delayFeedback="0x10000000"/>
<instruments>
	<sound presetName="ON"><osc1 type="saw"/><delay analog="1"/><defaultParams delayFeedback="0x00000000"/></sound>
	<sound presetName="OFF"><osc1 type="saw"/><delay analog="1"/><defaultParams delayFeedback="0x80000000"/></sound>
	<sound presetName="DIGITAL"><osc1 type="saw"/><delay analog="0"/><defaultParams delayFeedback="0x00000000"/></sound>
	<sound presetName="MUTED"><osc1 type="saw"/><delay analog="1"/><defaultParams delayFeedback="0x00000000"/></sound>
	<kit presetName="K"><delay analog="1"/><soundSources><sound name="A"><osc1 type="saw"/></sound></soundSources></kit>
</instruments><sessionClips>
	<instrumentClip instrumentPresetName="ON"><noteRows><noteRow y="60" noteData="0x00000000000000184014"/></noteRows></instrumentClip>
	<instrumentClip instrumentPresetName="OFF"><noteRows><noteRow y="60" noteData="0x00000000000000184014"/></noteRows></instrumentClip>
	<instrumentClip instrumentPresetName="DIGITAL"><noteRows><noteRow y="60" noteData="0x00000000000000184014"/></noteRows></instrumentClip>
	<instrumentClip instrumentPresetName="MUTED"><noteRows><noteRow y="60" muted="1" noteData="0x00000000000000184014"/></noteRows></instrumentClip>
	<instrumentClip instrumentPresetName="K"><kitParams delayFeedback="0x20000000"/><noteRows><noteRow drumIndex="0" noteData="0x00000000000000184014"/></noteRows></instrumentClip>
</sessionClips></song>`);
	assert.deepEqual(song.analogDelays.map((d) => d.name).sort(), ["K", "ON", "the song"]);
});

test("arpeggiator chords and ratchets: amount and probability both up; no chords on kit rows", () => {
	const arpSong = (params: string) =>
		scanSong(synthSong(`<sound presetName="S"><osc1 type="saw"/></sound>`, `<arpeggiator mode="up"/><soundParams ${params}/>`)).sounds[0]?.arpNotes;
	assert.deepEqual(arpSong('chordPolyphony="0x40000000" chordProbability="0x00000000"'), { ratchets: false, chords: true });
	assert.deepEqual(arpSong('chordPolyphony="0x40000000" chordProbability="0x80000000"'), { ratchets: false, chords: false });
	assert.deepEqual(arpSong('ratchetAmount="0x00000000" ratchetProbability="0x10000000"'), { ratchets: true, chords: false });
	const off = scanSong(synthSong(`<sound presetName="S"><osc1 type="saw"/></sound>`, `<arpeggiator mode="off"/><soundParams ratchetAmount="0x00000000" ratchetProbability="0x10000000"/>`));
	assert.deepEqual(must(off.sounds[0]).arpNotes, { ratchets: false, chords: false });
});
