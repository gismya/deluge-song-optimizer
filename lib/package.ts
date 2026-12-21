// A song package: files keyed by their path relative to the SD card root ("SONGS/X.XML", "SAMPLES/...").
// Works the same for a zip, a dropped folder or a whole card. Files are read lazily.

import type { CardFs, DevicePackage, FileSource, FilesPackage, FolderEntry, Package, PackageEntry, Progress, TransferStats } from "./types.ts";
import { codeOf } from "./sysexfs.ts";

const clean = (p: string): string => p.replace(/\\/g, "/").replace(/^\.?\/+/, "");
const junk = (p: string): boolean => p.split("/").some((seg) => seg === "__MACOSX" || seg.startsWith("._") || seg === ".DS_Store");

/** The prefix before the card root: the shortest folder path that holds SONGS/<something>.XML. */
function cardRootPrefix(paths: string[]): string {
	let best: string | null = null;
	for (const p of paths) {
		const segs = p.split("/");
		for (let i = 0; i < segs.length - 1; i++) {
			if (segs[i].toUpperCase() === "SONGS" && /\.xml$/i.test(p)) {
				const prefix = segs.slice(0, i).join("/");
				if (best === null || prefix.length < best.length) best = prefix;
				break;
			}
		}
	}
	return best ? best + "/" : "";
}

/**
 * files: [{name, size, read: async () => Uint8Array}] (zip entries, File objects wrapped, ...).
 * Returns {paths, songs, get(path), prefix}. get() matches case-insensitively, as FatFS does.
 */
export function packageFromFiles(files: readonly FileSource[]): FilesPackage {
	const all = files.map((f) => ({ ...f, name: clean(f.name) })).filter((f) => !junk(f.name));
	const prefix = cardRootPrefix(all.map((f) => f.name));
	const entries = all
		.filter((f) => f.name.startsWith(prefix))
		.map((f) => ({ name: f.name.slice(prefix.length), size: f.size, read: f.read }));
	const byLower = new Map(entries.map((e) => [e.name.toLowerCase(), e]));
	const paths = entries.map((e) => e.name);
	const songs = paths.filter((p) => /^SONGS\/.+\.xml$/i.test(p)).sort();
	return {
		prefix,
		paths,
		songs,
		get: (p) => byLower.get(clean(p).toLowerCase()) || null,
	};
}

export async function packageFromZip(zipEntries: readonly FileSource[]): Promise<FilesPackage> {
	return packageFromFiles(zipEntries);
}

// ---- a Deluge over USB (lib/sysexfs.ts) ----
//
// The link runs at about 200 KB/s, so nothing is read until it's needed: folders are listed when a song's references
// point into them, a sample's header is read on its own (readHead), and a whole file only when the analysis needs the
// audio (stereo classification) or the planner converts it. Whole reads are kept, so nothing is fetched twice.

const NOT_THERE = new Set<unknown>([4, 5]); // FR_NO_FILE, FR_NO_PATH

/** A device package's file entry (readHead reads its first bytes alone), or a folder. */
type DeviceEntry = (PackageEntry & { readHead(n: number): Promise<Uint8Array>; isDir?: undefined }) | FolderEntry;

const dirOf = (p: string): string => (p.lastIndexOf("/") < 0 ? "" : p.slice(0, p.lastIndexOf("/")));
const baseOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/**
 * A package over a SysexFs. Lists SONGS/ (with subfolders) up front; prepare(songPath) lists the folders the song's
 * references point into, and the song's collect-media folder, so get() can answer for them.
 * Extra over packageFromFiles: device, fs, stats {bytes, ms}, onBytes(listener) -> unsubscribe, prepare(songPath),
 * listDir(dir), forget(dir), song texts via get(...).read() (cached).
 */
export async function packageFromDevice(fs: CardFs, { scanRefs }: { scanRefs?: (songBytes: Uint8Array) => string[] } = {}): Promise<DevicePackage> {
	// lower-case folder ("" = root) -> Map(lower-case name -> entry) | null (no such folder)
	const dirs = new Map<string, Map<string, DeviceEntry> | null>();
	const cache = new Map<string, Uint8Array>(); // lower-case path -> whole file bytes
	const stats: TransferStats = { bytes: 0, ms: 0 };
	const listeners = new Set<(stats: TransferStats) => void>();

	const counted = async <T>(fn: (onProgress: (p: Progress) => void) => Promise<T>): Promise<T> => {
		const t0 = Date.now();
		let last = 0;
		const onProgress = ({ done }: Progress) => {
			stats.bytes += done - last;
			last = done;
			listeners.forEach((l) => l(stats));
		};
		try {
			return await fn(onProgress);
		} finally {
			stats.ms += Date.now() - t0;
		}
	};

	const fileEntry = (path: string, size: number): DeviceEntry => ({
		name: path,
		size,
		read: async () => {
			const key = path.toLowerCase();
			let bytes = cache.get(key);
			if (!bytes) {
				bytes = await counted((onProgress) => fs.readFile(path, { onProgress }));
				cache.set(key, bytes);
			}
			return bytes;
		},
		readHead: async (n: number) => {
			const whole = cache.get(path.toLowerCase());
			if (whole) return whole.subarray(0, n);
			return counted((onProgress) => fs.readFile(path, { length: n, onProgress }));
		},
	});

	async function listDir(dir: string): Promise<Map<string, DeviceEntry> | null> {
		const key = clean(dir).toLowerCase();
		const known = dirs.get(key);
		if (known !== undefined) return known;
		let list = null;
		try {
			list = await fs.dir(key || "/");
		} catch (e) {
			if (!NOT_THERE.has(codeOf(e))) throw e;
		}
		let m: Map<string, DeviceEntry> | null = null;
		if (list) {
			m = new Map();
			const prefix = clean(dir);
			for (const e of list) {
				const path = prefix ? `${prefix}/${e.name}` : e.name;
				m.set(e.name.toLowerCase(), e.isDir ? { name: path, isDir: true } : fileEntry(path, e.size));
			}
		}
		dirs.set(key, m);
		return m;
	}

	const songs: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const e of (await listDir(dir))?.values() ?? []) {
			if (e.isDir) await walk(e.name);
			else if (/\.xml$/i.test(e.name) && !junk(e.name)) songs.push(e.name);
		}
	};
	await walk("SONGS");
	songs.sort();

	const get = (p: string): PackageEntry | null => {
		const c = clean(p);
		const e = dirs.get(dirOf(c).toLowerCase())?.get(baseOf(c).toLowerCase());
		return e && !e.isDir ? e : null;
	};

	return {
		device: true,
		fs,
		prefix: "",
		songs,
		stats,
		get paths() {
			const out: string[] = [];
			for (const m of dirs.values()) for (const e of m?.values() ?? []) if (!e.isDir) out.push(e.name);
			return out;
		},
		get,
		listDir,
		/** Drop a folder's listing (after writing to it), so the next listDir asks the card again. */
		// drop a folder's listing and the bytes read from files in it (a write can replace them)
		forget: (dir: string) => {
			const d = clean(dir).toLowerCase();
			dirs.delete(d);
			for (const k of [...cache.keys()]) if (k.slice(0, k.lastIndexOf("/") < 0 ? 0 : k.lastIndexOf("/")) === d) cache.delete(k);
		},
		onBytes: (l: (stats: TransferStats) => void) => (listeners.add(l), () => listeners.delete(l)),
		/** List the folders songPath's references point into. scanRefs(text) -> [refPath] (analyze.ts passes its own). */
		async prepare(songPath: string, refsOf = scanRefs) {
			const song = get(songPath);
			if (!song || !refsOf) return;
			const want = new Set([dirOf(songPath) + "/" + baseOf(songPath).replace(/\.[^.]*$/, "")]);
			for (const r of refsOf(await song.read())) want.add(dirOf(clean(r)));
			for (const d of want) await listDir(d);
		},
	};
}

/** The entry at a path the analysis found in the package. */
export function entryAt(pkg: Package, path: string): PackageEntry {
	const e = pkg.get(path);
	if (!e) throw new Error(`${path} isn't in the package.`);
	return e;
}
