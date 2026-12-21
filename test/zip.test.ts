import { test } from "node:test";
import assert from "node:assert/strict";
import { readZip, writeZip, crc32 } from "../lib/zip.ts";
import { makeZipDeflate, first, must } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);

test("crc32 matches the known check value", () => {
	assert.equal(crc32(enc("123456789")), 0xcbf43926);
});

test("writeZip then readZip gives the same entries back", async () => {
	const big = new Uint8Array(70000).map((_, i) => (i * 7) & 0xff);
	const entries = [
		{ name: "SONGS/A OPT.XML", data: enc("<song></song>\n") },
		{ name: "SAMPLES/Ä & B/kick_OPT.WAV", data: big },
		{ name: "OPTIMIZED.txt", data: new Uint8Array(0) },
	];
	const zip = writeZip(entries);
	const back = readZip(zip);
	assert.deepEqual(
		back.map((e) => e.name),
		entries.map((e) => e.name),
	);
	for (const [i, e] of entries.entries()) {
		const b = must(back[i]);
		assert.equal(b.size, e.data.length);
		assert.deepEqual(await b.read(), e.data);
	}
});

test("readZip reads deflated entries with data descriptors", async () => {
	const data = enc("hello hello hello hello deluge ".repeat(200));
	const zip = makeZipDeflate([
		{ name: "SONGS/X.XML", data },
		{ name: "dir/", data: new Uint8Array(0), store: true },
		{ name: "SAMPLES/s.wav", data: new Uint8Array([1, 2, 3]), store: true },
	]);
	const back = readZip(zip);
	assert.deepEqual(
		back.map((e) => e.name),
		["SONGS/X.XML", "SAMPLES/s.wav"],
		"directory entries are skipped",
	);
	const [song, sample] = first(back, 2);
	assert.deepEqual(await song.read(), data);
	assert.deepEqual(await sample.read(), new Uint8Array([1, 2, 3]));
});

test("readZip rejects a file that isn't a zip", () => {
	assert.throws(() => readZip(enc("not a zip at all, sorry")), /zip/i);
});

test("readZip detects a corrupted entry by its CRC", async () => {
	const zip = writeZip([{ name: "a.bin", data: enc("abcdef") }]);
	const i = zip.indexOf("c".charCodeAt(0));
	zip[i] = "x".charCodeAt(0);
	await assert.rejects(must(readZip(zip)[0]).read(), /CRC/);
});
