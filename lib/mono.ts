// Stereo -> mono, matching the on-device converter (gismya/deluge-generative#614):
// AUTO: sum|R| < sum|L|/64 -> LEFT; sum|L| < sum|R|/64 -> RIGHT; otherwise MIX. Identical channels -> LEFT.
// MIX: (L + R) / 2, which can't clip.

import type { MonoMode, StereoClass } from "./types.ts";

const NEAR_MONO_DB = -60;

/**
 * Classify a stereo pair. safe = converting loses nothing audible: identical channels, AUTO picks a side, or the
 * L-R difference is below -60 dB of the signal (RMS).
 */
export function classifyStereo(l: Float32Array, r: Float32Array): StereoClass {
	let sumL = 0,
		sumR = 0,
		diff2 = 0,
		sig2 = 0,
		identical = true;
	for (let i = 0; i < l.length; i++) {
		const a = l[i]!,
			b = r[i]!;
		sumL += Math.abs(a);
		sumR += Math.abs(b);
		const d = a - b;
		if (d !== 0) identical = false;
		diff2 += d * d;
		sig2 += ((a + b) / 2) ** 2;
	}
	let auto: MonoMode;
	if (identical) auto = "LEFT";
	else if (sumR < sumL / 64) auto = "LEFT";
	else if (sumL < sumR / 64) auto = "RIGHT";
	else auto = "MIX";
	const diffDb = identical ? -Infinity : sig2 === 0 ? 0 : 10 * Math.log10(diff2 / sig2);
	const nearMono = diffDb < NEAR_MONO_DB;
	return { auto, identical, nearMono, diffDb, safe: identical || auto !== "MIX" || nearMono };
}

export function downmix(l: Float32Array, r: Float32Array, mode: MonoMode | undefined): Float32Array {
	if (mode === "LEFT") return Float32Array.from(l);
	if (mode === "RIGHT") return Float32Array.from(r);
	const out = new Float32Array(l.length);
	for (let i = 0; i < l.length; i++) out[i] = (l[i]! + r[i]!) / 2;
	return out;
}
