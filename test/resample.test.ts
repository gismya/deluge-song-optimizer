import { test } from "node:test";
import assert from "node:assert/strict";
import { resample, resampledLength } from "../lib/resample.ts";

const sine = (n: number, freq: number, rate: number, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate));

// Fit amplitude and phase of a sine at `freq` (least squares) and return the residual RMS relative to the signal.
function sineFit(x: Float32Array, freq: number, rate: number, from: number, to: number) {
	let ss = 0,
		sc = 0,
		cc = 0,
		xs = 0,
		xc = 0;
	for (let i = from; i < to; i++) {
		const s = Math.sin((2 * Math.PI * freq * i) / rate),
			c = Math.cos((2 * Math.PI * freq * i) / rate);
		ss += s * s;
		cc += c * c;
		sc += s * c;
		xs += x[i]! * s;
		xc += x[i]! * c;
	}
	const det = ss * cc - sc * sc;
	const a = (xs * cc - xc * sc) / det,
		b = (xc * ss - xs * sc) / det;
	let err = 0,
		sig = 0;
	for (let i = from; i < to; i++) {
		const y = a * Math.sin((2 * Math.PI * freq * i) / rate) + b * Math.cos((2 * Math.PI * freq * i) / rate);
		err += (x[i]! - y) ** 2;
		sig += y * y;
	}
	return { amp: Math.hypot(a, b), rel: Math.sqrt(err / sig) };
}

test("resampledLength rounds the scaled length", () => {
	assert.equal(resampledLength(48000, 48000, 44100), 44100);
	assert.equal(resampledLength(25013, 48000, 44100), 22981);
	assert.equal(resampledLength(1, 96000, 44100), 1);
	assert.equal(resampledLength(0, 48000, 44100), 0);
});

test("output length matches resampledLength", () => {
	for (const [n, from] of [
		[25013, 48000],
		[1000, 96000],
		[777, 22050],
		[5, 88200],
	] as const) {
		assert.equal(resample(new Float32Array(n), from, 44100).length, resampledLength(n, from, 44100));
	}
});

test("a 1 kHz sine at 48 kHz is still a 1 kHz sine at 44.1 kHz, same level", () => {
	const x = sine(48000, 1000, 48000);
	const y = resample(x, 48000, 44100);
	const fit = sineFit(y, 1000, 44100, 200, y.length - 200);
	assert.ok(Math.abs(fit.amp - 0.5) < 0.005, `amplitude ${fit.amp}`);
	assert.ok(fit.rel < 1e-3, `residual ${fit.rel}`);
	// the same fit at a slightly wrong pitch is much worse
	assert.ok(sineFit(y, 1010, 44100, 200, y.length - 200).rel > 0.1);
});

test("96 kHz down: content above the new Nyquist is removed, not aliased", () => {
	const x = sine(9600, 30000, 96000);
	const y = resample(x, 96000, 44100);
	let rms = 0;
	for (let i = 200; i < y.length - 200; i++) rms += y[i]! * y[i]!;
	rms = Math.sqrt(rms / (y.length - 400));
	assert.ok(rms < 0.005, `alias level ${rms}`);
});

test("DC stays DC and the same rate is a copy", () => {
	const y = resample(new Float32Array(4800).fill(0.25), 48000, 44100);
	for (let i = 100; i < y.length - 100; i++) assert.ok(Math.abs(y[i]! - 0.25) < 1e-3);
	const x = sine(100, 440, 44100);
	assert.deepEqual(resample(x, 44100, 44100), x);
});
