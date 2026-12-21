// Build WAV and AIFF bytes from sample frames: the example song (example.ts) and the tests use these.

/** A frame: one integer per channel, at the file's depth (or floats, for a float file). */
export type Frame = number[];

export class Rng {
	state: number;
	// The LCG from the mono milestone's fixtures.py, so fixtures are the same on every run.
	constructor(seed: number) {
		this.state = seed;
	}
	next(lo: number, hi: number): number {
		this.state = (this.state * 1103515245 + 12345) % 2147483648;
		return lo + (this.state % (hi - lo + 1));
	}
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

export function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

function u32le(v: number): Uint8Array {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, v >>> 0, true);
	return b;
}

export function chunk(tag: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
	const pad = body.length & 1 ? [new Uint8Array(1)] : [];
	return concat([ascii(tag), u32le(body.length), body, ...pad]);
}

export function fmtBody({
	tag = 1,
	channels,
	rate,
	bits,
	subFormat = null,
}: {
	tag?: number;
	channels: number;
	rate: number;
	bits: number;
	subFormat?: number | null;
}): Uint8Array {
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

export function smplBody({
	rate = 44100,
	unity = 60,
	fraction = 0,
	loops = [],
}: {
	rate?: number;
	unity?: number;
	fraction?: number;
	loops?: [number, number][];
}): Uint8Array<ArrayBuffer> {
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
export function encodeFrames(frames: readonly Frame[], bits: number, { float = false, bigEndian = false } = {}): Uint8Array {
	const bytes = bits / 8;
	const out = new Uint8Array(frames.length * (frames[0]?.length ?? 0) * bytes);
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
}: {
	frames: readonly Frame[];
	bits?: number;
	rate?: number;
	tag?: number;
	subFormat?: number | null;
	before?: Uint8Array[];
	after?: Uint8Array[];
	float?: boolean;
}): Uint8Array<ArrayBuffer> {
	const channels = frames[0]?.length ?? 1;
	const chunks = [
		chunk("fmt ", fmtBody({ tag, channels, rate, bits, subFormat })),
		...before,
		chunk("data", encodeFrames(frames, bits, { float })),
		...after,
	];
	const body = concat([ascii("WAVE"), ...chunks]);
	return concat([ascii("RIFF"), u32le(body.length), body]);
}

function ext80(value: number): Uint8Array {
	const b = new Uint8Array(10);
	const v = new DataView(b.buffer);
	const exponent = Math.floor(Math.log2(value));
	v.setUint16(0, 16383 + exponent, false);
	const mant = BigInt(value) << BigInt(63 - exponent);
	v.setBigUint64(2, mant, false);
	return b;
}

export function makeAiff({
	frames,
	bits = 16,
	rate = 44100,
	aifc = false,
}: {
	frames: readonly Frame[];
	bits?: number;
	rate?: number;
	aifc?: boolean;
}): Uint8Array<ArrayBuffer> {
	const channels = frames[0]?.length ?? 1;
	const comm = new Uint8Array(18);
	const cv = new DataView(comm.buffer);
	cv.setInt16(0, channels, false);
	cv.setUint32(2, frames.length, false);
	cv.setInt16(6, bits, false);
	comm.set(ext80(rate), 8);
	const ssnd = concat([new Uint8Array(8), encodeFrames(frames, bits, { bigEndian: true })]);
	const be = (tag: string, body: Uint8Array) => {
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

export function stereoNoise(seed: number, n: number, lo = -32768, hi = 32767): [number, number][] {
	const rng = new Rng(seed);
	const out: [number, number][] = [];
	for (let i = 0; i < n; i++) out.push([rng.next(lo, hi), rng.next(lo, hi)]);
	return out;
}
