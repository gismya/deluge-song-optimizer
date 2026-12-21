// The firmware the citations point at. Every `file:line` in this repo (a rule's `cite`, the code comments, the docs)
// is a path under src/deluge/ in gismya/deluge-generative at this commit, a fork of the Deluge community firmware. Its
// line numbers differ from upstream's: Sound::allowNoteTails starts at line 1926 here, 1927 on v1.3.0 and 2073 on
// upstream main.

export const FIRMWARE_REPO = "gismya/deluge-generative";
export const FIRMWARE_COMMIT = "22d54b014831cab31fd13ec4776f53a70061dec8";
/** The firmware's tree at that commit, for "line numbers refer to ...". */
export const FIRMWARE_TREE = `https://github.com/${FIRMWARE_REPO}/tree/${FIRMWARE_COMMIT}`;

/** A link to a firmware file (a path under src/deluge/), at its lines `from`..`to` if given. */
export function firmwareUrl(path: string, from?: number, to?: number): string {
	const lines = from == null ? "" : `#L${from}${to != null && to !== from ? `-L${to}` : ""}`;
	return `https://github.com/${FIRMWARE_REPO}/blob/${FIRMWARE_COMMIT}/src/deluge/${path}${lines}`;
}

/** A piece of a cite: plain text, or a firmware reference with its link. */
export type CitePart = string | { text: string; url: string };

// "processing/sound/sound.cpp:1612-1644", "sound.h:121", "gui/menu_item/voice/polyphony.h" (no lines)
const REF = /((?:[\w-]+\/)*[\w-]+\.(?:cpp|h|c))(?::(\d+)(?:-(\d+))?)?/g;
// More lines of the same file: ", 308-354", or "(a note), 336-340" after a note.
const MORE = /^(\s*\([^()]*\))?(,\s*)(\d+)(?:-(\d+))?(?![\w.])/;

/**
 * A rule's `cite` split into text and links, the visible text as written. A bare file name is in the folder of a path
 * before it in the cite: one of the same name ("sound.h:121" after "processing/sound/sound.cpp:..."), else the last
 * one ("audio_file_manager.cpp" after "storage/audio/audio_file.cpp"). One with no path before it stays text.
 */
export function citeParts(cite: string): CitePart[] {
	const parts: CitePart[] = [];
	let at = 0;
	let dir: string | null = null;
	const dirOf = new Map<string, string>(); // file name without its extension -> its folder
	const stem = (name: string) => name.slice(name.lastIndexOf("/") + 1, name.lastIndexOf("."));
	REF.lastIndex = 0;
	const text = (to: number) => {
		if (to > at) parts.push(cite.slice(at, to));
		at = to;
	};
	for (let m = REF.exec(cite); m; m = REF.exec(cite)) {
		if (m.index < at) continue;
		const [whole, file = "", from, to] = m;
		const slash = file.lastIndexOf("/");
		if (slash >= 0) {
			dir = file.slice(0, slash + 1);
			dirOf.set(stem(file), dir);
		}
		const folder = slash >= 0 ? "" : (dirOf.get(stem(file)) ?? dir);
		if (folder == null) continue;
		const path = folder + file;
		text(m.index);
		parts.push({ text: whole, url: firmwareUrl(path, from == null ? undefined : Number(from), to == null ? undefined : Number(to)) });
		at = m.index + whole.length;
		if (from == null) continue;
		for (let more = MORE.exec(cite.slice(at)); more; more = MORE.exec(cite.slice(at))) {
			const [all, note = "", comma = "", a = "", b] = more;
			text(at + note.length + comma.length);
			const range = all.slice(note.length + comma.length);
			parts.push({ text: range, url: firmwareUrl(path, Number(a), b == null ? undefined : Number(b)) });
			at += range.length;
		}
		REF.lastIndex = at;
	}
	text(cite.length);
	return parts;
}
