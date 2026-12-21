// Step 1, opening a song's files: a zip, a folder or a drop, or the example song; loadPackage() reads what was opened
// and lists its songs (checking the only one), and the bar that shows what's open with "Open something else".

import { readZip } from "../lib/zip.ts";
import { packageFromFiles } from "../lib/package.ts";
import { plural, songTitle } from "../lib/words.ts";
import type { FileSource, Package } from "../lib/types.ts";
import { $, h, messageOf, status } from "./dom.ts";
import { reset, state } from "./state.ts";
import type { Source } from "./state.ts";
import { checkSong } from "./check.ts";

function fileEntry(file: File, name: string): FileSource {
	return { name, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()) };
}

async function fromZipFile(file: File): Promise<Package> {
	status(`Reading ${file.name}…`);
	const bytes = new Uint8Array(await file.arrayBuffer());
	return packageFromFiles(readZip(bytes));
}

// Walk a dropped folder (FileSystemEntry API, which drag-and-drop gives in every current browser).
const isFileEntry = (e: FileSystemEntry): e is FileSystemFileEntry => e.isFile;
const isDirectoryEntry = (e: FileSystemEntry): e is FileSystemDirectoryEntry => e.isDirectory;

async function walkEntry(entry: FileSystemEntry, out: FileSource[]): Promise<void> {
	if (isFileEntry(entry)) {
		const file = await new Promise<File>((res, rej) => entry.file(res, rej));
		out.push(fileEntry(file, entry.fullPath.replace(/^\//, "")));
	} else if (isDirectoryEntry(entry)) {
		const reader = entry.createReader();
		for (;;) {
			const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
			if (!batch.length) break;
			for (const e of batch) await walkEntry(e, out);
		}
	}
}

/** Show what's open (step 1 shrinks to a bar), or the choices again when nothing is. */
function showSource() {
	$("open-choices").hidden = !!state.source;
	$("source-bar").hidden = !state.source;
	if (!state.source) return;
	$("source-kind").textContent = state.source.kind;
	$("source-name").textContent = state.source.name;
	$("change-source").textContent = state.device ? "Disconnect and open something else" : "Open something else";
}

export async function loadPackage(make: () => Promise<Package>, src: Source): Promise<void> {
	reset();
	try {
		state.pkg = await make();
		state.source = src;
		showSource();
		if (!state.pkg.songs.length) {
			status(
				state.pkg.device
					? "There's no song in the card's SONGS folder."
					: "No song found. What you open needs a SONGS folder with the song's .XML file in it.",
				true,
			);
			return;
		}
		const sel = $("song-select");
		sel.replaceChildren(...state.pkg.songs.map((s) => h("option", { value: s }, songTitle(s))));
		$("song-label").textContent = state.pkg.device ? "Song on the Deluge" : "Song";
		const [only, ...more] = state.pkg.songs;
		if (only && !more.length) return checkSong(only);
		$("song-pick").hidden = false;
		status(`${plural(state.pkg.songs.length, "song")} ${state.pkg.device ? "on the card" : "found"}. Pick one to check.`);
		sel.focus();
	} catch (e) {
		console.error(e);
		state.source = null;
		showSource();
		status(`Couldn't read that: ${messageOf(e)}`, true);
	}
}

// A made-up song with generated samples (lib/example.js), built in the browser: nothing to download.
$("try-example").addEventListener("click", () =>
	loadPackage(
		async () => {
			const { exampleFiles } = await import("../lib/example.ts");
			return packageFromFiles(exampleFiles().map((f) => ({ name: f.name, size: f.data.length, read: async () => f.data })));
		},
		{ kind: "Opened", name: "the example song (made up, with generated samples)" },
	),
);

$("pick-zip-btn").addEventListener("click", () => $("pick-zip").click());
$("pick-folder-btn").addEventListener("click", () => $("pick-folder").click());

const pickZip = $("pick-zip");
pickZip.addEventListener("change", () => {
	const f = pickZip.files?.[0];
	if (f) loadPackage(() => fromZipFile(f), { kind: "Opened", name: f.name });
	pickZip.value = "";
});

const pickFolder = $("pick-folder");
pickFolder.addEventListener("change", () => {
	const files = [...(pickFolder.files ?? [])];
	const folder = (files[0]?.webkitRelativePath || "").split("/")[0] || "folder";
	if (files.length)
		loadPackage(async () => packageFromFiles(files.map((f) => fileEntry(f, f.webkitRelativePath || f.name))), { kind: "Opened", name: folder });
	pickFolder.value = "";
});

const drop = $("drop");
drop.addEventListener("dragover", (ev) => {
	ev.preventDefault();
	drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (ev) => {
	ev.preventDefault();
	drop.classList.remove("over");
	const dt = ev.dataTransfer;
	if (!dt) return; // a drop event always has one
	const items = [...dt.items].filter((i) => i.kind === "file");
	const entries = items.map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
	const [file, ...moreFiles] = [...dt.files];
	const [entry, ...moreEntries] = entries;
	if (file && !moreFiles.length && /\.zip$/i.test(file.name) && !entry?.isDirectory) {
		loadPackage(() => fromZipFile(file), { kind: "Opened", name: file.name });
	} else if (entry) {
		loadPackage(
			async () => {
				status("Reading the folder…");
				const out: FileSource[] = [];
				for (const e of entries) await walkEntry(e, out);
				return packageFromFiles(out);
			},
			{ kind: "Opened", name: moreEntries.length ? `${entries.length} items` : entry.name },
		);
	}
});

$("change-source").addEventListener("click", () => {
	reset();
	state.source = null;
	state.device?.fs.close();
	state.device = null;
	showSource();
	$("pick-zip-btn").focus();
});
