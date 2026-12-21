// WAV / AIFF parsing, decoding to float, and plain-PCM WAV writing.
// The load rules mirror src/deluge/storage/audio/audio_file.cpp and audio_file_manager.cpp (cited per rule).

import type { AudioInfo, LoadProblem, LoadProblemCode, Smpl } from "./types.ts";

const FOURCC = (v: DataView, o: number): string => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

function ext80ToNumber(v: DataView, o: number): number {
	const exp = v.getUint16(o, false) & 0x7fff;
	const hi = v.getUint32(o + 2, false);
	const lo = v.getUint32(o + 6, false);
	if (exp === 0 && hi === 0 && lo === 0) return 0;
	return (hi * 2 ** 32 + lo) * 2 ** (exp - 16383 - 63);
}

/**
 * Parse an audio file's header. Never throws: an unknown file gives container null.
 * bytes may be the file's first part only (a header read over USB): then pass the whole file's size as fileSize, and
 * chunks past the end of bytes (often smpl, after data) aren't seen.
 * Returns {container, formatTag, extensible, float, channels, rate, bits, frames, dataOffset, dataBytes,
 *          chunks: [{id, offset, size}], dataLast, smpl, inst, clm, commSize, size}
 */
export function parseAudio(bytes: Uint8Array, fileSize = bytes.length): AudioInfo {
	const info: AudioInfo = {
		size: fileSize,
		container: null,
		formatTag: null,
		extensible: false,
		float: false,
		channels: 0,
		rate: 0,
		bits: 0,
		frames: 0,
		dataOffset: -1,
		dataBytes: 0,
		chunks: [],
		dataLast: false,
		smpl: null,
		inst: null,
		clm: null,
		commSize: null,
		bigEndian: false,
	};
	if (bytes.length < 12) return info;
	const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const head = FOURCC(v, 0),
		kind = FOURCC(v, 8);
	if (head === "RIFF" && kind === "WAVE") info.container = "wav";
	else if (head === "FORM" && kind === "AIFF") info.container = "aiff";
	else if (head === "FORM" && kind === "AIFC") info.container = "aifc";
	else return info;
	const le = info.container === "wav";
	info.bigEndian = !le;

	// Walk the chunks as the firmware does, odd sizes padded (audio_file.cpp:64-88). Only the first of each kind is read.
	let p = 12;
	while (p + 8 <= bytes.length) {
		const id = FOURCC(v, p);
		const size = v.getUint32(p + 4, le);
		const body = p + 8;
		info.chunks.push({ id, offset: p, size });
		const seen = info.chunks.filter((c) => c.id === id).length > 1;
		if (!seen) parseChunk(info, v, bytes, id, body, Math.min(size, bytes.length - body));
		p = body + size + (size & 1);
	}
	const dataId = le ? "data" : "SSND";
	const di = info.chunks.findIndex((c) => c.id === dataId);
	info.dataLast = di >= 0 && di === info.chunks.length - 1;
	if (info.dataOffset >= 0 && info.channels > 0 && info.bits > 0) {
		const block = info.channels * Math.ceil(info.bits / 8);
		info.dataBytes = Math.max(0, Math.min(info.dataBytes, fileSize - info.dataOffset));
		info.frames = Math.floor(info.dataBytes / block);
	}
	return info;
}

function parseChunk(info: AudioInfo, v: DataView, bytes: Uint8Array, id: string, o: number, size: number): void {
	if (info.container === "wav") {
		if (id === "fmt " && size >= 16) {
			info.formatTag = v.getUint16(o, true);
			info.channels = v.getUint16(o + 2, true);
			info.rate = v.getUint32(o + 4, true);
			info.bits = v.getUint16(o + 14, true);
			if (info.formatTag === 0xfffe) {
				info.extensible = true;
				info.subFormat = size >= 26 ? v.getUint16(o + 24, true) : null;
				info.float = info.subFormat === 3;
			} else info.float = info.formatTag === 3;
		} else if (id === "data") {
			info.dataOffset = o;
			info.dataBytes = v.getUint32(o - 4, true);
		} else if (id === "smpl" && size >= 36) {
			const n = v.getUint32(o + 28, true);
			const loops: Smpl["loops"] = [];
			for (let i = 0; i < n && o + 36 + 24 * i + 24 <= o + size; i++) {
				loops.push({ start: v.getUint32(o + 36 + 24 * i + 8, true), end: v.getUint32(o + 36 + 24 * i + 12, true) });
			}
			info.smpl = { unityNote: v.getUint32(o + 12, true), raw: bytes.slice(o, o + size), loops };
		} else if (id === "inst") {
			info.inst = bytes.slice(o, o + size);
		} else if (id === "clm ") {
			// Serum: "<!>2048 ..." (audio_file.cpp:259-276)
			const s = String.fromCharCode(...bytes.subarray(o, o + Math.min(size, 16)));
			const m = /^<!>(\d+)/.exec(s);
			if (m?.[1]) info.clm = parseInt(m[1], 10);
		}
	} else {
		if (id === "COMM") {
			info.commSize = size;
			if (size >= 18) {
				info.channels = v.getInt16(o, false);
				info.bits = v.getInt16(o + 6, false);
				info.rate = Math.round(ext80ToNumber(v, o + 8));
				info.formatTag = 1;
			}
		} else if (id === "SSND" && size >= 8) {
			info.dataOffset = o + 8 + v.getUint32(o, false);
			// the chunk's declared size, as for WAV's data chunk: `size` is clamped to the bytes we have, and over USB
			// only the file's first 4 KB are read
			info.dataBytes = v.getUint32(o - 4, false) - 8 - v.getUint32(o, false);
		}
	}
}

/** The chunk ids in file order. */
export const chunkOrder = (info: AudioInfo): string[] => info.chunks.map((c) => c.id);

/**
 * Why the Deluge won't load this file, as [{code, message}]. Empty = it loads.
 * Each rule cites the firmware check it mirrors.
 */
export function loadProblems(info: AudioInfo): LoadProblem[] {
	const out: LoadProblem[] = [];
	const add = (code: LoadProblemCode, message: string) => out.push({ code, message });
	if (info.size === 0) return [{ code: "empty", message: "The file is empty (audio_file_manager.cpp rejects 0-byte files)." }];
	if (info.size > 1024 ** 3) add("tooBig", "Over 1 GiB (kMaxFileSize).");
	if (info.container === "aifc")
		return [{ code: "aifc", message: "AIFF-C (compressed or float AIFF) isn't supported (audio_file_manager.cpp:861-875)." }];
	if (!info.container) return [{ code: "notAudio", message: "Not a RIFF/WAVE or FORM/AIFF file." }];
	if (info.container === "wav") {
		if (info.formatTag === null) add("noFmt", "No fmt chunk (FILE_CORRUPTED, audio_file.cpp:451-453).");
		else if (info.extensible)
			add("extensible", "WAVE_FORMAT_EXTENSIBLE header: the Deluge rejects it (audio_file.cpp:159-166).");
		else if (!(info.formatTag === 1 || (info.formatTag === 3 && info.bits === 32)))
			add("format", `Format tag ${info.formatTag} at ${info.bits} bits: only PCM, or 32-bit float, loads (audio_file.cpp:159-166).`);
	} else if (info.commSize !== 18) {
		add("comm18", `AIFF COMM chunk is ${info.commSize} bytes, the Deluge needs exactly 18 (audio_file.cpp:311-313).`);
	}
	if (info.formatTag !== null && ![8, 16, 24, 32].includes(info.bits))
		add("bits", `${info.bits}-bit audio isn't supported: 8, 16, 24 or 32 only (audio_file.cpp:142-156).`);
	if (info.formatTag !== null && (info.channels < 1 || info.channels > 2))
		add("channels", `${info.channels} channels: the Deluge loads mono or stereo only (audio_file.cpp:169-172).`);
	if (info.formatTag !== null && (info.rate < 5000 || info.rate > 96000))
		add("rate", `${info.rate} Hz is outside 5000-96000 Hz (audio_file.cpp:179-182).`);
	if (info.dataOffset < 0) add("noData", "No audio data chunk (FILE_CORRUPTED, audio_file.cpp:451-453).");
	return out;
}

/** Decode to one Float32Array per channel, integers scaled to [-1, 1). */
/** A decoded stereo file's two channels (decodeAudio's result), or an error if it hasn't exactly two. */
export function bothChannels(ch: readonly Float32Array[]): [Float32Array, Float32Array] {
	const [l, r] = ch;
	if (!l || !r || ch.length !== 2) throw new Error(`expected 2 channels, got ${ch.length}`);
	return [l, r];
}

export function decodeAudio(bytes: Uint8Array, info: AudioInfo): Float32Array<ArrayBuffer>[] {
	const { channels, frames } = info;
	const bps = Math.ceil(info.bits / 8);
	const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const le = !info.bigEndian;
	const out = Array.from({ length: channels }, () => new Float32Array(frames));
	let p = info.dataOffset;
	const signed8 = info.container !== "wav";
	for (let i = 0; i < frames; i++) {
		for (let c = 0; c < channels; c++, p += bps) {
			let s: number;
			if (info.float) s = info.bits === 64 ? v.getFloat64(p, le) : v.getFloat32(p, le);
			else if (bps === 1) s = signed8 ? v.getInt8(p) / 128 : (v.getUint8(p) - 128) / 128;
			else if (bps === 2) s = v.getInt16(p, le) / 32768;
			else if (bps === 3) {
				const b0 = v.getUint8(p),
					b1 = v.getUint8(p + 1),
					b2 = v.getUint8(p + 2);
				const u = le ? b0 | (b1 << 8) | (b2 << 16) : b2 | (b1 << 8) | (b0 << 16);
				s = ((u << 8) >> 8) / 8388608;
			} else s = v.getInt32(p, le) / 2147483648;
			out[c]![i] = s;
		}
	}
	return out;
}

// xorshift32, seeded, so dithered output is reproducible.
function rng(seed: number): () => number {
	let x = seed >>> 0 || 0x9e3779b9;
	return () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x / 4294967296;
	};
}

/**
 * Write a plain PCM WAV (format tag 1, never EXTENSIBLE): fmt, then smpl and inst if given, then data last.
 * channels: Float32Array[] (1 or 2), bits: 16 or 24. smpl: {raw, loops} (loops written into raw), inst: raw bytes.
 * dither: TPDF at 1 LSB before rounding (use when reducing bit depth).
 */
export function encodeWav({
	channels,
	rate,
	bits,
	smpl = null,
	inst = null,
	dither = false,
	seed = 1,
}: {
	channels: Float32Array[];
	rate: number;
	bits: number;
	smpl?: Pick<Smpl, "raw"> & Partial<Pick<Smpl, "loops">> | null;
	inst?: Uint8Array | null;
	dither?: boolean;
	seed?: number;
}): Uint8Array<ArrayBuffer> {
	const first = channels[0];
	if (!first || channels.length > 2) throw new Error("1 or 2 channels only");
	if (bits !== 16 && bits !== 24) throw new Error("16 or 24 bits only");
	const nch = channels.length,
		bps = bits / 8,
		frames = first.length;
	const chunks: [string, Uint8Array][] = [];
	const fmt = new Uint8Array(16);
	const fv = new DataView(fmt.buffer);
	fv.setUint16(0, 1, true);
	fv.setUint16(2, nch, true);
	fv.setUint32(4, rate, true);
	fv.setUint32(8, rate * nch * bps, true);
	fv.setUint16(12, nch * bps, true);
	fv.setUint16(14, bits, true);
	chunks.push(["fmt ", fmt]);
	if (smpl) {
		const raw = smpl.raw.slice();
		const sv = new DataView(raw.buffer);
		if (raw.length >= 12) sv.setUint32(8, Math.round(1e9 / rate), true);
		(smpl.loops || []).forEach((l, i) => {
			const o = 36 + 24 * i;
			if (o + 16 <= raw.length) {
				sv.setUint32(o + 8, l.start, true);
				sv.setUint32(o + 12, l.end, true);
			}
		});
		chunks.push(["smpl", raw]);
	}
	if (inst) chunks.push(["inst", inst]);

	const data = new Uint8Array(frames * nch * bps);
	const dv = new DataView(data.buffer);
	const scale = 2 ** (bits - 1),
		max = scale - 1,
		min = -scale;
	const rand = rng(seed);
	let p = 0;
	for (let i = 0; i < frames; i++) {
		for (let c = 0; c < nch; c++, p += bps) {
			let s = channels[c]![i]! * scale;
			if (dither) s += rand() - rand();
			s = Math.round(s);
			if (s > max) s = max;
			else if (s < min) s = min;
			if (bps === 2) dv.setInt16(p, s, true);
			else {
				data[p] = s & 0xff;
				data[p + 1] = (s >> 8) & 0xff;
				data[p + 2] = (s >> 16) & 0xff;
			}
		}
	}
	chunks.push(["data", data]);

	const total = 12 + chunks.reduce((n, [, b]) => n + 8 + b.length + (b.length & 1), 0);
	const out = new Uint8Array(total);
	const ov = new DataView(out.buffer);
	const put = (s: string, o: number) => [...s].forEach((ch, i) => (out[o + i] = ch.charCodeAt(0)));
	put("RIFF", 0);
	ov.setUint32(4, total - 8, true);
	put("WAVE", 8);
	let o = 12;
	for (const [id, b] of chunks) {
		put(id, o);
		ov.setUint32(o + 4, b.length, true);
		out.set(b, o + 8);
		o += 8 + b.length + (b.length & 1);
	}
	return out;
}
