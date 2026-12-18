// Rescaling song XML sample positions when a file is resampled.
// Positions are frames at the file's own rate (sample_holder.cpp:172-186), clamped or zeroed on load when they
// disagree with the file (sample_holder.cpp:116-135, sample_holder_for_voice.cpp:286-297). The rules here keep
// every value on the same side of the file end, and keep start < end and loopStart < loopEnd.

const TO_END = 9999999; // endSamplePos "to the end of the file" (sample_holder.cpp:30,127)

function mapValue(x, oldLen, newLen, { audioClip = false, keepNonZero = false } = {}) {
	if (x === 0 || x === TO_END) return x;
	if (x === oldLen) return newLen;
	if (x > oldLen) {
		// A zone clamps it at play time, so keep the value (e.g. the converted msec sentinel 440999955).
		// An audio clip pads with silence past the file end: scale so the clip keeps its timing.
		if (!audioClip) return x;
		return Math.max(newLen + 1, Math.round((x * newLen) / oldLen));
	}
	let y = Math.min(newLen, Math.round((x * newLen) / oldLen));
	if (keepNonZero && y === 0) y = 1;
	return y;
}

const POS = ["startSamplePos", "endSamplePos", "startLoopPos", "endLoopPos"];

/**
 * zone: {startSamplePos, endSamplePos, startLoopPos, endLoopPos}, any subset, numbers. Returns the same keys.
 * oldLen/newLen: the file's length in frames before and after resampling.
 */
export function rescaleZone(zone, oldLen, newLen, { audioClip = false } = {}) {
	const out = {};
	for (const k of POS) {
		if (zone[k] === undefined) continue;
		out[k] = mapValue(zone[k], oldLen, newLen, { audioClip, keepNonZero: k.includes("Loop") });
	}
	const { startSamplePos: s0, endSamplePos: e0 } = zone;
	// start < end, unless end means "to the end"
	if (out.startSamplePos !== undefined && out.endSamplePos && out.endSamplePos !== TO_END && s0 < e0) {
		if (out.startSamplePos >= out.endSamplePos) out.startSamplePos = Math.max(0, out.endSamplePos - 1);
	}
	// loopStart < loopEnd when both are set
	if (out.startLoopPos && out.endLoopPos && zone.startLoopPos < zone.endLoopPos && out.startLoopPos >= out.endLoopPos) {
		if (out.startLoopPos + 1 <= Math.max(newLen, out.endLoopPos)) out.endLoopPos = out.startLoopPos + 1;
		else out.startLoopPos = Math.max(1, out.endLoopPos - 1);
	}
	return out;
}

/** Rescale WAV smpl loops [{start, end}] (frame indices inside the file). */
export function rescaleSmplLoops(loops, oldLen, newLen) {
	return loops.map(({ start, end }) => {
		let s = Math.min(newLen - 1, Math.round((start * newLen) / oldLen));
		let e = Math.min(newLen - 1, Math.round((end * newLen) / oldLen));
		if (start < end && s >= e) e = Math.min(newLen - 1, s + 1);
		if (start < end && s >= e) s = Math.max(0, e - 1);
		return { start: Math.max(0, s), end: Math.max(0, e) };
	});
}
