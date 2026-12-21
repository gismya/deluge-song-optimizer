import { test } from "node:test";
import assert from "node:assert/strict";
import { adviceGroups } from "../lib/report.ts";
import { RULES } from "../lib/rules.ts";
import { first, must } from "./helpers.ts";
import type { AdviceGroup, Finding, Rule, RuleId } from "../lib/types.ts";

// Findings as runRules gives them: the fields the report reads as the test sets them, the rest empty.
let n = 0;
const finding = (rule: RuleId, more: { file?: string; subject?: string; sound?: number | null; solvedBy?: RuleId; stereoFiles?: string[] } = {}): Finding => {
	const r = RULES.find((x) => x.id === rule);
	assert.ok(r, rule);
	const head = {
		id: `${rule}:${more.file ?? n++}`,
		rule,
		title: r.title,
		gist: r.gist,
		why: r.why ?? null,
		cite: r.cite,
		learnMore: r.learnMore ?? null,
		defaultOn: false,
		changesSound: false as const,
		saves: [],
		message: "",
	};
	if (r.kind === "fix") return { ...head, kind: r.kind, file: more.file ?? "", label: r.title, apply: () => {} };
	return { ...head, kind: r.kind, ...more };
};
const plays = (...p: boolean[]) => p.map((x) => ({ plays: x }));
const rules = (groups: AdviceGroup[]) => groups.map((g) => g.rule);
const subjects = (g: AdviceGroup) => g.items.map((i) => i.finding.subject);

test("one group per advice check, in the rules table's order, whatever order the findings come in", () => {
	const findings = [
		finding("A-reverb", { subject: "PAD" }),
		finding("F-rate", { file: "SAMPLES/a.wav" }),
		finding("A-unison", { subject: "BASS", sound: 0 }),
		finding("A-reverb", { subject: "LEAD" }),
		finding("A-timestretch", { subject: "VOX", sound: 1 }),
		finding("E-missing", { file: "SAMPLES/b.wav" }),
	];
	const groups = adviceGroups(findings, plays(true, true), new Set());
	const order = RULES.filter((r) => r.kind === "advice").map((r) => r.id);
	assert.deepEqual(
		rules(groups),
		(["A-reverb", "A-unison", "A-timestretch"] as const).toSorted((x, y) => order.indexOf(x) - order.indexOf(y)),
	);
	const reverb = groups.find((g) => g.rule === "A-reverb");
	assert.ok(reverb);
	assert.deepEqual(subjects(reverb), ["PAD", "LEAD"]);
	assert.equal(reverb.title, "Reverb on");
	assert.match(reverb.why ?? "", /REVERB › AMOUNT/);
	assert.equal(reverb.learnMore!.url, RULES.find((r) => r.id === "A-reverb")!.learnMore!.url);
	assert.equal(reverb.silent, 0);
	assert.equal(reverb.solved, false);
});

test("a sound no clip plays is left out of its group and counted; a group left with nothing goes", () => {
	const findings = [
		finding("A-unison", { subject: "BASS", sound: 0 }),
		finding("A-unison", { subject: "GHOST", sound: 1 }),
		finding("A-grain", { subject: "GHOST", sound: 1 }),
		finding("A-many-sounds", {}), // about the song, not a sound
		finding("A-delay", { subject: "AUDIO", sound: null }),
	];
	const groups = adviceGroups(findings, plays(true, false), new Set());
	assert.deepEqual(
		rules(groups),
		RULES.filter((r) => ["A-unison", "A-delay", "A-many-sounds"].includes(r.id)).map((r) => r.id),
	);
	const unison = groups.find((g) => g.rule === "A-unison");
	assert.ok(unison);
	assert.deepEqual(subjects(unison), ["BASS"]);
	assert.equal(unison.silent, 1);
	assert.equal(groups.find((g) => g.rule === "A-many-sounds")?.items.length, 1);
});

test("an audio clip the ticked 44.1 kHz fix takes care of is solved, and a group solved whole goes last", () => {
	const rate = finding("F-rate", { file: "SAMPLES/clip.wav" });
	const findings = [rate, finding("A-clip-stretch", { subject: "audio clip RATE", file: "SAMPLES/clip.wav", solvedBy: "F-rate" }), finding("A-reverb", { subject: "PAD" })];
	const ticked = adviceGroups(findings, [], new Set([rate.id]));
	assert.deepEqual(rules(ticked), ["A-reverb", "A-clip-stretch"]);
	const clip = ticked.find((g) => g.rule === "A-clip-stretch");
	assert.ok(clip);
	assert.equal(clip.solved, true);
	assert.deepEqual(
		clip.items.map((i) => i.solvedByFix),
		["Convert to 44.1 kHz"],
		"the ticked fix that takes care of it, by its title",
	);

	const unticked = adviceGroups(findings, [], new Set());
	assert.deepEqual(rules(unticked), ["A-clip-stretch", "A-reverb"]);
	assert.equal(unticked[0]?.solved, false);
	assert.deepEqual(
		unticked[0]?.items.map((i) => i.solvedByFix),
		[null],
	);
});

test("a group is solved only when every case in it is", () => {
	const rate = finding("F-rate", { file: "SAMPLES/clip.wav" });
	const findings = [
		rate,
		finding("A-clip-stretch", { subject: "audio clip RATE", file: "SAMPLES/clip.wav", solvedBy: "F-rate" }),
		finding("A-clip-stretch", { subject: "audio clip SLOW", file: "SAMPLES/slow.wav" }),
	];
	const [clip] = first(adviceGroups(findings, [], new Set([rate.id])), 1);
	assert.equal(clip.solved, false);
	assert.deepEqual(
		clip.items.map((i) => [i.finding.subject, i.solvedByFix]),
		[
			["audio clip RATE", "Convert to 44.1 kHz"],
			["audio clip SLOW", null],
		],
	);
});

test("a sound with a stereo sample does twice the work until each of its files has a ticked mono fix", () => {
	const safe = finding("F-mono-safe", { file: "SAMPLES/a.wav" });
	const mix = finding("F-mono-stereo", { file: "SAMPLES/b.wav" });
	const findings = [
		safe,
		mix,
		finding("A-unison", { subject: "PAD", sound: 0, stereoFiles: ["SAMPLES/a.wav", "SAMPLES/b.wav"] }),
		finding("A-unison", { subject: "BASS", sound: 1, stereoFiles: [] }),
	];
	const stereo = (selected: string[]) => must(adviceGroups(findings, plays(true, true), new Set(selected))[0]).items.map((i) => i.stillStereo);
	assert.deepEqual(stereo([]), [true, false]);
	assert.deepEqual(stereo([safe.id]), [true, false]);
	assert.deepEqual(stereo([safe.id, mix.id]), [false, false]);
});

test("no advice findings: no groups", () => {
	assert.deepEqual(adviceGroups([finding("F-rate", { file: "SAMPLES/a.wav" })], [], new Set()), []);
});

test("a fix ticked for another file solves nothing", () => {
	const rate = finding("F-rate", { file: "SAMPLES/other.wav" });
	const findings = [rate, finding("A-clip-stretch", { subject: "audio clip RATE", file: "SAMPLES/clip.wav", solvedBy: "F-rate" })];
	const [clip] = adviceGroups(findings, [], new Set([rate.id]));
	assert.equal(clip?.solved, false);
	assert.deepEqual(
		clip?.items.map((i) => i.solvedByFix),
		[null],
	);
});

test("a group solved whole still counts the sounds it left out", () => {
	const rate = finding("F-rate", { file: "SAMPLES/clip.wav" });
	const findings = [
		rate,
		finding("A-clip-stretch", { subject: "audio clip RATE", file: "SAMPLES/clip.wav", solvedBy: "F-rate" }),
		finding("A-clip-stretch", { subject: "GHOST", file: "SAMPLES/ghost.wav", sound: 0 }),
	];
	const [clip] = adviceGroups(findings, plays(false), new Set([rate.id]));
	assert.equal(clip?.solved, true);
	assert.equal(clip?.silent, 1);
	assert.deepEqual(
		clip?.items.map((i) => i.finding.subject),
		["audio clip RATE"],
	);
});

test("only a fix the rules table marks mono takes a stereo file's extra work away", () => {
	assert.deepEqual(
		RULES.filter((r) => r.kind === "fix" && r.mono).map((r) => r.id),
		["F-mono-safe", "F-mono-side", "F-mono-stereo"],
	);
	const side = finding("F-mono-side", { file: "SAMPLES/a.wav" });
	const rate = finding("F-rate", { file: "SAMPLES/a.wav" });
	const findings = [side, rate, finding("A-unison", { subject: "PAD", sound: 0, stereoFiles: ["SAMPLES/a.wav"] })];
	const stereo = (selected: string[]) => adviceGroups(findings, plays(true), new Set(selected))[0]?.items.map((i) => i.stillStereo);
	assert.deepEqual(stereo([rate.id]), [true], "converting the rate leaves it stereo");
	assert.deepEqual(stereo([side.id]), [false]);
	// a table of its own: what counts is the flag, not the id
	const table = RULES.map((r): Rule => (r.kind !== "fix" ? r : r.id === "F-rate" ? { ...r, mono: true } : r.id === "F-mono-side" ? { ...r, mono: undefined } : r));
	const own = (selected: string[]) => adviceGroups(findings, plays(true), new Set(selected), table)[0]?.items.map((i) => i.stillStereo);
	assert.deepEqual(own([rate.id]), [false]);
	assert.deepEqual(own([side.id]), [true]);
});
