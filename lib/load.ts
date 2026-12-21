// How many voices each sound plays, estimated from the song's notes: the "how much" half of a finding's impact (the
// other half is what one voice costs). It simulates each clip's loop with the firmware's voice rules:
// - a voice lasts its note plus the release, or to the end of a one-shot sample, or to the end of the decay when
//   sustain is 0 (modulation/envelope.cpp:62-74: sustain 0 switches the envelope off; note-offs are ignored then); a
//   voice of samples only, without noise, also ends with its samples (voice.cpp:1257, 1686-1708);
// - POLY overlaps voices up to MAX VOICES, stealing the oldest (sound.cpp:4909-4915);
// - any other POLYPHONY cuts the releasing voices when a note starts (sound.cpp:1611-1643). MONO cuts them all, and
//   so does a sound that can't have tails (sound.cpp:1926-1960 allowNoteTails: no sustain, or one-shot samples in a
//   subtractive sound without noise); LEGATO glides a held voice instead of starting one.
// It can't see live play, the arpeggiator's extra notes, probability or which clips you launch together: sections
// stand in for that, and a sound with the arpeggiator on is flagged.

import { decodable } from "./analyze.ts";
import { playsNotes } from "./songxml.ts";
import { PARAM_MIN } from "./params.ts";
import type { AnalysisFile, AudioClipInfo, Envelope, ResolvedRef, SongScan, Note, Sound, SoundRecord, Tail, VoiceModel } from "./types.ts";

/** An audio clip in the voice estimate: one voice. */
export interface AudioClipVoices {
	name: string;
	audioClip: true;
	avg: number;
	peak: number;
	plays: true;
	arp: false;
}

/** The clips launched together: each sound or audio track with its busiest clip in it. */
export interface Section {
	section: number;
	avg: number;
	peak: number;
	sounds: Map<number | string, { name: string; avg: number; peak: number }>;
}

export interface VoiceEstimate {
	sounds: (SoundRecord | AudioClipVoices)[];
	sections: Section[];
	busiest: Section | null;
}

/** What the voice estimate reads of an analysis (an Analysis is one). */
export interface VoiceSource {
	scan: Pick<SongScan, "samplesPerTick">;
	refs: readonly ResolvedRef[];
	files: ReadonlyMap<string, Pick<AnalysisFile, "info" | "wavetable">>;
	sounds: readonly Sound[];
	audioClips: readonly Pick<AudioClipInfo, "name" | "section">[];
}

/** What the voice model reads of a sound (a Sound is one); a missing field counts as unset. */
export type SoundVoicing = Partial<Pick<Sound, "release" | "arp" | "oscTypes" | "loopModes" | "mode" | "noise" | "polyphonic" | "maxVoices">> & {
	env?: Partial<Envelope>;
};

const SR = 44100;
/** A tail of half a second or more (in samples at 44.1 kHz) is long enough to pile voices up. */
const LONG_TAIL = SR / 2;

// util/lookuptables/lookuptables.cpp releaseRateTable64; lookupReleaseRate() in util/functions.cpp:1340.
const RELEASE_RATE = [
	1959518848, 240577040, 126456408, 84972672, 63518640, 50408868, 41567836, 35202512, 30400724, 26649400, 23637820, 21166812,
	19102814, 17352918, 15850494, 14546511, 13404089, 12394955, 11497068, 10692993, 9968758, 9313033, 8716538, 8171592, 7671792,
	7211749, 6786901, 6393359, 6027784, 5687299, 5369406, 5071928, 4792960, 4530827, 4284050, 4051316, 3831462, 3623446,
	3426337, 3239300, 3061582, 2892503, 2731448, 2577859, 2431229, 2291096, 2157036, 2028664, 1905625, 1787593, 1674270,
	1565377, 1460662, 1359888, 1262836, 1169305, 1079105, 992062, 908014, 826807, 748301, 672363, 598870, 527703, 458757,
];

function lookupReleaseRate(param: number): number {
	const which = (param >> 24) + 32;
	// the table has 65 entries, 0..64
	if (which < 0) return RELEASE_RATE[0]!;
	if (which >= 64) return RELEASE_RATE[64]!;
	const further = ((param << 7) & 0x7fffffff) / 2 ** 31;
	return RELEASE_RATE[which]! + (RELEASE_RATE[which + 1]! - RELEASE_RATE[which]!) * further;
}

/**
 * An envelope stage's length in samples: the stage runs until its position reaches 2^23, advancing by the final param
 * value each sample (envelope.cpp:81-82, voice.cpp:900). The final value is the neutral value times the rate
 * (functions.cpp:252): release's neutral value is 140 << 9, decay's 70 << 9 (functions.cpp:131-141).
 */
export function stageSamples(param: number | null | undefined, neutral: number): number {
	// The patcher adds the preset value scaled by the param's range, 2^30 for envelope stages (functions.cpp
	// getParamRange, patcher.cpp cableToExpParamWithoutRangeAdjustment): a quarter of it reaches the lookup.
	const patched = Math.trunc(Number(BigInt(param ?? PARAM_MIN) * 1073741824n >> 32n));
	const final = Math.floor((neutral * lookupReleaseRate(patched)) / 2 ** 32);
	return 8388608 / Math.max(1, final);
}
export const releaseSamples = (param: number | null | undefined): number => stageSamples(param, 140 << 9);
export const decaySamples = (param: number | null | undefined): number => stageSamples(param, 70 << 9);

/** The index of the sound a reference belongs to, or undefined (an audio clip's). */
const soundOf = (r: ResolvedRef): number | undefined => (r.context.kind === "sound" ? r.context.soundIndex : undefined);

/** A sound's longest sample in samples at 44.1 kHz (start to end marker, or the whole file), or null if none. */
function sampleLength(a: VoiceSource, soundIndex: number): number | null {
	let longest: number | null = null;
	for (const r of a.refs) {
		if (soundOf(r) !== soundIndex || !r.active || r.wavetable || !r.resolved) continue;
		const f = a.files.get(r.resolved);
		if (!f || !decodable(f.info) || !f.info.rate) continue;
		const start = r.positions.startSamplePos?.value ?? 0;
		let end = r.positions.endSamplePos?.value ?? f.info.frames;
		if (end > f.info.frames || end <= start) end = f.info.frames;
		const n = ((end - start) / f.info.rate) * SR;
		longest = Math.max(longest ?? 0, n);
	}
	return longest;
}

// How a sound's oscillators play:
// - sampleBound: only samples sound (no waveform, wavetable or FM, and no noise), so the voice ends when its samples do
//   (voice.cpp:1257, areAllUnisonPartsInactive 1686-1708);
// - endsAtSample: those samples all stop at their end (REPEAT CUT or ONCE), so the sample's length bounds the voice;
// - oneShot: note-offs are ignored and the samples play to their end: every sample REPEAT ONCE, in a subtractive sound
//   without noise (sound.cpp:1936-1960 allowNoteTails; voice.cpp:581). The arpeggiator and SUSTAIN 0 are tailOf's.
function oscillators(sound: SoundVoicing): { sampleBound: boolean; endsAtSample: boolean; oneShot: boolean } {
	const types = sound.oscTypes?.length ? sound.oscTypes : ["sample"];
	const sampleOscs = types.filter((t) => (t || "sample") === "sample");
	const synthOsc = sound.mode === "fm" || types.some((t) => t && t !== "sample"); // waveforms and wavetables
	const modes = (sound.loopModes || []).map((m) => (m == null ? 0 : parseInt(m, 10)));
	const sampleBound = sampleOscs.length > 0 && !synthOsc && !sound.noise;
	const endsAtSample = sampleBound && modes.every((m) => m === 0 || m === 1);
	const oneShot = sampleBound && (sound.mode ?? "subtractive") === "subtractive" && modes.length > 0 && modes.every((m) => m === 1);
	return { sampleBound, endsAtSample, oneShot };
}

/**
 * What keeps a sound's voices going after its note: {kind, long}. sampleLen: its longest sample in samples at 44.1 kHz
 * (null: none).
 * - "decay": SUSTAIN 0 without the arpeggiator. The sound has no tails, so note-offs are ignored (voice.cpp:581) and
 *   the voice plays through its decay, whatever the release; then the envelope switches off (envelope.cpp:62-74). A
 *   sample that stops at its end ends the voice first if it's shorter.
 * - "sample": one-shot samples (oscillators), which ignore note-offs too and play to their end (sound.cpp:1926), so
 *   the release never runs: the sample's length is the tail.
 * - "release": anything else, the arpeggiator included (it always has tails): the release runs from the note-off.
 * long: enough to pile voices up. A decay, or a one-shot sample, of half a second or more; a release knob at the
 * middle or above, unless SUSTAIN 0 and a decay under half a second switch the envelope off first.
 */
export function tailOf(sound: SoundVoicing, sampleLen: number | null): Tail {
	const sustainZero = sound.env?.sustain === PARAM_MIN;
	const decay = decaySamples(sound.env?.decay);
	const { endsAtSample, oneShot } = oscillators(sound);
	if (sustainZero && !sound.arp) return { kind: "decay", long: (endsAtSample && sampleLen != null ? Math.min(sampleLen, decay) : decay) >= LONG_TAIL };
	if (!sound.arp && oneShot) return { kind: "sample", long: sampleLen != null && sampleLen >= LONG_TAIL };
	return { kind: "release", long: (sound.env?.release ?? sound.release ?? -1) >= 0 && !(sustainZero && decay < LONG_TAIL) };
}

/** How a sound's voices start and end: {duration(noteSamples) -> samples, rule, cap}. */
export function voiceModel(sound: SoundVoicing, sampleLen: number | null): VoiceModel {
	const release = releaseSamples(sound.env?.release ?? sound.release);
	const sustainZero = sound.env?.sustain === PARAM_MIN;
	const decay = decaySamples(sound.env?.decay);
	const { sampleBound, endsAtSample } = oscillators(sound);
	const tail = tailOf(sound, sampleLen);
	const duration = (note: number): number => {
		let d: number;
		if (!sampleBound || sampleLen == null) d = note + release;
		else if (tail.kind === "sample") d = sampleLen;
		else if (endsAtSample) d = Math.min(note + release, sampleLen);
		else d = note + release; // looping or stretched samples play as long as the note
		if (!sustainZero) return d;
		// The decay tail: note-offs are ignored, so the voice plays through its decay whatever the note length (or to the
		// sample's end, if it ends first). With the arpeggiator a note-off starts the release, and the decay still ends it.
		if (tail.kind === "decay") return endsAtSample && sampleLen != null ? Math.min(sampleLen, decay) : decay;
		return decay <= note ? Math.min(d, decay) : d;
	};
	const poly = sound.polyphonic === "poly";
	// Without a release tail, any POLYPHONY but POLY cuts every voice at the next note, as MONO does (sound.cpp:1611-1643).
	const rule: VoiceModel["rule"] = poly ? "poly" : sound.polyphonic === "mono" || tail.kind !== "release" ? "mono" : sound.polyphonic === "legato" ? "legato" : "auto";
	const cap = poly ? (sound.maxVoices == null ? 8 : sound.maxVoices > 16 ? Infinity : Math.max(1, sound.maxVoices)) : Infinity;
	return { duration, rule, cap };
}

/**
 * Simulate one clip's voices for one sound. notes: [[start, noteLength]] in samples within one loop of `loop` samples.
 * Runs enough loops for the longest tail to wrap, and measures the last: {avg, peak} voices.
 */
export function simulate(notes: readonly Note[], loop: number, model: VoiceModel): { avg: number; peak: number } {
	if (!notes.length || !(loop > 0)) return { avg: 0, peak: 0 };
	const longest = notes.reduce((m, [, len]) => Math.max(m, model.duration(len)), 0); // not a spread: rows can hold many notes
	const loops = Math.min(64, Math.ceil(longest / loop) + 2);
	const events: Note[] = [];
	for (let k = 0; k < loops; k++) for (const [s, len] of notes) events.push([s + k * loop, len]);
	events.sort((x, y) => x[0] - y[0]);
	const voices: { start: number; held: number; end: number }[] = [];
	let active: typeof voices = [];
	for (const [t, len] of events) {
		active = active.filter((v) => v.end > t);
		if (model.rule === "mono") {
			for (const v of active) v.end = t;
			active = [];
		} else if (model.rule !== "poly") {
			const held = active.filter((v) => v.held > t);
			for (const v of active) if (v.held <= t) v.end = t;
			active = held;
			const v = held.at(-1);
			if (model.rule === "legato" && v) {
				v.held = Math.max(v.held, t + len);
				v.end = Math.max(v.end, v.held + (model.duration(len) - len));
				continue;
			}
		} else if (active.length >= model.cap) {
			const oldest = active.shift();
			if (oldest) oldest.end = t;
		}
		const v = { start: t, held: t + len, end: t + model.duration(len) };
		voices.push(v);
		active.push(v);
	}
	const w0 = (loops - 1) * loop;
	const w1 = loops * loop;
	let area = 0;
	const edges: [number, number][] = [];
	for (const v of voices) {
		const s = Math.max(v.start, w0);
		const e = Math.min(v.end, w1);
		if (e <= s) continue;
		area += e - s;
		edges.push([s, 1], [e, -1]);
	}
	edges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
	let n = 0;
	let peak = 0;
	for (const [, d] of edges) peak = Math.max(peak, (n += d));
	return { avg: area / loop, peak };
}

/**
 * The resolved stereo files a sound's oscillators play, by path, matched by the sound's index (names repeat). Not a
 * wavetable: a wavetable oscillator renders mono (only a sample oscillator renders stereo, voice.cpp:2023-2028), and no
 * stereo fix touches a wavetable file (rules.ts convertible).
 */
function stereoFiles(a: VoiceSource, soundIndex: number): string[] {
	const out = new Set<string>();
	for (const r of a.refs) {
		if (soundOf(r) !== soundIndex || !r.resolved || r.wavetable) continue;
		const f = a.files.get(r.resolved);
		if (f?.info.channels === 2 && !f.wavetable) out.add(r.resolved);
	}
	return [...out];
}

// One pass per analysis: the per-sound records, the audio clips and the sections. An analysis doesn't change once
// made, so the result is kept for it.
interface Worked {
	sounds: SoundRecord[];
	audio: AudioClipVoices[];
	sections: Section[] | null;
}
const worked = new WeakMap<VoiceSource, Worked>();
function work(a: VoiceSource): Worked {
	let w = worked.get(a);
	if (!w) {
		w = estimate(a);
		worked.set(a, w);
	}
	return w;
}

// Each sound with its record before the voice simulation: what plays, its tail and its stereo files, avg and peak null.
function plainRecords(a: VoiceSource): { sound: Sound; record: SoundRecord }[] {
	return a.sounds.map((sound, index) => {
		const sampleLen = sampleLength(a, index);
		const record: SoundRecord = {
			index,
			name: sound.name,
			plays: playsNotes(sound),
			hasNotes: (sound.clips || []).some((c) => c.rows.some((r) => r.notes.length)),
			tail: tailOf(sound, sampleLen),
			avg: null,
			peak: null,
			arp: sound.arp,
			stereoFiles: stereoFiles(a, index),
			model: voiceModel(sound, sampleLen),
		};
		return { sound, record };
	});
}

// The rules read the records, so a voice simulation that fails mustn't take the findings with it: the records then go
// without voice counts, and the estimate without sections (as for a song with no tempo).
function estimate(a: VoiceSource): Worked {
	const plain = plainRecords(a);
	try {
		return simulateAll(a, plain);
	} catch (e) {
		console.warn("The voice estimate failed, so the page shows no voice counts:", e);
		return { sounds: plain.map((p) => p.record), audio: [], sections: null };
	}
}

function simulateAll(a: VoiceSource, plain: { sound: Sound; record: SoundRecord }[]): Worked {
	const spt = a.scan.samplesPerTick;
	const sections = new Map<number, Section>();
	const addTo = (section: number, key: number | string, name: string, avg: number, peak: number) => {
		let s = sections.get(section);
		if (!s) {
			s = { section, avg: 0, peak: 0, sounds: new Map() };
			sections.set(section, s);
		}
		const was = s.sounds.get(key);
		if (was && was.avg >= avg) return;
		s.sounds.set(key, { name, avg, peak });
	};
	const sounds = plain.map(({ sound, record }): SoundRecord => {
		const { index, model } = record;
		if (!spt) return record;
		let best = { avg: 0, peak: 0 };
		for (const clip of sound.clips || []) {
			const loop = clip.length * spt;
			// Rows of one sound share its voice rules: a synth clip's rows are one sound, so simulate them together.
			const notes: Note[] = [];
			for (const row of clip.rows) {
				if (row.muted) continue;
				const rowLoop = row.length ? row.length * spt : loop;
				for (let off = 0; off < loop; off += rowLoop)
					for (const [pos, len] of row.notes) if (pos * spt + off < loop) notes.push([pos * spt + off, len * spt]);
			}
			const { avg, peak } = simulate(notes, loop, model);
			addTo(clip.section, index, sound.name, avg, peak);
			if (avg > best.avg) best = { avg, peak };
		}
		return { ...record, ...best };
	});
	if (!spt) return { sounds, audio: [], sections: null };
	const audio: AudioClipVoices[] = [];
	for (const c of a.audioClips || []) {
		audio.push({ name: c.name, audioClip: true, avg: 1, peak: 1, plays: true, arp: false });
		addTo(c.section ?? 0, `audio:${c.name}`, c.name, 1, 1);
	}
	for (const s of sections.values())
		for (const v of s.sounds.values()) {
			s.avg += v.avg;
			s.peak += v.peak;
		}
	return { sounds, audio, sections: [...sections.values()].sort((x, y) => y.avg - x.avg) };
}

/**
 * soundRecords(analysis) -> one record per sound, in analysis.sounds order: what the rules and the page read about a
 * sound, so each question has one answer. Worked out once per analysis.
 * {index, name, plays, hasNotes, tail, avg, peak, arp, stereoFiles, model}
 * - plays: a clip plays a note of it, in a row that isn't muted (songxml.ts playsNotes). A sound that doesn't play
 *   costs no voices.
 * - hasNotes: some row has notes, muted rows too: a muted row's notes play again when it's unmuted, so only a row
 *   without notes is removable.
 * - tail: {kind: "release" | "decay" | "sample", long} (tailOf).
 * - avg, peak: its voices over its busiest clip; null when the song has no tempo (or the simulation failed).
 * - stereoFiles: the stereo files it plays, by path.
 * - model: its voiceModel.
 */
export const soundRecords = (a: VoiceSource): SoundRecord[] => work(a).sounds;

/** The record of one of the analysis's sounds (soundRecords). */
export function recordOf(a: VoiceSource, sound: Sound): SoundRecord {
	const r = work(a).sounds[a.sounds.indexOf(sound)];
	if (!r) throw new Error(`${sound.name} isn't one of the analysis's sounds.`);
	return r;
}

/**
 * estimateVoices(analysis) -> {sounds, sections: [{section, avg, peak, sounds}], busiest} or null when the song has no
 * tempo. sounds: soundRecords(analysis), then one entry per audio clip ({name, audioClip: true, avg: 1, peak: 1}). A
 * section is its clips launched together; a track plays one clip at a time, so each sound (or audio track) counts with
 * its busiest clip in the section, and the section's avg adds those up. section.sounds: Map(key -> {name, avg, peak}).
 */
export function estimateVoices(a: VoiceSource): VoiceEstimate | null {
	const w = work(a);
	if (!w.sections) return null;
	return { sounds: [...w.sounds, ...w.audio], sections: w.sections, busiest: w.sections[0] || null };
}
