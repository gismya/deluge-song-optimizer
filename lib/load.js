// How many voices each sound plays, estimated from the song's notes: the "how much" half of a finding's impact (the
// other half is what one voice costs). It simulates each clip's loop with the firmware's voice rules:
// - a voice lasts its note plus the release, or to the end of a one-shot sample, or to the end of the decay when
//   sustain is 0 (modulation/envelope.cpp:62-66: sustain 0 switches the envelope off; note-offs are ignored then);
// - POLY overlaps voices up to MAX VOICES, stealing the oldest (sound.cpp:4909-4915);
// - any other POLYPHONY cuts the releasing voices when a note starts (sound.cpp:1611-1643). MONO cuts them all, and
//   so does a sound that can't have tails (sound.cpp:1926: one-shot samples, or no sustain); LEGATO glides a held
//   voice instead of starting one.
// It can't see live play, the arpeggiator's extra notes, probability or which clips you launch together: sections
// stand in for that, and a sound with the arpeggiator on is flagged.

import { decodable } from "./analyze.js";

const SR = 44100;
const PARAM_MIN = -2147483648;

// util/lookuptables/lookuptables.cpp releaseRateTable64; lookupReleaseRate() in util/functions.cpp:1340.
const RELEASE_RATE = [
	1959518848, 240577040, 126456408, 84972672, 63518640, 50408868, 41567836, 35202512, 30400724, 26649400, 23637820, 21166812,
	19102814, 17352918, 15850494, 14546511, 13404089, 12394955, 11497068, 10692993, 9968758, 9313033, 8716538, 8171592, 7671792,
	7211749, 6786901, 6393359, 6027784, 5687299, 5369406, 5071928, 4792960, 4530827, 4284050, 4051316, 3831462, 3623446,
	3426337, 3239300, 3061582, 2892503, 2731448, 2577859, 2431229, 2291096, 2157036, 2028664, 1905625, 1787593, 1674270,
	1565377, 1460662, 1359888, 1262836, 1169305, 1079105, 992062, 908014, 826807, 748301, 672363, 598870, 527703, 458757,
];

function lookupReleaseRate(param) {
	const which = (param >> 24) + 32;
	if (which < 0) return RELEASE_RATE[0];
	if (which >= 64) return RELEASE_RATE[64];
	const further = ((param << 7) & 0x7fffffff) / 2 ** 31;
	return RELEASE_RATE[which] + (RELEASE_RATE[which + 1] - RELEASE_RATE[which]) * further;
}

/**
 * An envelope stage's length in samples: the stage runs until its position reaches 2^23, advancing by the final param
 * value each sample (envelope.cpp:81-82, voice.cpp:900). The final value is the neutral value times the rate
 * (functions.cpp:252): release's neutral value is 140 << 9, decay's 70 << 9 (functions.cpp:131-141).
 */
export function stageSamples(param, neutral) {
	// The patcher adds the preset value scaled by the param's range, 2^30 for envelope stages (functions.cpp
	// getParamRange, patcher.cpp cableToExpParamWithoutRangeAdjustment): a quarter of it reaches the lookup.
	const patched = Math.trunc(Number(BigInt(param ?? PARAM_MIN) * 1073741824n >> 32n));
	const final = Math.floor((neutral * lookupReleaseRate(patched)) / 2 ** 32);
	return 8388608 / Math.max(1, final);
}
export const releaseSamples = (param) => stageSamples(param, 140 << 9);
export const decaySamples = (param) => stageSamples(param, 70 << 9);

/** A sound's longest sample in samples at 44.1 kHz (start to end marker, or the whole file), or null if none. */
function sampleLength(a, soundIndex) {
	let longest = null;
	for (const r of a.refs) {
		if (r.context.soundIndex !== soundIndex || !r.active || r.wavetable || !r.resolved) continue;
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

/** How a sound's voices start and end: {duration(noteSamples) -> samples, rule, cap}. */
export function voiceModel(sound, sampleLen) {
	const release = releaseSamples(sound.env?.release ?? sound.release);
	const sustainZero = sound.env?.sustain === PARAM_MIN;
	const decay = decaySamples(sound.env?.decay);
	const types = sound.oscTypes.length ? sound.oscTypes : ["sample"];
	const sampleOscs = types.filter((t) => (t || "sample") === "sample");
	const synthOsc = sound.mode === "fm" || types.some((t) => t && t !== "sample"); // waveforms and wavetables
	const modes = (sound.loopModes || []).map((m) => (m == null ? 0 : parseInt(m, 10)));
	const oneShot = sampleOscs.length > 0 && !synthOsc && modes.length > 0 && modes.every((m) => m === 1);
	const tails = sound.arp || (!sustainZero && !oneShot);
	const duration = (note) => {
		let d;
		if (synthOsc || sampleLen == null) d = note + release;
		else if (oneShot) d = sampleLen;
		else if (modes.every((m) => m === 0)) d = Math.min(note + release, sampleLen);
		else d = note + release; // looping or stretched samples play as long as the note
		if (!sustainZero) return d;
		// Sustain 0 without the arpeggiator: the sound has no tails, so note-offs are ignored (voice.cpp:581) and the
		// voice plays through its decay whatever the note length, then the envelope switches off. With the arpeggiator
		// a note-off starts the release, and the decay still ends it.
		if (!sound.arp) {
			const sampleEnds = !synthOsc && sampleLen != null && modes.every((m) => m === 0 || m === 1);
			return sampleEnds ? Math.min(sampleLen, decay) : decay;
		}
		return decay <= note ? Math.min(d, decay) : d;
	};
	const poly = sound.polyphonic === "poly";
	const rule = poly ? "poly" : sound.polyphonic === "mono" || !tails ? "mono" : sound.polyphonic === "legato" ? "legato" : "auto";
	const cap = poly ? (sound.maxVoices == null ? 8 : sound.maxVoices > 16 ? Infinity : Math.max(1, sound.maxVoices)) : Infinity;
	return { duration, rule, cap };
}

/**
 * Simulate one clip's voices for one sound. notes: [[start, noteLength]] in samples within one loop of `loop` samples.
 * Runs enough loops for the longest tail to wrap, and measures the last: {avg, peak} voices.
 */
export function simulate(notes, loop, model) {
	if (!notes.length || !(loop > 0)) return { avg: 0, peak: 0 };
	const longest = Math.max(...notes.map(([, len]) => model.duration(len)));
	const loops = Math.min(64, Math.ceil(longest / loop) + 2);
	const events = [];
	for (let k = 0; k < loops; k++) for (const [s, len] of notes) events.push([s + k * loop, len]);
	events.sort((x, y) => x[0] - y[0]);
	const voices = []; // {start, held, end}
	let active = [];
	for (const [t, len] of events) {
		active = active.filter((v) => v.end > t);
		if (model.rule === "mono") {
			for (const v of active) v.end = t;
			active = [];
		} else if (model.rule !== "poly") {
			const held = active.filter((v) => v.held > t);
			for (const v of active) if (v.held <= t) v.end = t;
			active = held;
			if (model.rule === "legato" && held.length) {
				const v = held[held.length - 1];
				v.held = Math.max(v.held, t + len);
				v.end = Math.max(v.end, v.held + (model.duration(len) - len));
				continue;
			}
		} else if (active.length >= model.cap) {
			active[0].end = t;
			active.shift();
		}
		const v = { start: t, held: t + len, end: t + model.duration(len) };
		voices.push(v);
		active.push(v);
	}
	const w0 = (loops - 1) * loop;
	const w1 = loops * loop;
	let area = 0;
	const edges = [];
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
 * estimateVoices(analysis) -> {sounds: [{name, index, avg, peak, playing, arp, model}], sections: [{section, avg, peak,
 * sounds}], busiest} or null when the song has no tempo. A sound's avg and peak are over its busiest clip. A section is
 * its clips launched together; a track plays one clip at a time, so each sound (or audio track) counts with its busiest
 * clip in the section, and the section's avg adds those up. section.sounds: Map(key -> {name, avg, peak}).
 */
export function estimateVoices(a) {
	const spt = a.scan.samplesPerTick;
	if (!spt) return null;
	const sounds = [];
	const sections = new Map();
	const addTo = (section, key, name, avg, peak) => {
		const s = sections.get(section) || sections.set(section, { section, avg: 0, peak: 0, sounds: new Map() }).get(section);
		const was = s.sounds.get(key);
		if (was && was.avg >= avg) return;
		s.sounds.set(key, { name, avg, peak });
	};
	a.sounds.forEach((sound, index) => {
		const model = voiceModel(sound, sampleLength(a, index));
		let best = { avg: 0, peak: 0 };
		for (const clip of sound.clips || []) {
			const loop = clip.length * spt;
			// Rows of one sound share its voice rules: a synth clip's rows are one sound, so simulate them together.
			const notes = [];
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
		sounds.push({ name: sound.name, index, avg: best.avg, peak: best.peak, playing: (sound.clips || []).length > 0, arp: sound.arp, model });
	});
	for (const c of a.audioClips || []) {
		sounds.push({ name: c.name, audioClip: true, avg: 1, peak: 1, playing: true, arp: false });
		addTo(c.section ?? 0, `audio:${c.name}`, c.name, 1, 1);
	}
	for (const s of sections.values())
		for (const v of s.sounds.values()) {
			s.avg += v.avg;
			s.peak += v.peak;
		}
	const list = [...sections.values()].sort((x, y) => y.avg - x.avg);
	return { sounds, sections: list, busiest: list[0] || null };
}
