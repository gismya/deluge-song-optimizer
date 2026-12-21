// The advice as the musician sees it: one card per setting, heaviest first, from the findings, what each sound does in
// the song and the ticked fixes. The page only renders what this returns.

import { RULES, leftOut } from "./rules.ts";
import type { AdviceGroup, Finding, FixFinding, SoundRecord } from "./types.ts";

const rank = new Map(RULES.map((r, i) => [r.id, i]));

/**
 * adviceGroups(findings, records, selected) -> [{rule, title, gist, why, learnMore, items, silent, solved}]
 * findings: runRules(analysis). records: soundRecords(analysis). selected: the ticked fix ids, implied ones included.
 * - One group per advice rule, in the rules table's order (heaviest first); a group whose every item is solved goes
 *   last.
 * - items: [{finding, solved, stillStereo}]. `solved`: its `solvedBy` fix is ticked for its file. `stillStereo`: a
 *   stereo file it plays (finding.stereoFiles) has no ticked mono fix, so the sound still does twice the work.
 * - silent: how many of its findings are about a sound no clip plays (rules.ts leftOut). They're left out of items, and
 *   a group left with no items goes.
 */
export function adviceGroups(findings: readonly Finding[], records: readonly Pick<SoundRecord, "plays">[], selected: ReadonlySet<string>): AdviceGroup[] {
	const fixes = findings.filter((f): f is FixFinding => f.kind === "fix");
	const ticked = (file: string | undefined, rule: (id: string) => boolean) => fixes.some((x) => x.file === file && rule(x.rule) && selected.has(x.id));
	const groups = new Map<string, AdviceGroup>();
	for (const f of findings) {
		if (f.kind !== "advice") continue;
		let g = groups.get(f.rule);
		if (!g) {
			g = { rule: f.rule, title: f.title, gist: f.gist, why: f.why, learnMore: f.learnMore, items: [], silent: 0, solved: false };
			groups.set(f.rule, g);
		}
		if (leftOut(records, f)) g.silent++;
		else
			g.items.push({
				finding: f,
				solved: !!f.solvedBy && ticked(f.file, (r) => r === f.solvedBy),
				stillStereo: !!f.stereoFiles?.some((p) => !ticked(p, (r) => r.startsWith("F-mono"))),
			});
	}
	const out = [...groups.values()].filter((g) => g.items.length);
	for (const g of out) g.solved = g.items.every((i) => i.solved);
	const at = (g: AdviceGroup) => (g.solved ? RULES.length : 0) + (rank.get(g.rule) ?? RULES.length);
	return out.sort((x, y) => at(x) - at(y));
}
