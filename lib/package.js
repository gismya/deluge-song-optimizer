// A song package: files keyed by their path relative to the SD card root ("SONGS/X.XML", "SAMPLES/...").
// Works the same for a zip, a dropped folder or a whole card. Files are read lazily.

const clean = (p) => p.replace(/\\/g, "/").replace(/^\.?\/+/, "");
const junk = (p) => p.split("/").some((seg) => seg === "__MACOSX" || seg.startsWith("._") || seg === ".DS_Store");

/** The prefix before the card root: the shortest folder path that holds SONGS/<something>.XML. */
function cardRootPrefix(paths) {
	let best = null;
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
export function packageFromFiles(files) {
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

export async function packageFromZip(zipEntries) {
	return packageFromFiles(zipEntries);
}

// ---- a Deluge over USB (lib/sysexfs.js) ----
//
// The link runs at about 200 KB/s, so nothing is read until it's needed: folders are listed when a song's references
// point into them, a sample's header is read on its own (readHead), and a whole file only when the analysis needs the
// audio (stereo classification) or the planner converts it. Whole reads are kept, so nothing is fetched twice.

const NOT_THERE = new Set([4, 5]); // FR_NO_FILE, FR_NO_PATH

const dirOf = (p) => (p.lastIndexOf("/") < 0 ? "" : p.slice(0, p.lastIndexOf("/")));
const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);

/**
 * A package over a SysexFs. Lists SONGS/ (with subfolders) up front; prepare(songPath) lists the folders the song's
 * references point into, and the song's collect-media folder, so get() can answer for them.
 * Extra over packageFromFiles: device, fs, stats {bytes, ms}, onBytes(listener) -> unsubscribe, prepare(songPath),
 * listDir(dir), forget(dir), song texts via get(...).read() (cached).
 */
export async function packageFromDevice(fs, { scanRefs } = {}) {
	const dirs = new Map(); // lower-case folder ("" = root) -> Map(lower-case name -> entry) | null (no such folder)
	const cache = new Map(); // lower-case path -> whole file bytes
	const stats = { bytes: 0, ms: 0 };
	const listeners = new Set();

	const counted = async (fn) => {
		const t0 = Date.now();
		let last = 0;
		const onProgress = ({ done }) => {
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

	const fileEntry = (path, size) => ({
		name: path,
		size,
		read: async () => {
			const key = path.toLowerCase();
			if (!cache.has(key)) cache.set(key, await counted((onProgress) => fs.readFile(path, { onProgress })));
			return cache.get(key);
		},
		readHead: async (n) => {
			const whole = cache.get(path.toLowerCase());
			if (whole) return whole.subarray(0, n);
			return counted((onProgress) => fs.readFile(path, { length: n, onProgress }));
		},
	});

	async function listDir(dir) {
		const key = clean(dir).toLowerCase();
		if (dirs.has(key)) return dirs.get(key);
		let list = null;
		try {
			list = await fs.dir(key || "/");
		} catch (e) {
			if (!NOT_THERE.has(e.code)) throw e;
		}
		let m = null;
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

	const songs = [];
	const walk = async (dir) => {
		for (const e of (await listDir(dir))?.values() ?? []) {
			if (e.isDir) await walk(e.name);
			else if (/\.xml$/i.test(e.name) && !junk(e.name)) songs.push(e.name);
		}
	};
	await walk("SONGS");
	songs.sort();

	const get = (p) => {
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
			const out = [];
			for (const m of dirs.values()) for (const e of m?.values() ?? []) if (!e.isDir) out.push(e.name);
			return out;
		},
		get,
		listDir,
		/** Drop a folder's listing (after writing to it), so the next listDir asks the card again. */
		// drop a folder's listing and the bytes read from files in it (a write can replace them)
		forget: (dir) => {
			const d = clean(dir).toLowerCase();
			dirs.delete(d);
			for (const k of [...cache.keys()]) if (k.slice(0, k.lastIndexOf("/") < 0 ? 0 : k.lastIndexOf("/")) === d) cache.delete(k);
		},
		onBytes: (l) => (listeners.add(l), () => listeners.delete(l)),
		/** List the folders songPath's references point into. scanRefs(text) -> [refPath] (analyze.js passes its own). */
		async prepare(songPath, refsOf = scanRefs) {
			const song = get(songPath);
			if (!song || !refsOf) return;
			const want = new Set([dirOf(songPath) + "/" + baseOf(songPath).replace(/\.[^.]*$/, "")]);
			for (const r of refsOf(await song.read())) want.add(dirOf(clean(r)));
			for (const d of want) await listDir(d);
		},
	};
}
