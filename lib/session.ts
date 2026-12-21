// A check session: one checked song's findings and the musician's choice of fixes, with everything that follows from
// the choice. The page renders from it and keeps no copy of these rules; what the planner decides (the song's name,
// which files it converts and to what, which originals it replaces) the session asks the planner.
//
// checkSession(pkg, analysis, {reserved, rules}) -> session
//   pkg, analysis: what analyze(pkg, songPath) read. reserved: lower-case song paths this page zipped or wrote before
//   (a live Set the page owns for the package), so the next song name is really free. rules: the rules table (RULES).
//
// The choice:
//   isTicked(id), isImplied(id), tick(id, on): the ticked fixes start as the rules say (`defaultOn`). A fix that
//     reformats a file comes with any other ticked fix on that file, since the converter always writes a standard WAV:
//     it's ticked and can't be unticked (isImplied) while that fix is.
//   replace {replaceSong, replaceSamples}, setReplace(...): the experimental replace options, off to begin with.
//   setOtherUsers(map): which other songs use the files (analyze.ts otherSongUsers), once read. The rules run again with
//     it ("Other songs use these samples too"); the choice stays, and a fix that only now appears starts as the rules
//     say.
// What follows from it, worked out once per change of the choice (or of the other songs) and kept until the next:
//   summary(): {ticked, restored, converted, changesSound, soundChanging, before, after, errors, left, advice, shared}.
//   sizeOf(path): how big a sample comes out (planner.ts convertedSize), its size now when nothing converts it.
//   replaceEffects(): what the replace options would do: {samples, resampled, soundChanged, otherSongs}.
//   key(): a string that changes exactly when the choice does (fixes and replace options), to tell whether a result was
//     made with the current choice.
// Worked out on each call, as it depends on more than the choice:
//   songName(): the path the next optimized song gets (planner.ts newSongName): the page's reserved names and the
//     card's listing change under the session.
//   build(opts): buildOptimized with this choice; opts adds includeUnchanged, onProgress and the like.
// What it returns is the session's own: typed readonly, don't change it.

import { RULES, runRules } from "./rules.ts";
import { soundRecords } from "./load.ts";
import { adviceGroups } from "./report.ts";
import { buildOptimized, fileOps, opFor, convertedSize, outputFormat, newSongName, replacesOriginal } from "./planner.ts";
import type { Analysis, CheckSession, ErrorFinding, Finding, FixFinding, OtherUsers, Package, ReplaceEffects, ReplaceOptions, Rule, SessionSummary } from "./types.ts";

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
		/**
		 * ticked: the ticked fix findings, implied ones included. restored: the files they make play. converted: the other
		 * files they convert, each with its size now and once converted (smaller or not: lib/verdict.ts says which is
		 * lighter). changesSound: how they change the sound, once each; soundChanging: how many of them do.
		 * before, after: the samples' total size now and once converted. errors: the error findings. left: what's still
		 * wrong once they're applied, {missing, stuck (can't play and no fix makes it), unticked (can't play unless its fix
		 * is ticked)}. advice: lib/report.ts adviceGroups. shared: the files "Other songs use these samples too" names,
		 * null until the other songs are read.
		 */
		summary: () => derived().summary,
		sizeOf: (path: string) => derived().sizes.get(path) ?? 0,
		songName: () => newSongName(pkg, analysis.songPath, { reserved, replaceSong: replace.replaceSong }),
		/**
		 * samples: the files whose originals a write replaces (none unless replaceSamples). resampled, soundChanged: those
		 * of them that get a new rate, and those a ticked fix changes the sound of. otherSongs: the other songs that use
		 * them, or null until setOtherUsers.
		 */
		replaceEffects: () => derived().replaceEffects,
		build: (opts = {}) => buildOptimized(pkg, analysis, findings, new Set(selected), { reserved, ...replace, ...opts }),
	};
}
