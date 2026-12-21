// How the page words numbers, lists and paths: shared by the page (app.ts) and the texts it shows (verdict.ts).

/** A size in plain decimal units, as a musician's file browser shows it: "820 KB", "4.27 MB", "12.5 MB", "1.2 GB". */
export const size = (n: number): string =>
	n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;

/** "1 sample", "3 samples"; ws for an irregular plural ("2 fixes"). */
export const plural = (n: number, w: string, ws = `${w}s`): string => `${n} ${n === 1 ? w : ws}`;

/** "a", "a and b", "a, b and c". */
export const joinAnd = (a: readonly string[]): string => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);

/** A path's file name. */
export const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/** A song's name as the Deluge shows it: "SONGS/DEMO OPT.XML" -> "DEMO OPT". */
export const songTitle = (p: string): string => base(p).replace(/\.xml$/i, "");
