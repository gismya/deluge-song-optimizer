// Analysis of one song in a package: its references resolved to package files, each file's format, and how its
// stereo channels relate. The rules (rules.js) read this; the planner (planner.js) acts on it.

import { scanSong } from "./songxml.js";
import { cp437ToUnicode } from "./cp437.js";
import { parseAudio, decodeAudio, loadProblems } from "./audio.js";
import { classifyStereo } from "./mono.js";

export const latin1Decode = (bytes) => {
	let s = "";
	for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
	return s;
};

export const nextTick = () => new Promise((r) => setTimeout(r, 0));

/** The collect-media folder for a song: SONGS/X.XML -> SONGS/X/ (audio_file_manager.cpp:456-478). */
export function collectedFolder(songPath) {
	return songPath.replace(/\.[^/.]*$/, "") + "/";
}

/**
 * Resolve a reference the way the firmware does: the exact path (case-insensitive), then the song's collect-media
 * folder, first with the path after SAMPLES/ flattened ("/" -> "_"), then the bare file name
 * (audio_file_manager.cpp:435-461, 654-700). There is no card-wide search.
 */
export function resolvePath(pkg, songPath, refPath) {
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

/** Can decodeAudio() read this file? */
export function decodable(info) {
	return (
		(info.container === "wav" || info.container === "aiff") &&
		info.dataOffset >= 0 &&
		info.channels >= 1 &&
		(info.float ? info.bits === 32 || info.bits === 64 : [8, 16, 24, 32].includes(info.bits))
	);
}

/**
 * analyze(pkg, songPath) -> {songPath, songText, scan, refs, files: Map(resolvedPath -> file), sounds, audioClips}
 * file: {path, size, info, problems, refs, users, wavetable, stereo (classifyStereo result or null)}
 */
export async function analyze(pkg, songPath, { onProgress = () => {}, yieldEvery = nextTick } = {}) {
	const songEntry = pkg.get(songPath);
	if (!songEntry) throw new Error(`${songPath} isn't in the package.`);
	const songText = latin1Decode(await songEntry.read());
	const scan = scanSong(songText);
	if (!scan.refs.length && !scan.sounds.length && !/<song[\s>]/.test(songText))
		throw new Error(`${songPath} doesn't look like a Deluge song.`);

	const refs = scan.refs.map((r) => ({ ...r, ...(r.active && r.path ? resolvePath(pkg, songPath, r.path) : { resolved: null, viaFallback: false }) }));
	const files = new Map();
	for (const r of refs) {
		if (!r.resolved) continue;
		let f = files.get(r.resolved);
		if (!f) {
			f = { path: r.resolved, refs: [], users: new Set(), wavetable: false };
			files.set(r.resolved, f);
		}
		f.refs.push(r);
		f.users.add(r.context.name);
		if (r.wavetable) f.wavetable = true;
	}

	let done = 0;
	for (const f of files.values()) {
		onProgress({ done, total: files.size, file: f.path });
		const bytes = await pkg.get(f.path).read();
		f.size = bytes.length;
		f.info = parseAudio(bytes);
		f.problems = loadProblems(f.info);
		f.decodable = decodable(f.info);
		if (f.info.clm) f.wavetable = true;
		f.stereo = null;
		if (f.decodable && f.info.channels === 2) {
			const [l, r] = decodeAudio(bytes, f.info);
			f.stereo = classifyStereo(l, r);
		}
		done++;
		await yieldEvery();
	}
	onProgress({ done, total: files.size, file: null });
	return { songPath, songText, scan, refs, files, sounds: scan.sounds, audioClips: scan.audioClips };
}
