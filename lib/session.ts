// A check session: one checked song's findings and the musician's choice of fixes, with everything that follows from
// the choice. The page renders from it and keeps no copy of these rules; what the planner decides (the song's name,
// which files it converts and to what, which originals it replaces) the session asks the planner.

import { RULES, runRules } from "./rules.ts";
import { soundRecords } from "./load.ts";
import { adviceGroups } from "./report.ts";
import { buildOptimized, fileOps, opFor, convertedSize, outputFormat, newSongName, replacesOriginal } from "./planner.ts";
import type { BuildOptions } from "./planner.ts";
import type { Analysis, ErrorFinding, Finding, FixFinding, Optimized, OtherUsers, Package, ReplaceEffects, ReplaceOptions, Rule, SessionSummary } from "./types.ts";

/**
 * One checked song: its findings and the musician's choice of fixes, with everything that follows from the choice.
 *
 * The choice:
 *   isTicked(id), isImplied(id), tick(id, on): the ticked fixes start as the rules say (`defaultOn`). A fix that
 *     reformats a file comes with any other ticked fix on that file, since the converter always writes a standard WAV:
 *     it's ticked and can't be unticked (isImplied) while that fix is.
 *   replace {replaceSong, replaceSamples}, setReplace(...): the experimental replace options, off to begin with.
 *   setOtherUsers(map): which other songs use the files (analyze.ts otherSongUsers), once read. The rules run again with
 *     it ("Other songs use these samples too"); the choice stays, and a fix that only now appears starts as the rules
 *     say.
 * What follows from it, worked out once per change of the choice (or of the other songs) and kept until the next:
 *   summary(): a SessionSummary.
 *   sizeOf(path): how big a sample comes out (planner.ts convertedSize), its size now when nothing converts it.
 *   replaceEffects(): what the replace options would do (ReplaceEffects).
 *   key(): a string that changes exactly when the choice does (fixes and replace options), to tell whether a result was
 *     made with the current choice.
 * Worked out on each call, as it depends on more than the choice:
 *   songName(): the path the next optimized song gets (planner.ts newSongName): the page's reserved names and the
 *     card's listing change under the session.
 *   build(opts): buildOptimized with this choice; opts adds includeUnchanged, onProgress and the like.
 * What it returns is the session's own: typed readonly, don't change it.
 */
export interface CheckSession {
	readonly pkg: Package;
	readonly analysis: Analysis;
	readonly findings: readonly Finding[];
	readonly fixes: readonly FixFinding[];
	readonly replace: ReplaceOptions;
	isTicked(id: string): boolean;
	isImplied(id: string): boolean;
	tick(id: string, on: boolean): void;
	setReplace(choice?: Partial<ReplaceOptions>): void;
	setOtherUsers(map: OtherUsers): void;
	key(): string;
	summary(): SessionSummary;
	sizeOf(path: string): number;
	songName(): string;
	replaceEffects(): ReplaceEffects;
	build(opts?: BuildOptions): Promise<Optimized>;
}

/**
 * checkSession(pkg, analysis, {reserved, rules}) -> session
 *   pkg, analysis: what analyze(pkg, songPath) read. reserved: lower-case song paths this page zipped or wrote before
 *   (a live Set the page owns for the package), so the next song name is really free. rules: the rules table (RULES).
 */
export function checkSession(
	pkg: Package,
	analysis: Analysis,
	{ reserved = new Set(), rules = RULES }: { reserved?: ReadonlySet<string>; rules?: readonly Rule[] } = {},
): CheckSession {
	const fixesOf = (all: readonly Finding[]) => all.filter((f): f is FixFinding => f.kind === "fix");
	let otherUsers: OtherUsers | null = null;
	let findings: readonly Finding[] = runRules(analysis, { rules });
	let fixes = fixesOf(findings);
	let selected = new Set(fixes.filter((f) => f.defaultOn).map((f) => f.id));
	let replace: ReplaceOptions = { replaceSong: false, replaceSamples: false };
	// what follows from the current choice, worked out on first use
	let cache: { sizes: ReadonlyMap<string, number>; summary: SessionSummary; replaceEffects: ReplaceEffects } | null = null;

	const implied = (f: FixFinding) => f.rule === "F-format" && fixes.some((x) => x.file === f.file && x.rule !== "F-format" && selected.has(x.id));
	const changed = () => {
		for (const f of fixes) if (implied(f)) selected.add(f.id);
		cache = null;
	};
	changed();

	const derived = (): NonNullable<typeof cache> => {
		if (cache) return cache;
		const ops = fileOps(findings, selected);
		const files = [...analysis.files.values()];
		const sizes = new Map(
			files.map((f) => {
				const op = opFor(ops, f);
				return [f.path, op ? convertedSize(f.info, op) : f.size];
			}),
		);
		const ticked = fixes.filter((f) => selected.has(f.id));
		const restored = new Set(ticked.filter((f) => f.restores).map((f) => f.file));
		const errors = findings.filter((f): f is ErrorFinding => f.kind === "error");
		const restoreFor = (file: string | undefined) => fixes.find((f) => f.restores && f.file === file);
		const summary: SessionSummary = {
			ticked,
			restored: [...restored],
			converted: [...new Set(ticked.filter((f) => !f.restores && !restored.has(f.file)).map((f) => f.file))].map((path) => ({
				path,
				before: analysis.files.get(path)?.size ?? 0,
				after: sizes.get(path) ?? 0,
			})),
			changesSound: [...new Set(ticked.flatMap((f) => (f.changesSound ? [f.changesSound] : [])))],
			soundChanging: ticked.filter((f) => f.changesSound).length,
			before: files.reduce((n, f) => n + f.size, 0),
			after: files.reduce((n, f) => n + (sizes.get(f.path) ?? f.size), 0),
			errors,
			left: {
				missing: errors.filter((f) => f.rule === "E-missing").length,
				stuck: errors.filter((f) => f.rule === "E-unloadable" && !restoreFor(f.file)).length,
				unticked: errors.filter((f) => {
					const fix = restoreFor(f.file);
					return f.rule === "E-unloadable" && fix && !selected.has(fix.id);
				}).length,
			},
			advice: adviceGroups(findings, soundRecords(analysis), selected, rules),
			shared: otherUsers && findings.flatMap((f) => (f.rule === "A-shared" && f.file ? [f.file] : [])),
		};
		// in the order of the ticked fixes, as the page always listed them
		const samples: string[] = [];
		const resampled: string[] = [];
		const soundChanged: string[] = [];
		const others = new Set<string>();
		for (const path of ops.keys()) {
			const f = analysis.files.get(path);
			const op = f && opFor(ops, f);
			if (!op || !replacesOriginal(path, replace.replaceSamples)) continue;
			samples.push(path);
			if (outputFormat(f.info, op).rate !== f.info.rate) resampled.push(path);
			if (op.fixes.some((x) => x.changesSound)) soundChanged.push(path);
			for (const s of otherUsers?.get(path) ?? []) others.add(s);
		}
		cache = { sizes, summary, replaceEffects: { samples, resampled, soundChanged, otherSongs: otherUsers && [...others] } };
		return cache;
	};

	return {
		pkg,
		analysis,
		get findings() {
			return findings;
		},
		get fixes() {
			return fixes;
		},
		get replace() {
			return { ...replace };
		},

		isTicked: (id: string) => selected.has(id),
		isImplied(id: string) {
			const f = fixes.find((x) => x.id === id);
			return !!f && implied(f);
		},
		tick(id: string, on: boolean) {
			const f = fixes.find((x) => x.id === id);
			if (!f || (!on && implied(f))) return;
			if (on) selected.add(id);
			else selected.delete(id);
			changed();
		},
		setReplace({ replaceSong = replace.replaceSong, replaceSamples = replace.replaceSamples }: Partial<ReplaceOptions> = {}) {
			replace = { replaceSong: !!replaceSong, replaceSamples: !!replaceSamples };
			cache = null;
		},
		setOtherUsers(map: OtherUsers) {
			otherUsers = map;
			const known = new Set(fixes.map((f) => f.id));
			findings = runRules(analysis, { otherUsers, rules });
			fixes = fixesOf(findings);
			// The choice stays: a fix still there keeps its tick, a fix gone takes its tick with it, and a fix that only now
			// appears starts as the rules say, as every fix did when the song was checked.
			selected = new Set([...selected].filter((id) => fixes.some((f) => f.id === id)));
			for (const f of fixes) if (!known.has(f.id) && f.defaultOn) selected.add(f.id);
			changed();
		},

		key: () => [...selected].sort().join("\n") + `\nreplace:${+replace.replaceSong}${+replace.replaceSamples}`,
		summary: () => derived().summary,
		sizeOf: (path: string) => derived().sizes.get(path) ?? 0,
		songName: () => newSongName(pkg, analysis.songPath, { reserved, replaceSong: replace.replaceSong }),
		replaceEffects: () => derived().replaceEffects,
		build: (opts = {}) => buildOptimized(pkg, analysis, findings, new Set(selected), { reserved, ...replace, ...opts }),
	};
}
