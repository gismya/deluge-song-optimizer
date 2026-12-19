import { test } from "node:test";
import assert from "node:assert/strict";
import { runRules } from "../lib/rules.js";

// An analysis with only the fields the advice rules read.
const sound = (name, more = {}) => ({
	name,
	unison: 1,
	timeStretch: false,
	polyphonic: "auto",
	arp: false,
	release: null,
	lpfMode: "24dB",
	modFXType: "none",
	oscTypes: [],
	dx7EngineMode: null,
	voicePriority: "1",
	...more,
});
const analysis = (sounds) => ({ sounds, audioClips: [], refs: [], files: new Map() });

test("advice says the setting's why once, and each sound it applies to as a subject with a short detail", () => {
	const findings = runRules(
		analysis([
			sound("VOX_D", { timeStretch: true }),
			sound("VOX_D2", { timeStretch: true }),
			sound("PAD", { unison: 4, polyphonic: "poly", arp: true, release: 10 }),
			sound("BASS", { unison: 2 }),
		]),
	);
	const stretch = findings.filter((f) => f.rule === "A-timestretch");
	assert.deepEqual(
		stretch.map((f) => f.subject),
		["VOX_D", "VOX_D2"],
	);
	assert.match(stretch[0].why, /most expensive way to play a sample/);
	assert.equal(stretch[0].why, stretch[1].why, "one explanation for the whole setting");
	assert.doesNotMatch(stretch[0].detail ?? "", /most expensive/, "the per-sound detail doesn't repeat the why");

	const unison = findings.filter((f) => f.rule === "A-unison");
	assert.deepEqual(
		unison.map((f) => [f.subject, f.detail]),
		[
			["PAD", "UNISON 4"],
			["BASS", "UNISON 2"],
		],
	);
	const poly = findings.find((f) => f.rule === "A-poly");
	assert.equal(poly.subject, "PAD");
	assert.equal(poly.detail, "arpeggiator on, long release");
});
