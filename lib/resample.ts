// Band-limited resampling: a Kaiser-windowed sinc, read from a precomputed table.

const ZEROS = 32; // zero crossings each side of the kernel centre
const STEPS = 512; // table entries per zero crossing (linearly interpolated)
const BETA = 9; // Kaiser beta: about -90 dB stopband

function besselI0(x: number): number {
	let sum = 1,
		term = 1;
	for (let k = 1; k < 50; k++) {
		term *= (x / (2 * k)) ** 2;
		sum += term;
		if (term < sum * 1e-12) break;
	}
	return sum;
}

let TABLE: Float64Array | null = null;
function table(): Float64Array {
	if (TABLE) return TABLE;
	const n = ZEROS * STEPS + 2;
	const t0 = new Float64Array(n);
	TABLE = t0;
	const i0b = besselI0(BETA);
	for (let i = 0; i < n; i++) {
		const x = i / STEPS; // in zero crossings
		const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
		const t = x / ZEROS;
		t0[i] = t >= 1 ? 0 : (sinc * besselI0(BETA * Math.sqrt(1 - t * t))) / i0b;
	}
	return t0;
}

/** The output length for `len` frames: round(len * to / from). The XML position rescale uses the same lengths. */
export const resampledLength = (len: number, from: number, to: number): number => (len > 0 ? Math.max(1, Math.round((len * to) / from)) : 0);

/**
 * Resample one channel from `from` Hz to `to` Hz. Downsampling low-passes at 0.95 x the new Nyquist, so nothing
 * aliases; upsampling keeps the full band.
 */
export function resample(x: Float32Array, from: number, to: number): Float32Array {
	if (from === to) return Float32Array.from(x);
	const outLen = resampledLength(x.length, from, to);
	const y = new Float32Array(outLen);
	const tab = table();
	const ratio = from / to; // input frames per output frame
	const cutoff = Math.min(1, to / from) * 0.95; // fraction of the input Nyquist
	const half = ZEROS / cutoff; // kernel half-width in input frames
	const tabStep = cutoff * STEPS; // table index per input frame of distance
	const n = x.length;
	for (let j = 0; j < outLen; j++) {
		const t = j * ratio;
		const lo = Math.max(0, Math.ceil(t - half));
		const hi = Math.min(n - 1, Math.floor(t + half));
		let acc = 0;
		for (let k = lo; k <= hi; k++) {
			const pos = Math.abs(t - k) * tabStep;
			const i = pos | 0;
			const f = pos - i;
			acc += x[k]! * (tab[i]! + (tab[i + 1]! - tab[i]!) * f);
		}
		y[j] = acc * cutoff;
	}
	return y;
}
