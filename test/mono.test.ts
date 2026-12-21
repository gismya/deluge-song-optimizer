import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyStereo, downmix } from "../lib/mono.ts";

const f = (a: ArrayLike<number>) => Float32Array.from(a);

test("identical channels: AUTO picks LEFT and the fix is safe", () => {
	const x = f([0.1, -0.2, 0.3, -0.4]);
	const c = classifyStereo(x, f(x));
	assert.equal(c.identical, true);
	assert.equal(c.auto, "LEFT");
	assert.equal(c.safe, true);
});

test("right channel under 1/64 of the left (by sum of |x|): LEFT", () => {
	const l = f([0.5, -0.5, 0.5, -0.5]); // sum 2
	const r = f([0.01, -0.01, 0.01, 0.0]); // sum 0.03 < 2/64 = 0.03125
	const c = classifyStereo(l, r);
	assert.equal(c.auto, "LEFT");
	assert.equal(c.safe, true);
});

test("the 1/64 rule is strict: exactly 1/64 is MIX", () => {
	const l = f([0.64, 0]);
	const r = f([0.01, 0]);
	assert.equal(classifyStereo(l, r).auto, "MIX");
});

test("left channel near-silent: RIGHT", () => {
	const c = classifyStereo(f([0, 0.001, 0]), f([0.5, -0.5, 0.5]));
	assert.equal(c.auto, "RIGHT");
	assert.equal(c.safe, true);
});

test("real stereo content: MIX, not safe", () => {
	const l = f([0.5, -0.1, 0.3, 0.2]);
	const r = f([-0.3, 0.4, 0.1, -0.2]);
	const c = classifyStereo(l, r);
	assert.equal(c.auto, "MIX");
	assert.equal(c.identical, false);
	assert.equal(c.safe, false);
});

test("MIX with L and R nearly equal (difference below -60 dB of the signal) is safe", () => {
	const n = 1000;
	const l = f(Array.from({ length: n }, (_, i) => Math.sin(i / 7) * 0.5));
	const r = f(Array.from(l, (v, i) => v + (i % 2 ? 1e-4 : -1e-4)));
	const c = classifyStereo(l, r);
	assert.equal(c.auto, "MIX");
	assert.equal(c.identical, false);
	assert.equal(c.safe, true);
	const r2 = f(Array.from(l, (v, i) => v + (i % 2 ? 1e-2 : -1e-2)));
	assert.equal(classifyStereo(l, r2).safe, false, "-30 dB difference is real stereo");
});

test("silence in both channels is identical, so LEFT", () => {
	const c = classifyStereo(f([0, 0]), f([0, 0]));
	assert.equal(c.auto, "LEFT");
	assert.equal(c.safe, true);
});

test("downmix modes; MIX can't clip", () => {
	const l = f([1 - 2 ** -15, -1, 0.25]);
	const r = f([1 - 2 ** -15, -1, -0.75]);
	assert.deepEqual(Array.from(downmix(l, r, "LEFT")), Array.from(l));
	assert.deepEqual(Array.from(downmix(l, r, "RIGHT")), Array.from(r));
	assert.deepEqual(Array.from(downmix(l, r, "MIX")), [1 - 2 ** -15, -1, -0.25]);
});
