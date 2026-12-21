// The advice as the musician sees it: one card per setting, heaviest first, from the findings, what each sound does in
// the song and the ticked fixes. The page only renders what this returns.

import { RULES, leftOut } from "./rules.ts";
import type { AdviceFinding, AdviceGroup, AdviceItem, Finding, FixFinding, Rule, RuleId, SoundRecord } from "./types.ts";

/**
 * adviceGroups(findings, records, selected, rules) -> [{rule, title, gist, why, learnMore, items, silent, solved}]
 * findings: runRules(analysis, {rules}). records: soundRecords(analysis). selected: the ticked fix ids, implied ones
 * included. rules: the table the findings came from (RULES).
 * - One group per advice rule, in the rules table's order (heaviest first); a group whose every item is solved goes
 *   last.
 * - items: [{finding, solvedByFix, stillStereo}]. `solvedByFix`: the title of its `solvedBy` fix when that's ticked for
 *   its file, else null. `stillStereo`: a stereo file it plays (finding.stereoFiles) has no ticked `mono` fix, so the
 *   sound still does twice the work.
 * - silent: how many of its findings are about a sound no clip plays (rules.ts leftOut). They're left out of items, and
 *   a group left with no items goes.
 */
export function adviceGroups(
	findings: readonly Finding[],
	records: readonly Pick<SoundRecord, "plays">[],
	selected: ReadonlySet<string>,
	rules: readonly Rule[] = RULES,
): AdviceGroup[] {
	const rank = new Map(rules.map((r, i) => [r.id, i]));
	const mono = new Set(rules.filter((r) => r.mono).map((r) => r.id));
	const fixes = findings.filter((f): f is FixFinding => f.kind === "fix");
	const tickedFix = (file: string | undefined, rule: (id: RuleId) => boolean) => fixes.find((x) => x.file === file && rule(x.rule) && selected.has(x.id));
	// per rule: its first finding (the card's title and texts), its items and how many it left out
	const groups = new Map<string, { first: AdviceFinding; items: AdviceItem[]; silent: number }>();
	for (const f of findings) {
		if (f.kind !== "advice") continue;
		let g = groups.get(f.rule);
		if (!g) {
			g = { first: f, items: [], silent: 0 };
			groups.set(f.rule, g);
		}
		if (leftOut(records, f)) g.silent++;
		else
			g.items.push({
				finding: f,
				solvedByFix: (f.solvedBy && tickedFix(f.file, (r) => r === f.solvedBy)?.title) || null,
				stillStereo: !!f.stereoFiles?.some((p) => !tickedFix(p, (r) => mono.has(r))),
			});
	}
	const out = [...groups.values()]
		.filter((g) => g.items.length)
		.map(({ first: f, items, silent }): AdviceGroup => ({
			rule: f.rule,
			title: f.title,
			gist: f.gist,
			why: f.why,
			learnMore: f.learnMore,
			items,
			silent,
			solved: items.every((i) => i.solvedByFix !== null),
		}));
	const at = (g: AdviceGroup) => (g.solved ? rules.length : 0) + (rank.get(g.rule) ?? rules.length);
	return out.sort((x, y) => at(x) - at(y));
}
