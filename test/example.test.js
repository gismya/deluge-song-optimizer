import { test } from "node:test";
import assert from "node:assert/strict";
import { exampleFiles } from "../lib/example.js";
import { packageFromFiles } from "../lib/package.js";
import { analyze } from "../lib/analyze.js";
import { runRules, RULES } from "../lib/rules.js";
import { estimateVoices } from "../lib/load.js";

async function example() {
	const pkg = packageFromFiles(exampleFiles().map((f) => ({ name: f.name, size: f.data.length, read: async () => f.data })));
	assert.deepEqual(pkg.songs, ["SONGS/DEMO.XML"]);
	return analyze(pkg, pkg.songs[0]);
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
	for (const f of findings.filter((x) => x.kind === "fix")) assert.equal(f.defaultOn, RULES.find((r) => r.id === f.rule).ticked, f.id);
	assert.deepEqual(findings.find((f) => f.rule === "A-unused-rows").detail, "8 of 14 rows: VOX_HOOK_D3, VOX_HOOK_D4, VOX_HOOK_D5 and 5 more");
});

test("the example song has notes the voice estimate counts", async () => {
	const v = estimateVoices(await example());
	assert.ok(v.busiest.avg > 5, `busiest ${v.busiest.avg}`);
	assert.equal(v.sounds.find((s) => s.name === "PAD & CO").peak, 8);
});
