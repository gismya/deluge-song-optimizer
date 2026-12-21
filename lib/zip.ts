// Zip read (stored + deflate, data descriptors) and write (stored, CRC32). No zip64.
// Reading inflates with the built-in DecompressionStream, which browsers and Node both have.

import { cp437ToUnicode } from "./cp437.ts";
import type { FileSource } from "./types.ts";

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

export function crc32(bytes: Uint8Array, crc = 0): number {
	let c = (crc ^ 0xffffffff) >>> 0;
	for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

async function inflateRaw(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function latin1(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
	return s;
}

/**
 * Parse a zip's central directory. Returns [{name, size, read: async () => Uint8Array}], directories skipped.
 * Entry data is inflated only when read() is called.
 */
export function readZip(bytes: Uint8Array<ArrayBuffer>): FileSource[] {
	const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let eocd = -1;
	for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
		if (v.getUint32(i, true) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error("This file isn't a zip (no end-of-zip record found).");
	const count = v.getUint16(eocd + 10, true);
	let p = v.getUint32(eocd + 16, true);
	if (count === 0xffff || p === 0xffffffff) throw new Error("zip64 archives aren't supported.");
	const entries: FileSource[] = [];
	for (let n = 0; n < count; n++) {
		if (v.getUint32(p, true) !== 0x02014b50) throw new Error("This zip's directory is damaged.");
		const flags = v.getUint16(p + 8, true);
		const method = v.getUint16(p + 10, true);
		const crc = v.getUint32(p + 16, true);
		const compSize = v.getUint32(p + 20, true);
		const size = v.getUint32(p + 24, true);
		const nameLen = v.getUint16(p + 28, true);
		const extraLen = v.getUint16(p + 30, true);
		const commentLen = v.getUint16(p + 32, true);
		const localOffset = v.getUint32(p + 42, true);
		const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
		const name = flags & 0x800 ? new TextDecoder().decode(nameBytes) : cp437ToUnicode(latin1(nameBytes));
		p += 46 + nameLen + extraLen + commentLen;
		if (name.endsWith("/")) continue;
		if (method !== 0 && method !== 8) throw new Error(`${name}: compression method ${method} isn't supported.`);
		if (flags & 1) throw new Error(`${name}: encrypted zips aren't supported.`);
		entries.push({
			name,
			size,
			async read() {
				if (v.getUint32(localOffset, true) !== 0x04034b50) throw new Error(`${name}: damaged zip entry.`);
				const start = localOffset + 30 + v.getUint16(localOffset + 26, true) + v.getUint16(localOffset + 28, true);
				const raw = bytes.subarray(start, start + compSize);
				const data = method === 0 ? raw.slice() : await inflateRaw(raw);
				if (data.length !== size || crc32(data) !== crc) throw new Error(`${name}: CRC mismatch, the zip is damaged.`);
				return data;
			},
		});
	}
	return entries;
}

/** Write a zip of stored (uncompressed) entries. Names are written as UTF-8 (flag bit 11). */
export function writeZip(entries: readonly { name: string; data: Uint8Array }[]): Uint8Array<ArrayBuffer> {
	const enc = new TextEncoder();
	const parts: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let offset = 0;
	const dosTime = 0,
		dosDate = (2026 - 1980) << 9 | (1 << 5) | 1;
	for (const { name, data } of entries) {
		const nameBytes = enc.encode(name);
		const crc = crc32(data);
		const lh = new Uint8Array(30);
		const lv = new DataView(lh.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(6, 0x800, true);
		lv.setUint16(8, 0, true);
		lv.setUint16(10, dosTime, true);
		lv.setUint16(12, dosDate, true);
		lv.setUint32(14, crc, true);
		lv.setUint32(18, data.length, true);
		lv.setUint32(22, data.length, true);
		lv.setUint16(26, nameBytes.length, true);
		parts.push(lh, nameBytes, data);

		const ch = new Uint8Array(46);
		const cv = new DataView(ch.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, 20, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(8, 0x800, true);
		cv.setUint16(12, dosTime, true);
		cv.setUint16(14, dosDate, true);
		cv.setUint32(16, crc, true);
		cv.setUint32(20, data.length, true);
		cv.setUint32(24, data.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(42, offset, true);
		central.push(ch, nameBytes);
		offset += 30 + nameBytes.length + data.length;
		if (offset > 0xffffffff) throw new Error("The package is over 4 GB, too big for a plain zip.");
	}
	const cdSize = central.reduce((n, b) => n + b.length, 0);
	const end = new Uint8Array(22);
	const ev = new DataView(end.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, cdSize, true);
	ev.setUint32(16, offset, true);
	const all = [...parts, ...central, end];
	const out = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
	let o = 0;
	for (const b of all) {
		out.set(b, o);
		o += b.length;
	}
	return out;
}
