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
