// Writing an optimized song back to the Deluge's card over USB (lib/sysexfs.js).
//
// Rules: never overwrite a file on the card; write each file under a temporary name and rename it to its real name
// only once it's whole, so a failed transfer leaves no half-written file under a real name; on an error, delete the
// temporary file and stop. The samples go first and the song last, so the song never names a file that isn't there.

const dirOf = (p) => (p.lastIndexOf("/") < 0 ? "" : p.slice(0, p.lastIndexOf("/")));

/**
 * What a write-back writes: the new song and each converted sample the card doesn't hold yet.
 * out: buildOptimized()'s result. Returns {files: [{path, data}], reused: [path], songName}.
 * Throws if a file to write is already on the card (the planner picks free names, so that's a bug or a stale listing).
 */
export function writePlan(pkg, out) {
	const files = [];
	const reused = [];
	for (const e of out.entries) {
		if (e.kind === "converted" && e.existing) reused.push(e.name);
		if (!(e.kind === "song" || (e.kind === "converted" && !e.existing))) continue;
		if (pkg.get(e.name)) throw new Error(`${e.name} is already on the card. Nothing was written.`);
		files.push({ path: e.name, data: e.data });
	}
	files.sort((a, b) => (a.path === out.songName) - (b.path === out.songName));
	return { files, reused, songName: out.songName };
}

/** A name next to `path` that isn't on the card: <path>.TMP, then .TMP2... (the Deluge's browsers don't show .TMP). */
export async function tempName(fs, path) {
	for (let n = 1; ; n++) {
		const t = `${path}.TMP${n === 1 ? "" : n}`;
		if (!(await fs.stat(t))) return t;
	}
}

/**
 * Write plan.files to the card. onProgress({file, index, count, done, total}) per block, where done/total count
 * bytes over the whole write. Returns {written: [path]}. On an error, throws it with .written (the files already
 * complete under their real names) and .cleanedUp (whether the temp file is gone).
 */
export async function writeToDevice(fs, plan, { onProgress = () => {} } = {}) {
	const total = plan.files.reduce((n, f) => n + f.data.length, 0);
	const written = [];
	let base = 0;
	for (let i = 0; i < plan.files.length; i++) {
		const f = plan.files[i];
		const progress = (done) => onProgress({ file: f.path, index: i, count: plan.files.length, done: base + done, total });
		if (await fs.stat(f.path)) {
			const e = new Error(`${f.path} appeared on the card while writing. It wasn't touched; the write stopped there.`);
			e.written = written;
			throw e;
		}
		const temp = await tempName(fs, f.path);
		try {
			await fs.writeFile(temp, f.data, { onProgress: (p) => progress(p.done) });
			const st = await fs.stat(temp);
			if (!st || st.size !== f.data.length)
				throw new Error(`${temp} holds ${st ? st.size : "no"} bytes after writing ${f.data.length}.`);
			await fs.rename(temp, f.path); // FR_EXIST if f.path appeared meanwhile: f_rename never replaces
		} catch (e) {
			e.written = written.slice();
			e.cleanedUp = false;
			try {
				if (await fs.stat(temp)) await fs.delete(temp);
				e.cleanedUp = true;
			} catch {
				/* reported through cleanedUp */
			}
			e.tempFile = temp;
			throw e;
		}
		written.push(f.path);
		base += f.data.length;
		progress(0);
	}
	return { written };
}

/** The folders a write touches (to drop from a device package's listing afterwards). */
export const touchedFolders = (plan) => [...new Set(plan.files.map((f) => dirOf(f.path)))];
