// The package planner: from an analysis and the ticked fixes, write the optimized package.
//
// Non-destructive by default: converted files get new names next to the originals, named after their content
// (<NAME>_OPT_<crc32>.WAV), the song is written as a new song (<NAME> OPT.XML), and every reference in it is repointed.
// Other songs and presets on the card keep the originals: a resampled file under the old name would break their sample
// positions. The content name matters because a zip shows us only this song's files, not the card: an _OPT file
// already on the card (from optimizing another song) can only share a name with ours if it holds the same audio.
//
// Experimental, when asked: replaceSamples keeps a converted WAV's name, so it replaces the original (an AIFF still
// gets a new .WAV name: a WAV under an .aif name isn't something to count on), and replaceSong writes the song under
// its own name. A resampled file replaced this way has its points moved in this song only.

import { parseAudio, decodeAudio, encodeWav, bothChannels } from "./audio.ts";
import { downmix } from "./mono.ts";
import { resample, resampledLength } from "./resample.ts";
import { rescaleZone, rescaleSmplLoops } from "./rescale.ts";
import { spliceText } from "./songxml.ts";
import { unicodeToCp437 } from "./cp437.ts";
import { nextTick } from "./analyze.ts";
import { crc32 } from "./zip.ts";
import { entryAt } from "./package.ts";
import type { SpanEdit } from "./songxml.ts";
import type { Zone } from "./rescale.ts";
import type {
	Analysis,
	AnalysisFile,
	AudioInfo,
	Change,
	FileOp,
	Finding,
	Optimized,
	OutputEntry,
	Package,
	Position,
	PositionName,
	Positions,
	ReplaceOptions,
	Smpl,
} from "./types.ts";

/** What convertFile writes. */
export interface OutputFormat {
	channels: number;
	rate: number;
	bits: number;
	frames: number;
}

export interface ConvertResult {
	data: Uint8Array;
	oldFrames: number;
	newFrames: number;
	resampled: boolean;
	summary: string;
}

/** buildOptimized's progress per file; file null at the end. */
export type BuildProgress = { done: number; total: number; file: string } | { done: number; total: number; file: null };

export interface BuildOptions extends Partial<ReplaceOptions> {
	onProgress?: (p: BuildProgress) => void;
	yieldEvery?: () => Promise<unknown>;
	/** false: leave out the unchanged samples (and don't read them). */
	includeUnchanged?: boolean;
	/** Lower-case paths to treat as taken (names this page zipped or wrote before). */
	reserved?: ReadonlySet<string>;
}

const splitExt = (p: string): [string, string] => {
	const slash = p.lastIndexOf("/");
	const dot = p.lastIndexOf(".");
	return dot > slash ? [p.slice(0, dot), p.slice(dot)] : [p, ""];
};

/** <stem>_OPT_<crc32 of data><ext>, with _<n> for n > 1. Other extensions become .wav, in the original's case. */
export function optName(path: string, data: Uint8Array, n = 1): string {
	const [stem, ext0] = splitExt(path);
	const ext = /^\.wav$/i.test(ext0) ? ext0 : ext0 && ext0 === ext0.toLowerCase() ? ".wav" : ".WAV";
	const tag = crc32(data).toString(16).toUpperCase().padStart(8, "0");
	return `${stem}_OPT_${tag}${n === 1 ? "" : `_${n}`}${ext}`;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The first optName that the package doesn't hold, or holds with these exact bytes: {name, existing}. A device
 * package sees the whole folder on the card, so the name is free there too. The size is compared before the bytes,
 * which over USB costs a read.
 */
export async function freeOptName(pkg: Package, path: string, data: Uint8Array, takenLower: ReadonlySet<string>): Promise<{ name: string; existing: boolean }> {
	for (let n = 1; ; n++) {
		const name = optName(path, data, n);
		if (!takenLower.has(name.toLowerCase())) return { name, existing: false };
		const e = pkg.get(name);
		if (e && (e.size == null || e.size === data.length) && sameBytes(await e.read(), data)) return { name, existing: true };
	}
}

/** SONGS/<NAME> OPT.XML, then OPT2... */
export function optSongName(songPath: string, takenLower: ReadonlySet<string>): string {
	const [stem] = splitExt(songPath);
	for (let n = 1; ; n++) {
		const name = `${stem} OPT${n === 1 ? "" : n}.XML`;
		if (!takenLower.has(name.toLowerCase())) return name;
	}
}

/**
 * The path the optimized song is written to: its own with replaceSong, else the first optSongName the package doesn't
 * hold. Every package counts, a zip or folder too: a song already there under that name would be replaced when the zip
 * is copied. reserved: lower-case paths to treat as taken too (a name this page zipped or wrote before).
 */
export function newSongName(
	pkg: Package,
	songPath: string,
	{ reserved = new Set(), replaceSong = false }: { reserved?: ReadonlySet<string>; replaceSong?: boolean } = {},
): string {
	if (replaceSong) return songPath;
	return optSongName(songPath, new Set([...pkg.paths.map((p) => p.toLowerCase()), ...reserved]));
}

/** Whether a converted file keeps its name, replacing the original: with replaceSamples, a WAV does; an AIFF doesn't. */
export const replacesOriginal = (path: string, replaceSamples: boolean): boolean => replaceSamples && /\.wav$/i.test(path);

/** Per-file conversion ops from the ticked fix findings: Map path -> {rate?, mono?, bits?, format?, fixes: []}. */
export function fileOps(findings: readonly Finding[], selected: ReadonlySet<string>): Map<string, FileOp> {
	const ops = new Map<string, FileOp>();
	for (const f of findings) {
		if (f.kind !== "fix" || !selected.has(f.id)) continue;
		let op = ops.get(f.file);
		if (!op) {
			op = { fixes: [] };
			ops.set(f.file, op);
		}
		f.apply(op);
		op.fixes.push(f);
	}
	return ops;
}

/** The op the planner converts an analysis file by (fileOps), or null: it has no ticked fix, or it's a wavetable. */
export const opFor = (ops: ReadonlyMap<string, FileOp>, file: Pick<AnalysisFile, "path" | "wavetable">): FileOp | null => (file.wavetable ? null : (ops.get(file.path) ?? null));

/**
 * What convertFile writes for a file of this info: {channels, rate, bits, frames}. Mono only from stereo; 16-bit stays
 * 16-bit, anything deeper becomes 24-bit unless op.bits says otherwise.
 */
export function outputFormat(info: AudioInfo, op: Omit<FileOp, "fixes">): OutputFormat {
	const rate = op.rate && op.rate !== info.rate ? op.rate : info.rate;
	const inBits = info.float ? 32 : info.bits;
	return {
		channels: op.mono && info.channels === 2 ? 1 : info.channels,
		rate,
		bits: op.bits ?? (inBits <= 16 ? 16 : 24),
		frames: resampledLength(info.frames, info.rate, rate),
	};
}

/**
 * The size of the file convertFile writes (encodeWav's layout: fmt, the kept smpl and inst, data). Exact when info was
 * read from the whole file; a header read over USB may not see a chunk after the data, so it can come out that much short.
 */
export function convertedSize(info: AudioInfo, op: Omit<FileOp, "fixes">): number {
	const { channels, bits, frames } = outputFormat(info, op);
	const chunk = (n: number) => 8 + n + (n & 1);
	return 12 + chunk(16) + (info.smpl ? chunk(info.smpl.raw.length) : 0) + (info.inst ? chunk(info.inst.length) : 0) + chunk((frames * channels * bits) / 8);
}

/** Convert one file's bytes by op. Returns {data, info (of the output), oldFrames, newFrames, summary}. */
export function convertFile(bytes: Uint8Array, op: Omit<FileOp, "fixes">): ConvertResult {
	const info = parseAudio(bytes);
	const out = outputFormat(info, op);
	let ch: Float32Array[] = decodeAudio(bytes, info);
	const steps: string[] = [];
	if (out.channels < ch.length) {
		ch = [downmix(...bothChannels(ch), op.mono)];
		steps.push(op.mono === "MIX" ? "stereo mixed down to mono" : "stereo → mono");
	}
	const oldFrames = info.frames;
	const rate = out.rate;
	if (rate !== info.rate) {
		ch = ch.map((c) => resample(c, info.rate, rate));
		steps.push(`${info.rate / 1000} kHz → ${rate / 1000} kHz`);
	}
	const newFrames = out.frames;
	const inBits = info.float ? 32 : info.bits;
	const bits = out.bits;
	if (bits !== inBits || info.float) steps.push(`${info.float ? "32-bit float" : `${inBits}-bit`} → ${bits}-bit`);
	if (info.extensible || info.container === "aiff" || info.float) steps.push("re-saved as a standard WAV");
	const dither = bits < inBits || info.float || rate !== info.rate;
	let smpl: Pick<Smpl, "raw" | "loops"> | null = null;
	if (info.smpl) {
		const loops = rate !== info.rate ? rescaleSmplLoops(info.smpl.loops, oldFrames, newFrames) : info.smpl.loops;
		smpl = { raw: info.smpl.raw, loops };
	}
	const data = encodeWav({ channels: ch, rate, bits, smpl, inst: info.inst, dither });
	return { data, oldFrames, newFrames, resampled: rate !== info.rate, summary: steps.join(", ") || "rewritten" };
}

// A reference's sample positions, in the order scanSong reads them.
const POSITION_NAMES: readonly PositionName[] = ["startSamplePos", "endSamplePos", "startLoopPos", "endLoopPos"];
function* positionsOf(positions: Positions): Generator<[PositionName, Position]> {
	for (const k of POSITION_NAMES) {
		const p = positions[k];
		if (p) yield [k, p];
	}
}

const toXmlPath = (unicodePath: string): string => {
	const p = unicodeToCp437(unicodePath);
	if (p === null) throw new Error(`${unicodePath} has characters the Deluge's FAT code page (437) can't hold.`);
	return p;
};

const latin1Encode = (s: string): Uint8Array => {
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
};

/**
 * Build the optimized package. Returns {songName, entries: [{name, data, kind, existing}], notes, changes}.
 * kind: "song", "converted" (a new _OPT file), "sample" (an unchanged one) or "notes"; existing: the package already
 * holds this exact file (a converted file from an earlier run).
 * selected: Set of finding ids that are ticked. includeUnchanged: false leaves out the unchanged samples (and doesn't
 * read them): writing back to a card only needs the new files.
 */
export async function buildOptimized(
	pkg: Package,
	a: Analysis,
	findings: readonly Finding[],
	selected: ReadonlySet<string>,
	{ onProgress = () => {}, yieldEvery = nextTick, includeUnchanged = true, reserved = new Set(), replaceSong = false, replaceSamples = false }: BuildOptions = {},
): Promise<Optimized> {
	// reserved: lower-case paths to treat as taken too (e.g. a zip's song name, so a later write can't reuse it)
	const songName = newSongName(pkg, a.songPath, { reserved, replaceSong });
	const taken = new Set([...pkg.paths.map((p) => p.toLowerCase()), ...reserved]);
	const ops = fileOps(findings, selected);
	const edits: SpanEdit[] = [];
	const entries = new Map<string, Omit<OutputEntry, "name">>(); // name -> {data, kind, existing}
	const changes: Change[] = [];
	let done = 0;
	const total = a.files.size;

	for (const f of a.files.values()) {
		onProgress({ done, total, file: f.path });
		const op = opFor(ops, f);
		const bytes = op || includeUnchanged ? await entryAt(pkg, f.path).read() : null;
		let outPath = f.path;
		if (op && bytes) {
			const conv = convertFile(bytes, op);
			if (replacesOriginal(f.path, replaceSamples)) {
				entries.set(f.path, { data: conv.data, kind: "converted", existing: false, replaces: f.path });
				changes.push({ from: f.path, to: f.path, summary: conv.summary, fixes: op.fixes.map((x) => x.title), existing: false, replaced: true });
			} else {
				const free = await freeOptName(pkg, f.path, conv.data, taken);
				outPath = free.name;
				taken.add(outPath.toLowerCase());
				entries.set(outPath, { data: conv.data, kind: "converted", existing: free.existing });
				changes.push({ from: f.path, to: outPath, summary: conv.summary, fixes: op.fixes.map((x) => x.title), existing: free.existing });
			}
			if (conv.resampled) {
				for (const r of f.refs) {
					const old: Zone = {};
					for (const [k, p] of positionsOf(r.positions)) old[k] = p.value;
					const scaled = rescaleZone(old, conv.oldFrames, conv.newFrames, { audioClip: r.owner === "audioClip" });
					for (const [k, p] of positionsOf(r.positions)) {
						const v = scaled[k];
						if (v !== undefined && v !== old[k]) edits.push({ start: p.start, end: p.end, value: String(v) });
					}
				}
			}
		} else if (bytes) {
			entries.set(f.path, { data: bytes, kind: "sample", existing: true });
		}
		for (const r of f.refs) {
			// repoint a converted file, and spell out a collect-media path (the new song name breaks that fallback)
			if (outPath !== f.path || r.viaFallback) edits.push({ ...r.span, value: toXmlPath(outPath) });
		}
		if (outPath === f.path && f.refs.some((r) => r.viaFallback))
			changes.push({ from: f.path, to: f.path, summary: "path written out in full (it was found in the song's collected-media folder)", fixes: [] });
		done++;
		await yieldEvery();
	}

	const songText = spliceText(a.songText, edits);
	const missing = [...new Set(a.refs.filter((r) => r.active && r.path && !r.resolved).map((r) => r.path))];
	const notes = optimizedNotes(a, songName, changes, missing, { replaceSong });
	onProgress({ done, total, file: null });
	return {
		songName,
		changes,
		notes,
		entries: [
			{ name: songName, data: latin1Encode(songText), kind: "song", existing: false, ...(replaceSong ? { replaces: a.songPath } : {}) },
			...[...entries].sort(([x], [y]) => (x < y ? -1 : 1)).map(([name, e]) => ({ name, ...e })),
			{ name: "OPTIMIZED.txt", data: new TextEncoder().encode(notes), kind: "notes", existing: false },
		],
	};
}

function optimizedNotes(a: Analysis, songName: string, changes: Change[], missing: string[], { replaceSong = false } = {}): string {
	const replacing = replaceSong || changes.some((c) => c.replaced);
	const lines = [
		"Deluge song optimizer",
		"",
		replaceSong ? `Song: ${songName} (replaces the original: experimental)` : `Original song: ${a.songPath} (not changed, not included)`,
		...(replaceSong ? [] : [`Optimized song: ${songName}`]),
		"",
		"How to use: copy the files in this zip into the same folders on your SD card (SONGS into SONGS, SAMPLES into",
		"SAMPLES), keeping the folders inside them. On a Mac, hold Option while you drag a folder onto one that's already",
		"on the card, then choose Merge. Never choose Replace: it deletes the card's folder and everything in it.",
		"",
		...(replacing
			? [
					"EXPERIMENTAL: you asked to replace the originals. Copying these files over the card's replaces them: back up",
					"the card first. A replaced sample whose rate changed has its points moved in this song only: other songs,",
					"kits and synths that use it will play it with the wrong start, end and loop points.",
				]
			: [
					"Your original song and samples stay as they are: converted samples get new names (_OPT_ and a code), and the",
					"song is a new song. Other songs, kits and synths keep using the original samples.",
				]),
		"Converted samples are named after their content, so a file of that name already on the card holds the same audio.",
		`If the card already has a song called ${songName.replace(/^.*\//, "")}, copying replaces it.`,
		"",
	];
	if (changes.length) {
		lines.push("Changed samples:");
		for (const c of changes) lines.push(c.replaced ? `- ${c.from} (replaced): ${c.summary}` : `- ${c.from} -> ${c.to}: ${c.summary}`);
	} else lines.push("No samples were changed.");
	if (missing.length) {
		lines.push("", "Still missing (not in the package you gave; these stay silent):");
		for (const m of missing) lines.push(`- ${m}`);
	}
	lines.push("");
	return lines.join("\r\n");
}
