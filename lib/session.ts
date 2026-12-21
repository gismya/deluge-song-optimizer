// A check session: one checked song's findings and the musician's choice of fixes, with everything that follows from
// the choice. The page renders from it and keeps no copy of these rules; what the planner decides (the song's name,
// which files it converts and to what, which originals it replaces) the session asks the planner.
//
// checkSession(pkg, analysis, {reserved}) -> session
//   pkg, analysis: what analyze(pkg, songPath) read. reserved: lower-case song paths this page zipped or wrote before
//   (a live Set the page owns for the package), so the next song name is really free.
//
// The choice:
//   isTicked(id), isImplied(finding), tick(id, on): the ticked fixes start as the rules say (`defaultOn`). A fix that
//     reformats a file comes with any other ticked fix on that file, since the converter always writes a standard WAV:
//     it's ticked and can't be unticked (isImplied) while that fix is.
//   replace {replaceSong, replaceSamples}, setReplace(...): the experimental replace options, off to begin with.
//   setOtherUsers(map): which other songs use the files (analyze.ts otherSongUsers), once read. The rules run again with
//     it ("Other songs use these samples too"); the choice stays.
// What follows from it:
//   key(): a string that changes exactly when the choice does (fixes and replace options), to tell whether a result was
//     made with the current choice.
//   summary(): worked out once per choice: {ticked, restored, lighter, changesSound, before, after, left, advice}.
//   sizeOf(path): how big a sample comes out (planner.ts convertedSize), its size now when nothing converts it.
//   songName(): the path the next optimized song gets (planner.ts newSongName).
//   replaceEffects(): what the replace options would do: {samples, resampled, soundChanged, otherSongs}.
//   build(opts): buildOptimized with this choice; opts adds includeUnchanged, onProgress and the like.

import { runRules } from "./rules.ts";
import { soundRecords } from "./load.ts";
import { adviceGroups } from "./report.ts";
import { buildOptimized, fileOps, opFor, convertedSize, outputFormat, newSongName, replacesOriginal } from "./planner.ts";
import type {
	Analysis,
	AnalysisFile,
	CheckSession,
	FileOp,
	Finding,
	FixFinding,
	OtherUsers,
	Package,
	ReplaceEffects,
	ReplaceOptions,
	SessionSummary,
} from "./types.ts";

export function checkSession(pkg: Package, analysis: Analysis, { reserved = new Set() }: { reserved?: ReadonlySet<string> } = {}): CheckSession {
	const fixesOf = (all: Finding[]) => all.filter((f): f is FixFinding => f.kind === "fix");
	let otherUsers: OtherUsers | null = null;
	let findings = runRules(analysis);
	let fixes = fixesOf(findings);
	let selected = new Set(fixes.filter((f) => f.defaultOn).map((f) => f.id));
	let replace: ReplaceOptions = { replaceSong: false, replaceSamples: false };
	// what follows from the current choice, worked out on first use
	let cache: { ops: Map<string, FileOp>; sizeOf: (f: AnalysisFile) => number; summary: SessionSummary } | null = null;

	const isImplied = (f: Finding) => f.rule === "F-format" && fixes.some((x) => x.file === f.file && x.rule !== "F-format" && selected.has(x.id));
	const changed = () => {
		for (const f of fixes) if (isImplied(f)) selected.add(f.id);
		cache = null;
	};
	changed();

	const derived = (): NonNullable<typeof cache> => {
		if (cache) return cache;
		const ops = fileOps(findings, selected);
		const sizeOf = (f: AnalysisFile) => {
			const op = opFor(ops, f);
			return op ? convertedSize(f.info, op) : f.size;
		};
		const ticked = fixes.filter((f) => selected.has(f.id));
		const restored = new Set(ticked.filter((f) => f.restores).map((f) => f.file));
		const errors = findings.filter((f) => f.kind === "error");
		const restoreFor = (file: string | undefined) => fixes.find((f) => f.restores && f.file === file);
		const files = [...analysis.files.values()];
		const worked = {
			ops,
			sizeOf,
			summary: {
				ticked,
				restored: [...restored],
				lighter: [...new Set(ticked.filter((f) => !f.restores && !restored.has(f.file)).map((f) => f.file))],
				changesSound: [...new Set(ticked.flatMap((f) => (f.changesSound ? [f.changesSound] : [])))],
				before: files.reduce((n, f) => n + f.size, 0),
				after: files.reduce((n, f) => n + sizeOf(f), 0),
				left: {
					missing: errors.filter((f) => f.rule === "E-missing").length,
					stuck: errors.filter((f) => f.rule === "E-unloadable" && !restoreFor(f.file)).length,
					unticked: errors.filter((f) => {
						const fix = restoreFor(f.file);
						return f.rule === "E-unloadable" && fix && !selected.has(fix.id);
					}).length,
				},
				advice: adviceGroups(findings, soundRecords(analysis), selected),
			},
		};
		cache = worked;
		return worked;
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
		/** Map(file path -> Set of song paths), or null until setOtherUsers. */
		get otherUsers() {
			return otherUsers;
		},
		get replace() {
			return { ...replace };
		},

		isTicked: (id: string) => selected.has(id),
		isImplied,
		tick(id: string, on: boolean) {
			const f = fixes.find((x) => x.id === id);
			if (!f || (!on && isImplied(f))) return;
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
			findings = runRules(analysis, { otherUsers });
			fixes = fixesOf(findings);
			selected = new Set([...selected].filter((id) => fixes.some((f) => f.id === id)));
			changed();
		},

		key: () => [...selected].sort().join("\n") + `\nreplace:${+replace.replaceSong}${+replace.replaceSamples}`,
		/**
		 * ticked: the ticked fix findings, implied ones included. restored: the files they make play. lighter: the other
		 * files they convert. changesSound: how they change the sound, once each. before, after: the samples' total size
		 * now and once converted. left: what's still wrong once they're applied, {missing, stuck (can't play and no fix
		 * makes it), unticked (can't play unless its fix is ticked)}. advice: lib/report.ts adviceGroups.
		 */
		summary: () => derived().summary,
		sizeOf(path: string) {
			const f = analysis.files.get(path);
			return f ? derived().sizeOf(f) : 0;
		},
		songName: () => newSongName(pkg, analysis.songPath, { reserved, replaceSong: replace.replaceSong }),
		/**
		 * samples: the files whose originals a write replaces (none unless replaceSamples). resampled, soundChanged: those
		 * of them that get a new rate, and those a ticked fix changes the sound of. otherSongs: the other songs that use
		 * them, or null until setOtherUsers.
		 */
		replaceEffects() {
			const out: ReplaceEffects = { samples: [], resampled: [], soundChanged: [], otherSongs: otherUsers && [] };
			const others = new Set<string>();
			const { ops } = derived();
			// in the order of the ticked fixes, as the page always listed them
			for (const path of ops.keys()) {
				const f = analysis.files.get(path);
				const op = f && opFor(ops, f);
				if (!op || !replacesOriginal(path, replace.replaceSamples)) continue;
				out.samples.push(path);
				if (outputFormat(f.info, op).rate !== f.info.rate) out.resampled.push(path);
				if (op.fixes.some((x) => x.changesSound)) out.soundChanged.push(path);
				for (const s of otherUsers?.get(path) || []) others.add(s);
			}
			if (otherUsers) out.otherSongs = [...others];
			return out;
		},
		build: (opts = {}) => buildOptimized(pkg, analysis, findings, new Set(selected), { reserved, ...replace, ...opts }),
	};
}
