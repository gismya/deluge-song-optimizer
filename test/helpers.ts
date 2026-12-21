// Test helpers: build WAV/AIFF/zip bytes by hand, independently of the code under test.

import { deflateRawSync } from "node:zlib";
import assert from "node:assert/strict";

export * from "../lib/wavgen.ts";
import { concat } from "../lib/wavgen.ts";

// A zip written the way other tools do: deflate, data descriptors, optional CP437 names.
export function makeZipDeflate(entries: readonly { name: string; data: Uint8Array; store?: boolean }[], { descriptor = true } = {}): Uint8Array<ArrayBuffer> {
	const local: Uint8Array[] = [];
	const central: Uint8Array[] = [];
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

function crc32ref(data: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of data) {
		c ^= b;
		for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
	}
	return (c ^ 0xffffffff) >>> 0;
}

export const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");
export const fromLatin1 = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(s, "latin1"));

/** The value, after asserting it's there (a find() or a get() the test expects to hit). */
export function must<T>(value: T | null | undefined, what = "the value"): T {
	assert.ok(value != null, `${what} is missing`);
	return value;
}

type Tuple<T, N extends number, R extends T[] = []> = R["length"] extends N ? R : Tuple<T, N, [...R, T]>;

/** The array's first n items, after asserting there are that many: const [kick, snare] = first(records, 2). */
export function first<T, N extends number>(items: readonly T[], n: N, what = "the items"): Tuple<T, N> {
	assert.ok(items.length >= n, `${what}: ${items.length}, not ${n}`);
	return items.slice(0, n) as Tuple<T, N>;
}
