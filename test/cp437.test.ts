import { test } from "node:test";
import assert from "node:assert/strict";
import { cp437ToUnicode, unicodeToCp437 } from "../lib/cp437.ts";

test("CP437 bytes (as latin1 chars) map to Unicode and back", () => {
	const raw = "SAMPLES/\x8e\x94/k\x81ck.wav"; // Ä ö ü in CP437
	assert.equal(cp437ToUnicode(raw), "SAMPLES/Äö/kück.wav");
	assert.equal(unicodeToCp437("SAMPLES/Äö/kück.wav"), raw);
	assert.equal(cp437ToUnicode("plain & ascii"), "plain & ascii");
});

test("a character CP437 can't hold gives null", () => {
	assert.equal(unicodeToCp437("日本.wav"), null);
});
