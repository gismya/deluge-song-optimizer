// Analysis of one song in a package: its references resolved to package files, each file's format, and how its
// stereo channels relate. The rules (rules.ts) read this; the planner (planner.ts) acts on it.

import { scanSong } from "./songxml.ts";
import { cp437ToUnicode } from "./cp437.ts";
import { parseAudio, decodeAudio, loadProblems, bothChannels } from "./audio.ts";
import { classifyStereo } from "./mono.ts";
import { entryAt } from "./package.ts";
import type { Analysis, AnalysisFile, AudioInfo, OtherUsers, Package, PackageEntry, ResolvedRef } from "./types.ts";

/** analyze()'s progress: a file's header or its whole audio being read, then the end (file null). */
export type AnalyzeProgress =
	| { phase: "header" | "audio"; done: number; total: number; file: string; bytesTotal: number }
	| { phase?: undefined; done: number; total: number; file: null; bytesTotal?: undefined };

export const latin1Decode = (bytes: Uint8Array): string => {
	let s = "";
	for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
	return s;
};

export const nextTick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** The collect-media folder for a song: SONGS/X.XML -> SONGS/X/ (audio_file_manager.cpp:456-478). */
export function collectedFolder(songPath: string): string {
	return `${songPath.replace(/\.[^/.]*$/, "")}/`;
}

/**
 * Resolve a reference the way the firmware does: the exact path (case-insensitive), then the song's collect-media
 * folder, first with the path after SAMPLES/ flattened ("/" -> "_"), then the bare file name
 * (audio_file_manager.cpp:435-461, 654-700). There is no card-wide search.
 */
export function resolvePath(pkg: Package, songPath: string, refPath: string): { resolved: string | null; viaFallback: boolean } {
	const p = cp437ToUnicode(refPath).replace(/\\/g, "/");
	const direct = pkg.get(p);
	if (direct) return { resolved: direct.name, viaFallback: false };
	const folder = collectedFolder(songPath);
	if (/^SAMPLES\//i.test(p)) {
		const flat = pkg.get(folder + p.slice(8).replace(/\//g, "_"));
		if (flat) return { resolved: flat.name, viaFallback: true };
	}
	const bare = pkg.get(folder + p.slice(p.lastIndexOf("/") + 1));
	if (bare) return { resolved: bare.name, viaFallback: true };
	return { resolved: null, viaFallback: false };
}

/** The bytes read first of a sample on a device: enough for the fmt and data chunk headers of nearly every file. */
export const HEAD_BYTES = 4096;

/** A device entry's header: the first HEAD_BYTES, then 64 KiB if the data chunk wasn't in them, then the whole file. */
/** A device entry: it can read a file's first bytes alone. */
export type HeadReader = PackageEntry & { readHead(n: number): Promise<Uint8Array> };

const readsHeads = (entry: PackageEntry): entry is HeadReader => !!entry.readHead;

export async function readAudioHeader(entry: HeadReader): Promise<AudioInfo> {
	for (const n of [HEAD_BYTES, 65536]) {
		if (n >= entry.size) break;
		const info = parseAudio(await entry.readHead(n), entry.size);
		if (!info.container || (info.dataOffset >= 0 && info.formatTag !== null)) return info;
	}
	return parseAudio(await entry.read());
}

/** The paths a song's active references name, for a device package's prepare(). */
export function refPathsOf(songBytes: Uint8Array): string[] {
	return scanSong(latin1Decode(songBytes))
		.refs.filter((r) => r.active && r.path)
		.map((r) => cp437ToUnicode(r.path).replace(/\\/g, "/"));
}

/** Can decodeAudio() read this file? */
export function decodable(info: AudioInfo): boolean {
	return (
		(info.container === "wav" || info.container === "aiff") &&
		info.dataOffset >= 0 &&
		info.channels >= 1 &&
		(info.float ? info.bits === 32 || info.bits === 64 : [8, 16, 24, 32].includes(info.bits))
	);
}

/**
 * analyze(pkg, songPath) -> {songPath, songText, scan, refs, files: Map(resolvedPath -> file), sounds, audioClips,
 *   reverbSenders, analogDelays, onCard}
 * file: {path, size, info, problems, refs, users, wavetable, stereo (classifyStereo result or null)}
 * onCard: the package is the Deluge's card (over USB), so a missing file isn't on the card, not only missing from what
 * was opened.
 */
export async function analyze(
	pkg: Package,
	songPath: string,
	{ onProgress = () => {}, yieldEvery = nextTick }: { onProgress?: (p: AnalyzeProgress) => void; yieldEvery?: () => Promise<unknown> } = {},
): Promise<Analysis> {
	// A device package lists only the folders a song points into (package.ts)
	if (pkg.prepare) await pkg.prepare(songPath, refPathsOf);
	const songEntry = pkg.get(songPath);
	if (!songEntry) throw new Error(`${songPath} isn't in the package.`);
	const songText = latin1Decode(await songEntry.read());
	const scan = scanSong(songText);
	if (!scan.refs.length && !scan.sounds.length && !/<song[\s>]/.test(songText))
		throw new Error(`${songPath} doesn't look like a Deluge song.`);

	const refs = scan.refs.map((r): ResolvedRef => ({ ...r, ...(r.active && r.path ? resolvePath(pkg, songPath, r.path) : { resolved: null, viaFallback: false }) }));
	// Each file with the references that resolve to it, in the order the song names them; the header pass below
	// completes each into an AnalysisFile.
	const using = new Map<string, Pick<AnalysisFile, "path" | "refs" | "users" | "wavetable">>();
	for (const r of refs) {
		if (!r.resolved) continue;
		let f = using.get(r.resolved);
		if (!f) {
			f = { path: r.resolved, refs: [], users: new Set(), wavetable: false };
			using.set(r.resolved, f);
		}
		f.refs.push(r);
		f.users.add(r.context.name);
		if (r.wavetable) f.wavetable = true;
	}
	const files = new Map<string, AnalysisFile>();

	// Each file's header. A device entry (readHead) is read in two passes: headers first, then the whole file only
	// where the audio itself matters (stereo classification). Other packages read each file once, whole.
	let done = 0;
	const needAudio: AnalysisFile[] = [];
	for (const u of using.values()) {
		const entry = entryAt(pkg, u.path);
		onProgress({ phase: "header", done, total: using.size, file: u.path, bytesTotal: using.size * HEAD_BYTES });
		let bytes: Uint8Array | null = null;
		let size: number;
		let info: AudioInfo;
		if (readsHeads(entry)) {
			size = entry.size;
			info = await readAudioHeader(entry);
		} else {
			bytes = await entry.read();
			size = bytes.length;
			info = parseAudio(bytes);
		}
		const f: AnalysisFile = { ...u, size, info, problems: loadProblems(info), decodable: decodable(info), stereo: null };
		files.set(f.path, f);
		if (f.info.clm) f.wavetable = true;
		if (f.decodable && f.info.channels === 2) {
			if (bytes) f.stereo = classifyStereo(...bothChannels(decodeAudio(bytes, f.info)));
			else if (!f.wavetable) needAudio.push(f);
		}
		done++;
		await yieldEvery();
	}
	const bytesTotal = needAudio.reduce((n, f) => n + f.size, 0);
	for (const [i, f] of needAudio.entries()) {
		onProgress({ phase: "audio", done: i, total: needAudio.length, file: f.path, bytesTotal });
		const bytes = await entryAt(pkg, f.path).read();
		// Read whole now, so keep what the whole file says: the header read can't see a chunk after the data (a smpl or
		// inst chunk, which the converted file keeps, or a wavetable's clm).
		f.info = parseAudio(bytes);
		f.problems = loadProblems(f.info);
		f.decodable = decodable(f.info);
		if (f.info.clm) f.wavetable = true;
		if (f.decodable && f.info.channels === 2 && !f.wavetable) f.stereo = classifyStereo(...bothChannels(decodeAudio(bytes, f.info)));
		await yieldEvery();
	}
	onProgress({ done: files.size, total: files.size, file: null });
	return {
		songPath,
		songText,
		scan,
		refs,
		files,
		sounds: scan.sounds,
		audioClips: scan.audioClips,
		reverbSenders: scan.reverbSenders,
		analogDelays: scan.analogDelays,
		onCard: !!pkg.device,
	};
}

/**
 * Which other songs use the files this song uses: Map(file path -> Set of song paths). It reads every other song
 * whole (only the song files; their text names the samples), so over USB it costs the songs' total size: the page asks
 * first. Presets (SYNTHS/, KITS/) aren't read.
 */
export async function otherSongUsers(
	pkg: Package,
	a: Analysis,
	{ songs = pkg.songs, onProgress = () => {} }: { songs?: string[]; onProgress?: (p: { done: number; total: number; file: string | null }) => void } = {},
): Promise<OtherUsers> {
	const mine = new Map([...a.files.keys()].map((p) => [p.toLowerCase(), p]));
	const out: OtherUsers = new Map();
	const others = songs.filter((s) => s.toLowerCase() !== a.songPath.toLowerCase());
	for (const [i, song] of others.entries()) {
		onProgress({ done: i, total: others.length, file: song });
		const entry = pkg.get(song);
		if (!entry) continue;
		for (const r of refPathsOf(await entry.read())) {
			const p = mine.get(r.replace(/^\/+/, "").toLowerCase());
			if (!p) continue;
			const users = out.get(p);
			if (users) users.add(song);
			else out.set(p, new Set([song]));
		}
	}
	onProgress({ done: others.length, total: others.length, file: null });
	return out;
}
