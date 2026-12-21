import { test } from "node:test";
import assert from "node:assert/strict";
import { rescaleZone, rescaleSmplLoops } from "../lib/rescale.ts";

const OLD = 48000,
	NEW = 44100;

test("inside values scale by the length ratio", () => {
	assert.deepEqual(rescaleZone({ startSamplePos: 4800, endSamplePos: 24000 }, OLD, NEW), {
		startSamplePos: 4410,
		endSamplePos: 22050,
	});
});

test("0 stays 0 and the old length maps exactly to the new length", () => {
	assert.deepEqual(rescaleZone({ startSamplePos: 0, endSamplePos: 25013 }, 25013, 22981), {
		startSamplePos: 0,
		endSamplePos: 22981,
	});
});

test("sentinels past the end stay past the end, unchanged, in a zone", () => {
	for (const s of [9999999, 440999955]) {
		assert.deepEqual(rescaleZone({ startSamplePos: 10, endSamplePos: s }, OLD, NEW), {
			startSamplePos: 9,
			endSamplePos: s,
		});
	}
	assert.deepEqual(rescaleZone({ startSamplePos: 0, endSamplePos: 0 }, OLD, NEW), { startSamplePos: 0, endSamplePos: 0 });
});

test("audio clip: an end past the file scales (the clip's silence keeps its length) but stays past the end", () => {
	assert.deepEqual(rescaleZone({ startSamplePos: 0, endSamplePos: 96000 }, OLD, NEW, { audioClip: true }), {
		startSamplePos: 0,
		endSamplePos: 88200,
	});
	assert.deepEqual(rescaleZone({ startSamplePos: 0, endSamplePos: 48001 }, OLD, NEW, { audioClip: true }).endSamplePos, 44101);
	assert.deepEqual(rescaleZone({ startSamplePos: 0, endSamplePos: 9999999 }, OLD, NEW, { audioClip: true }).endSamplePos, 9999999);
});

test("values just inside stay inside", () => {
	const z = rescaleZone({ startSamplePos: 0, endSamplePos: OLD - 1 }, OLD, NEW);
	assert.ok(z.endSamplePos! <= NEW - 1);
});

test("non-zero loop points stay non-zero; absent loop points stay absent", () => {
	assert.deepEqual(rescaleZone({ startSamplePos: 0, endSamplePos: 1000, startLoopPos: 1, endLoopPos: 2 }, 96000, 44100), {
		startSamplePos: 0,
		endSamplePos: 459,
		startLoopPos: 1,
		endLoopPos: 2,
	});
	assert.deepEqual(rescaleZone({ startSamplePos: 5, endSamplePos: 10 }, OLD, NEW), { startSamplePos: 5, endSamplePos: 9 });
});

test("start < end and loopStart < loopEnd still hold after rounding", () => {
	const z = rescaleZone({ startSamplePos: 3, endSamplePos: 4, startLoopPos: 3, endLoopPos: 4 }, 96000, 44100);
	assert.ok(z.startSamplePos! < z.endSamplePos!, JSON.stringify(z));
	assert.ok(z.startLoopPos! < z.endLoopPos!, JSON.stringify(z));
	assert.ok(z.startLoopPos! >= 1);
	// at the very end of the file
	const e = rescaleZone({ startSamplePos: 95999, endSamplePos: 96000 }, 96000, 44100);
	assert.ok(e.startSamplePos! < e.endSamplePos! && e.endSamplePos === 44100, JSON.stringify(e));
});

test("smpl loops scale the same way, end clamped to the new length", () => {
	assert.deepEqual(rescaleSmplLoops([{ start: 1000, end: 20000 }], OLD, NEW), [{ start: 919, end: 18375 }]);
	assert.deepEqual(rescaleSmplLoops([{ start: 0, end: 47999 }], OLD, NEW), [{ start: 0, end: 44099 }]);
});
