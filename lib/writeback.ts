// Writing an optimized song back to the Deluge's card over USB (lib/sysexfs.ts).
//
// Rules: never overwrite a file on the card, unless the plan marks it as a replacement (the experimental "replace the
// originals" choice); write each file under a temporary name and rename it to its real name only once it's whole, so a
// failed transfer leaves no half-written file under a real name; on an error, delete the temporary file and stop. A
// replacement moves the original aside first (<name>.OLD), renames the new file in, then deletes the original; if the
// rename fails, the original goes back. The samples go first and the song last, so the song never names a file that
// isn't there.

import type { CardFs, Optimized, Package } from "./types.ts";

export interface PlannedFile {
	path: string;
	data: Uint8Array;
	/** It replaces the file of that name on the card. */
	replace?: boolean;
}

/** What a write-back writes, and the converted files already on the card. */
export interface WritePlan {
	files: PlannedFile[];
	reused: string[];
	songName: string;
}

export interface WriteProgress {
	file: string;
	index: number;
	count: number;
	done: number;
	total: number;
}

/**
 * A write-back that stopped: what it finished (whole, under their real names), whether the temporary file it was
 * writing is gone, and that file (null: it hadn't started one). cause: what went wrong underneath.
 */
export class WriteError extends Error {
	written: string[];
	cleanedUp: boolean;
	tempFile: string | null;
	constructor(message: string, { written, cleanedUp, tempFile, cause }: { written: string[]; cleanedUp: boolean; tempFile: string | null; cause?: unknown }) {
		super(message, { cause });
		this.name = "WriteError";
		this.written = written;
		this.cleanedUp = cleanedUp;
		this.tempFile = tempFile;
	}
}

const dirOf = (p: string): string => (p.lastIndexOf("/") < 0 ? "" : p.slice(0, p.lastIndexOf("/")));

/**
 * What a write-back writes: the new song and each converted sample the card doesn't hold yet.
 * out: buildOptimized()'s result. Returns {files: [{path, data}], reused: [path], songName}.
 * Throws if a file to write is already on the card (the planner picks free names, so that's a bug or a stale listing).
 */
export function writePlan(pkg: Package, out: Optimized): WritePlan {
	const files: PlannedFile[] = [];
	const reused: string[] = [];
	for (const e of out.entries) {
		if (e.kind === "converted" && e.existing) reused.push(e.name);
		if (!(e.kind === "song" || (e.kind === "converted" && !e.existing))) continue;
		if (e.replaces) {
			files.push({ path: e.name, data: e.data, replace: true });
			continue;
		}
		if (pkg.get(e.name)) throw new Error(`${e.name} is already on the card. Nothing was written.`);
		files.push({ path: e.name, data: e.data });
	}
	files.sort((a, b) => Number(a.path === out.songName) - Number(b.path === out.songName));
	return { files, reused, songName: out.songName };
}

/** A name next to `path` that isn't on the card: <path>.TMP, then .TMP2... (the Deluge's browsers don't show .TMP). */
export async function tempName(fs: Pick<CardFs, "stat">, path: string, ext = "TMP"): Promise<string> {
	for (let n = 1; ; n++) {
		const t = `${path}.${ext}${n === 1 ? "" : n}`;
		if (!(await fs.stat(t))) return t;
	}
}

/**
 * Write plan.files to the card. onProgress({file, index, count, done, total}) per block, where done/total count
 * bytes over the whole write. Returns {written: [path], leftovers: [path]} (leftovers: replaced originals it couldn't
 * delete). On an error, throws a WriteError with its message, what it finished and its temp file.
 */
export async function writeToDevice(
	fs: CardFs,
	plan: Pick<WritePlan, "files">,
	{ onProgress = () => {} }: { onProgress?: (p: WriteProgress) => void } = {},
): Promise<{ written: string[]; leftovers: string[] }> {
	const total = plan.files.reduce((n, f) => n + f.data.length, 0);
	const written: string[] = [];
	const leftovers: string[] = []; // originals moved aside whose delete failed
	let base = 0;
	for (const [i, f] of plan.files.entries()) {
		const progress = (done: number) => onProgress({ file: f.path, index: i, count: plan.files.length, done: base + done, total });
		if (!f.replace && (await fs.stat(f.path)))
			throw new WriteError(`${f.path} appeared on the card while writing. It wasn't touched; the write stopped there.`, { written: written.slice(), cleanedUp: true, tempFile: null });
		const temp = await tempName(fs, f.path);
		try {
			await fs.writeFile(temp, f.data, { onProgress: (p) => progress(p.done) });
			const st = await fs.stat(temp);
			if (!st || st.size !== f.data.length)
				throw new Error(`${temp} holds ${st ? st.size : "no"} bytes after writing ${f.data.length}.`);
			if (f.replace && (await fs.stat(f.path))) {
				// f_rename never replaces: move the original aside, put the new file in, then drop the original
				const old = await tempName(fs, f.path, "OLD");
				await fs.rename(f.path, old);
				try {
					await fs.rename(temp, f.path);
				} catch (e) {
					await fs.rename(old, f.path).catch(() => {});
					throw e;
				}
				await fs.delete(old).catch(() => leftovers.push(old));
			} else await fs.rename(temp, f.path); // FR_EXIST if f.path appeared meanwhile: f_rename never replaces
		} catch (thrown) {
			let cleanedUp = false;
			try {
				if (await fs.stat(temp)) await fs.delete(temp);
				cleanedUp = true;
			} catch {
				/* reported through cleanedUp */
			}
			const message = thrown instanceof Error ? thrown.message : String(thrown);
			throw new WriteError(message, { written: written.slice(), cleanedUp, tempFile: temp, cause: thrown });
		}
		written.push(f.path);
		base += f.data.length;
		progress(0);
	}
	return { written, leftovers };
}

/** The folders a write touches (to drop from a device package's listing afterwards). */
export const touchedFolders = (plan: Pick<WritePlan, "files">): string[] => [...new Set(plan.files.map((f) => dirOf(f.path)))];
