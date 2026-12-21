import { test } from "node:test";
import assert from "node:assert/strict";
import { exampleFiles } from "../lib/example.ts";
import { packageFromFiles } from "../lib/package.ts";
import { analyze } from "../lib/analyze.ts";
import { runRules, RULES } from "../lib/rules.ts";
import { estimateVoices, soundRecords } from "../lib/load.ts";
import { adviceGroups } from "../lib/report.ts";
import { must } from "./helpers.ts";

async function example() {
	const pkg = packageFromFiles(exampleFiles().map((f) => ({ name: f.name, size: f.data.length, read: async () => f.data })));
	assert.deepEqual(pkg.songs, ["SONGS/DEMO.XML"]);
	return analyze(pkg, must(pkg.songs[0]));
}

test("the example song trips every check a single song can", async () => {
	const findings = runRules(await example());
	const fired = new Set(findings.map((f) => f.rule));
	const cant = ["A-many-sounds", "A-shared"]; // over 50 sounds; another song on a card
	assert.deepEqual(
		RULES.map((r) => r.id).filter((id) => !fired.has(id)),
		cant,
	);
	// a fix's box starts as its rule says (the help page shows `ticked`)
	for (const f of findings.filter((x) => x.kind === "fix")) assert.equal(f.defaultOn, RULES.find((r) => r.id === f.rule)?.ticked, f.id);
	const unused = findings.find((f) => f.rule === "A-unused-rows");
	assert.ok(unused?.kind === "advice");
	assert.deepEqual(unused.detail, "8 of 14 rows: VOX_HOOK_D3, VOX_HOOK_D4, VOX_HOOK_D5 and 5 more");
});

test("the example song has notes the voice estimate counts", async () => {
	const v = estimateVoices(await example());
	assert.ok(v?.busiest);
	assert.ok(v.busiest.avg > 5, `busiest ${v.busiest.avg}`);
	assert.equal(v.sounds.find((s) => s.name === "PAD & CO")?.peak, 8);
});

test("replacing samples: WAVs keep their names, an AIFF still gets a new .wav name", async () => {
	const { buildOptimized } = await import("../lib/planner.ts");
	const pkg = packageFromFiles(exampleFiles().map((f) => ({ name: f.name, size: f.data.length, read: async () => f.data })));
	const a = await analyze(pkg, must(pkg.songs[0]));
	const findings = runRules(a);
	const selected = new Set(findings.filter((f) => f.defaultOn).map((f) => f.id));
	const out = await buildOptimized(pkg, a, findings, selected, { replaceSamples: true });
	const names = out.entries.filter((e) => e.kind === "converted").map((e) => e.name);
	assert.ok(names.includes("SAMPLES/DEMO/Hat float.wav"), names.join());
	assert.ok(
		names.some((n) => /^SAMPLES\/DEMO\/Pad R&B_OPT_[0-9A-F]{8}\.wav$/.test(n)),
		names.join(),
	);
	assert.equal(out.songName, "SONGS/DEMO OPT.XML", "the song is only replaced when asked");
});

test("the example song's advice cards: every advice check it trips, in the table's order, solved ones last", async () => {
	const a = await example();
	const findings = runRules(a);
	const ticked = new Set(findings.filter((f) => f.kind === "fix" && f.defaultOn).map((f) => f.id));
	const groups = adviceGroups(findings, soundRecords(a), ticked);
	const tripped = new Set(findings.filter((f) => f.kind === "advice").map((f) => f.rule));
	const open = groups.filter((g) => !g.solved).map((g) => g.rule);
	const solved = groups.filter((g) => g.solved).map((g) => g.rule);
	assert.deepEqual([...open, ...solved].sort(), [...tripped].sort(), "every tripped check has a card");
	assert.deepEqual(
		open,
		RULES.filter((r) => open.includes(r.id)).map((r) => r.id),
		"heaviest first",
	);
	assert.deepEqual(
		groups.slice(open.length).map((g) => g.rule),
		solved,
		"solved cards go last",
	);
});
