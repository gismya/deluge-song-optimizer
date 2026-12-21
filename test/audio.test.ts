import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAudio, decodeAudio, encodeWav, loadProblems, chunkOrder } from "../lib/audio.ts";
import { makeWav, makeAiff, chunk, smplBody, stereoNoise, Rng, first, must } from "./helpers.ts";

const ints = (ch: ArrayLike<number>, scale: number): number[] => Array.from(ch, (v) => Math.round(v * scale));

test("parses 16-bit stereo PCM and decodes it exactly", () => {
	const frames = stereoNoise(1, 1001);
	const bytes = makeWav({ frames, bits: 16 });
	const info = parseAudio(bytes);
	assert.equal(info.container, "wav");
	assert.equal(info.formatTag, 1);
	assert.equal(info.channels, 2);
	assert.equal(info.rate, 44100);
	assert.equal(info.bits, 16);
	assert.equal(info.frames, 1001);
	assert.equal(info.float, false);
	assert.deepEqual(loadProblems(info), []);
	const [l, r] = first(decodeAudio(bytes, info), 2);
	assert.deepEqual(
		ints(l, 32768),
		frames.map((f) => f[0]),
	);
	assert.deepEqual(
		ints(r, 32768),
		frames.map((f) => f[1]),
	);
});

test("decodes 24-bit and 32-bit integer PCM", () => {
	for (const bits of [24, 32]) {
		const lim = 2 ** (bits - 1);
		const rng = new Rng(bits);
		// 32-bit values that a float32 holds exactly (24 significant bits)
		const frames = Array.from({ length: 300 }, () => [
			rng.next(-8388608, 8388607) * (bits === 32 ? 256 : 1),
			rng.next(-8388608, 8388607) * (bits === 32 ? 256 : 1),
		]);
		frames.push([-lim, lim - (bits === 32 ? 256 : 1)]);
		const bytes = makeWav({ frames, bits, rate: 48000 });
		const info = parseAudio(bytes);
		assert.equal(info.bits, bits);
		assert.equal(info.rate, 48000);
		const [l, r] = first(decodeAudio(bytes, info), 2);
		assert.deepEqual(
			ints(l, lim),
			frames.map((f) => f[0]),
		);
		assert.deepEqual(
			ints(r, lim),
			frames.map((f) => f[1]),
		);
	}
});

test("decodes 32-bit float and flags it as costing a load pass", () => {
	const frames = [
		[0.5, -0.25],
		[1.5, -2],
		[0, 0.125],
	];
	const bytes = makeWav({ frames, bits: 32, tag: 3, float: true });
	const info = parseAudio(bytes);
	assert.equal(info.formatTag, 3);
	assert.equal(info.float, true);
	assert.deepEqual(loadProblems(info), [], "the firmware loads 32-bit float");
	const [l, r] = first(decodeAudio(bytes, info), 2);
	assert.deepEqual(Array.from(l), [0.5, 1.5, 0]);
	assert.deepEqual(Array.from(r), [-0.25, -2, 0.125]);
});

test("8-bit PCM is unsigned", () => {
	const bytes = makeWav({ frames: [[0], [128], [255]], bits: 8 });
	const info = parseAudio(bytes);
	const [m] = first(decodeAudio(bytes, info), 1);
	assert.deepEqual(Array.from(m), [-1, 0, 127 / 128]);
});

test("WAVE_FORMAT_EXTENSIBLE parses, decodes by its sub-format, and is flagged as unloadable", () => {
	const frames = stereoNoise(3, 50, -8388608, 8388607);
	const pcm = makeWav({ frames, bits: 24, tag: 0xfffe, subFormat: 1 });
	const info = parseAudio(pcm);
	assert.equal(info.formatTag, 0xfffe);
	assert.equal(info.extensible, true);
	assert.equal(info.float, false);
	assert.deepEqual(
		loadProblems(info).map((p) => p.code),
		["extensible"],
	);
	assert.deepEqual(
		ints(must(decodeAudio(pcm, info)[0]), 8388608),
		frames.map((f) => f[0]),
	);

	const flt = makeWav({ frames: [[0.5], [-0.5]], bits: 32, tag: 0xfffe, subFormat: 3, float: true });
	const finfo = parseAudio(flt);
	assert.equal(finfo.float, true);
	assert.deepEqual(Array.from(must(decodeAudio(flt, finfo)[0])), [0.5, -0.5]);
});

test("loadProblems follows the firmware's load rules", () => {
	const codes = (bytes: Uint8Array) => loadProblems(parseAudio(bytes)).map((p) => p.code);
	assert.deepEqual(codes(makeWav({ frames: [[0]], rate: 4000 })), ["rate"]);
	assert.deepEqual(codes(makeWav({ frames: [[0]], rate: 192000 })), ["rate"]);
	assert.deepEqual(codes(makeWav({ frames: [[0, 0, 0]] })), ["channels"]);
	assert.deepEqual(codes(makeWav({ frames: [[0]], bits: 16, tag: 3 })), ["format"]);
	assert.deepEqual(codes(makeAiff({ frames: [[0, 0]], aifc: true })), ["aifc"]);
	assert.deepEqual(codes(new Uint8Array(0)), ["empty"]);
	assert.deepEqual(codes(new TextEncoder().encode("hello there, not audio")), ["notAudio"]);
});

test("parses smpl and inst chunks, and chunks before and after data", () => {
	const frames = stereoNoise(4, 100);
	const bytes = makeWav({
		frames,
		before: [chunk("junk", new Uint8Array(5)), chunk("smpl", smplBody({ unity: 62, loops: [[10, 90]] }))],
		after: [chunk("inst", new Uint8Array([60, 0xfe, 0, 0, 127, 0, 127]))],
	});
	const info = parseAudio(bytes);
	assert.deepEqual(chunkOrder(info), ["fmt ", "junk", "smpl", "data", "inst"]);
	assert.ok(info.smpl);
	assert.equal(info.smpl.unityNote, 62);
	assert.deepEqual(info.smpl.loops, [{ start: 10, end: 90 }]);
	assert.ok(info.inst);
	assert.deepEqual(Array.from(info.inst), [60, 0xfe, 0, 0, 127, 0, 127]);
	assert.equal(info.dataLast, false);
});

test("parses a Serum clm chunk as a wavetable marker", () => {
	const clm = chunk("clm ", new TextEncoder().encode("<!>2048 01000000 wavetable (www.xferrecords.com)"));
	const bytes = makeWav({ frames: Array.from({ length: 2048 }, () => [0]), before: [clm] });
	assert.equal(parseAudio(bytes).clm, 2048);
});

test("parses 16- and 24-bit AIFF", () => {
	for (const bits of [16, 24]) {
		const frames = stereoNoise(5, 77, -(2 ** (bits - 1)), 2 ** (bits - 1) - 1);
		const bytes = makeAiff({ frames, bits, rate: 48000 });
		const info = parseAudio(bytes);
		assert.equal(info.container, "aiff");
		assert.equal(info.rate, 48000);
		assert.equal(info.bits, bits);
		assert.equal(info.frames, 77);
		assert.deepEqual(loadProblems(info), []);
		assert.deepEqual(
			ints(must(decodeAudio(bytes, info)[1]), 2 ** (bits - 1)),
			frames.map((f) => f[1]),
		);
	}
});

test("encodeWav writes plain PCM the firmware loads, with smpl/inst before data and data last", () => {
	const l = Float32Array.from([0, 0.5, -0.5, -1, 32767 / 32768]);
	const bytes = encodeWav({
		channels: [l],
		rate: 44100,
		bits: 16,
		smpl: { raw: smplBody({ unity: 61, loops: [[1, 4]] }), loops: [{ start: 1, end: 4 }] },
		inst: new Uint8Array([61, 0, 0, 0, 127, 0, 127]),
	});
	const info = parseAudio(bytes);
	assert.equal(info.formatTag, 1);
	assert.equal(info.channels, 1);
	assert.equal(info.bits, 16);
	assert.deepEqual(chunkOrder(info), ["fmt ", "smpl", "inst", "data"]);
	assert.equal(info.dataLast, true);
	assert.ok(info.smpl);
	assert.equal(info.smpl.unityNote, 61);
	assert.deepEqual(info.smpl.loops, [{ start: 1, end: 4 }]);
	assert.deepEqual(ints(must(decodeAudio(bytes, info)[0]), 32768), [0, 16384, -16384, -32768, 32767]);
	const riffSize = new DataView(bytes.buffer).getUint32(4, true);
	assert.equal(riffSize, bytes.length - 8);
});

test("encodeWav writes 24-bit stereo exactly and pads an odd data chunk", () => {
	const frames = stereoNoise(6, 3, -8388608, 8388607);
	const left = Float32Array.from(frames, (f) => f[0] / 8388608);
	const ch = [left, Float32Array.from(frames, (f) => f[1] / 8388608)];
	const bytes = encodeWav({ channels: [left.subarray(0, 1)], rate: 44100, bits: 24 });
	assert.equal(bytes.length % 2, 0, "odd data chunk padded");
	assert.equal(parseAudio(bytes).frames, 1);
	const st = encodeWav({ channels: ch, rate: 96000, bits: 24 });
	const info = parseAudio(st);
	assert.equal(info.rate, 96000);
	assert.deepEqual(
		ints(must(decodeAudio(st, info)[1]), 8388608),
		frames.map((f) => f[1]),
	);
});

test("encodeWav clips out-of-range floats instead of wrapping", () => {
	const bytes = encodeWav({ channels: [Float32Array.from([1.5, -3])], rate: 44100, bits: 16 });
	assert.deepEqual(ints(must(decodeAudio(bytes, parseAudio(bytes))[0]), 32768), [32767, -32768]);
});

test("encodeWav dithers (TPDF) only when asked, staying within 1 LSB of the rounded value", () => {
	const x = Float32Array.from({ length: 4000 }, (_, i) => Math.sin(i / 10) * 0.3 + 1e-6);
	const plain = encodeWav({ channels: [x], rate: 44100, bits: 16 });
	const dith = encodeWav({ channels: [x], rate: 44100, bits: 16, dither: true, seed: 1 });
	const a = ints(must(decodeAudio(plain, parseAudio(plain))[0]), 32768);
	const b = ints(must(decodeAudio(dith, parseAudio(dith))[0]), 32768);
	assert.ok(a.some((v, i) => v !== b[i]), "dither changes some samples");
	assert.ok(
		a.every((v, i) => Math.abs(v - b[i]!) <= 1),
		"by at most 1 LSB",
	);
});

test("an AIFF read from its first 4 KB still knows its length (the USB header read)", () => {
	const frames = Array.from({ length: 20000 }, (_, i) => [i % 1000, -(i % 1000)]);
	const full = makeAiff({ frames, bits: 24, rate: 48000 });
	const head = parseAudio(full.slice(0, 4096), full.length);
	assert.equal(head.frames, 20000);
	assert.equal(head.dataBytes, parseAudio(full).dataBytes);
});
