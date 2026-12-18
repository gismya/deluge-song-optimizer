// Test helpers: build WAV/AIFF/zip bytes by hand, independently of the code under test.

import { deflateRawSync } from "node:zlib";

export class Rng {
	// The LCG from the mono milestone's fixtures.py, so fixtures are the same on every run.
	constructor(seed) {
		this.state = seed;
	}
	next(lo, hi) {
		this.state = (this.state * 1103515245 + 12345) % 2147483648;
		return lo + (this.state % (hi - lo + 1));
	}
}

const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

export function concat(parts) {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

function u32le(v) {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, v >>> 0, true);
	return b;
}

export function chunk(tag, body) {
	const pad = body.length & 1 ? [new Uint8Array(1)] : [];
	return concat([ascii(tag), u32le(body.length), body, ...pad]);
}

export function fmtBody({ tag = 1, channels, rate, bits, subFormat = null }) {
	const bytesPer = bits / 8;
	const len = subFormat == null ? 16 : 40;
	const b = new Uint8Array(len);
	const v = new DataView(b.buffer);
	v.setUint16(0, tag, true);
	v.setUint16(2, channels, true);
	v.setUint32(4, rate, true);
	v.setUint32(8, rate * channels * bytesPer, true);
	v.setUint16(12, channels * bytesPer, true);
	v.setUint16(14, bits, true);
	if (subFormat != null) {
		v.setUint16(16, 22, true); // cbSize
		v.setUint16(18, bits, true); // valid bits
		v.setUint32(20, channels === 2 ? 3 : 4, true); // channel mask
		v.setUint16(24, subFormat, true); // first two bytes of the GUID
		b.set([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 26);
	}
	return b;
}

export function smplBody({ rate = 44100, unity = 60, fraction = 0, loops = [] }) {
	const b = new Uint8Array(36 + 24 * loops.length);
	const v = new DataView(b.buffer);
	v.setUint32(8, Math.round(1e9 / rate), true);
	v.setUint32(12, unity, true);
	v.setUint32(16, fraction, true);
	v.setUint32(28, loops.length, true);
	loops.forEach(([s, e], i) => {
		v.setUint32(36 + 24 * i + 8, s, true);
		v.setUint32(36 + 24 * i + 12, e, true);
	});
	return b;
}

// frames: array of arrays of integers at the file's depth (or floats when float=true)
export function encodeFrames(frames, bits, { float = false, bigEndian = false } = {}) {
	const bytes = bits / 8;
	const out = new Uint8Array(frames.length * frames[0].length * bytes);
	const v = new DataView(out.buffer);
	let o = 0;
	for (const f of frames) {
		for (const s of f) {
			if (float) v.setFloat32(o, s, true);
			else if (bits === 8) v.setUint8(o, s);
			else if (bits === 16) v.setInt16(o, s, !bigEndian);
			else if (bits === 24) {
				const u = s & 0xffffff;
				const bs = [u & 0xff, (u >> 8) & 0xff, (u >> 16) & 0xff];
				if (bigEndian) bs.reverse();
				out.set(bs, o);
			} else v.setInt32(o, s, !bigEndian);
			o += bytes;
		}
	}
	return out;
}

export function makeWav({
	frames,
	bits = 16,
	rate = 44100,
	tag = 1,
	subFormat = null,
	before = [],
	after = [],
	float = false,
}) {
	const channels = frames[0].length;
	const chunks = [
		chunk("fmt ", fmtBody({ tag, channels, rate, bits, subFormat })),
		...before,
		chunk("data", encodeFrames(frames, bits, { float })),
		...after,
	];
	const body = concat([ascii("WAVE"), ...chunks]);
	return concat([ascii("RIFF"), u32le(body.length), body]);
}

function ext80(value) {
	const b = new Uint8Array(10);
	const v = new DataView(b.buffer);
	const exponent = Math.floor(Math.log2(value));
	v.setUint16(0, 16383 + exponent, false);
	const mant = BigInt(value) << BigInt(63 - exponent);
	v.setBigUint64(2, mant, false);
	return b;
}

export function makeAiff({ frames, bits = 16, rate = 44100, aifc = false }) {
	const channels = frames[0].length;
	const comm = new Uint8Array(18);
	const cv = new DataView(comm.buffer);
	cv.setInt16(0, channels, false);
	cv.setUint32(2, frames.length, false);
	cv.setInt16(6, bits, false);
	comm.set(ext80(rate), 8);
	const ssnd = concat([new Uint8Array(8), encodeFrames(frames, bits, { bigEndian: true })]);
	const be = (tag, body) => {
		const h = new Uint8Array(8);
		h.set(ascii(tag));
		new DataView(h.buffer).setUint32(4, body.length, false);
		return concat([h, body, body.length & 1 ? new Uint8Array(1) : new Uint8Array(0)]);
	};
	const body = concat([ascii(aifc ? "AIFC" : "AIFF"), be("COMM", comm), be("SSND", ssnd)]);
	const h = new Uint8Array(8);
	h.set(ascii("FORM"));
	new DataView(h.buffer).setUint32(4, body.length, false);
	return concat([h, body]);
}

export function stereoNoise(seed, n, lo = -32768, hi = 32767) {
	const rng = new Rng(seed);
	const out = [];
	for (let i = 0; i < n; i++) out.push([rng.next(lo, hi), rng.next(lo, hi)]);
	return out;
}

// A zip written the way other tools do: deflate, data descriptors, optional CP437 names.
export function makeZipDeflate(entries, { descriptor = true } = {}) {
	const local = [];
	const central = [];
	let offset = 0;
	for (const { name, data, store = false } of entries) {
		const nameBytes = new TextEncoder().encode(name);
		const comp = store ? data : new Uint8Array(deflateRawSync(data));
		const crc = crc32ref(data);
		const flags = (descriptor ? 8 : 0) | 0x800;
		const lh = new Uint8Array(30);
		const lv = new DataView(lh.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(6, flags, true);
		lv.setUint16(8, store ? 0 : 8, true);
		if (!descriptor) {
			lv.setUint32(14, crc, true);
			lv.setUint32(18, comp.length, true);
			lv.setUint32(22, data.length, true);
		}
		lv.setUint16(26, nameBytes.length, true);
		const parts = [lh, nameBytes, comp];
		if (descriptor) {
			const dd = new Uint8Array(16);
			const dv = new DataView(dd.buffer);
			dv.setUint32(0, 0x08074b50, true);
			dv.setUint32(4, crc, true);
			dv.setUint32(8, comp.length, true);
			dv.setUint32(12, data.length, true);
			parts.push(dd);
		}
		const ch = new Uint8Array(46);
		const cv = new DataView(ch.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, 20, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(8, flags, true);
		cv.setUint16(10, store ? 0 : 8, true);
		cv.setUint32(16, crc, true);
		cv.setUint32(20, comp.length, true);
		cv.setUint32(24, data.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(42, offset, true);
		central.push(concat([ch, nameBytes]));
		const l = concat(parts);
		local.push(l);
		offset += l.length;
	}
	const cd = concat(central);
	const end = new Uint8Array(22);
	const ev = new DataView(end.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, cd.length, true);
	ev.setUint32(16, offset, true);
	return concat([...local, cd, end]);
}

function crc32ref(data) {
	let c = 0xffffffff;
	for (const b of data) {
		c ^= b;
		for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
	}
	return (c ^ 0xffffffff) >>> 0;
}

export const latin1 = (bytes) => Buffer.from(bytes).toString("latin1");
export const fromLatin1 = (s) => new Uint8Array(Buffer.from(s, "latin1"));
