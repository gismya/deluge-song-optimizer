// The page's state, in one object (`state`) the parts read and change: nothing else in page/ keeps any. And what
// follows from it: the open package and the checked song (opened, checked), the result that matches the current choice
// (currentResult), the page's texts (words), the replace choice, and reset() for when something else is opened.

import { pageText } from "../lib/verdict.ts";
import type { PageText } from "../lib/verdict.ts";
import type { SysexFs } from "../lib/sysexfs.ts";
import type { CheckSession } from "../lib/session.ts";
import type { Package, ReplaceOptions } from "../lib/types.ts";
import { $, detail, status } from "./dom.ts";

/** What's open, for the bar in step 1. */
export interface Source {
	kind: "Opened" | "Connected to";
	name: string;
}

// What step 3 has made: the zip (one at a time) and every write, each with the choice of fixes it was made with.
// key: the session's key() it was made with; song: its title; left: what was still to sort out; at: when.
interface ZipResult {
	key: string;
	song: string;
	newOnly: boolean;
	size: string;
	left: string;
	at: number;
}
interface WriteResult {
	key: string;
	song: string;
	files: string[];
	replaced: number;
	left: string;
	at: number;
}

/** Everything the page keeps between events. */
interface PageState {
	pkg: Package | null;
	// The song being checked: its analysis, findings and the choice of fixes (lib/session.ts), or null.
	session: CheckSession | null;
	downloadUrl: string | null;
	/** The connected Deluge: its file system, its port, and when it last sent MIDI clock. */
	device: { fs: SysexFs; portName: string; lastClock: number } | null;
	source: Source | null;
	// Each check takes a number, and reset() (opening something else) moves it on too: a check that finds it moved on when
	// its analysis comes back drops its result, so what was opened or checked since wins.
	checkRun: number;
	// After a write that replaced originals, what this page read is out of date: another version would convert files that
	// are converted already. Step 3 waits until the song is checked again (reset() clears this).
	originalsReplaced: boolean;
	// Which settings rows are open: the two heaviest at first, then whatever the musician opened or closed.
	adviceOpen: Set<string> | null;
	padPage: number; // which eight samples the pad grid shows, from 0: the largest (page/pads.ts)
	padsFixable: boolean; // the pad grid leaves out the samples with no fixes; kept from song to song
	results: { zip: ZipResult | null; writes: WriteResult[] };
	usedSongs: Set<string>; // lower-case song paths written or zipped from this card, so the next name is really free
	busy: boolean; // a zip is being built or a write is running: the fixes can't change meanwhile
}
export const state: PageState = {
	pkg: null,
	session: null,
	downloadUrl: null,
	device: null,
	source: null,
	checkRun: 0,
	originalsReplaced: false,
	adviceOpen: null,
	padPage: 0,
	padsFixable: false,
	results: { zip: null, writes: [] },
	usedSongs: new Set<string>(),
	busy: false,
};

// What a function that needs an open package or a checked song reads. The page calls those only once there is one.
export function opened(): Package {
	if (!state.pkg) throw new Error("Nothing is open.");
	return state.pkg;
}
export function checked(): CheckSession {
	if (!state.session) throw new Error("No song is checked.");
	return state.session;
}

// The experimental "replace the originals" choice (step 3): off unless the musician ticks it, for each song checked.
export const replaceChoice = (): ReplaceOptions => ({ replaceSong: $("replace-song").checked, replaceSamples: $("replace-samples").checked });

/** "zip" or "write" when the latest result matches the current choice of fixes. */
export function currentResult(): "zip" | "write" | null {
	if (!state.session) return null;
	const k = state.session.key();
	if (state.pkg?.device && state.results.writes.at(-1)?.key === k) return "write";
	if (state.results.zip?.key === k) return "zip";
	return null;
}

/** What the page tells the musician now (lib/verdict.ts): from the session, and what step 3 has made. */
export function words(): PageText {
	const session = checked();
	return pageText({
		summary: session.summary(),
		fixes: session.fixes,
		replace: session.replace,
		replaceEffects: session.replaceEffects(),
		nextSong: session.songName(),
		onDevice: !!opened().device,
		made: { zip: !!state.results.zip, writes: state.results.writes.map((w) => w.song), current: currentResult(), originalsReplaced: state.originalsReplaced },
	});
}

export function reset(): void {
	state.checkRun++; // a check still running drops its result
	state.originalsReplaced = false;
	$("replace-song").checked = $("replace-samples").checked = false;
	$("replace-options").open = false;
	state.adviceOpen = null;
	state.pkg = state.session = null;
	$("song-go").classList.add("primary");
	state.results = { zip: null, writes: [] };
	state.usedSongs = new Set();
	$("song-pick").hidden = true;
	$("step-report").hidden = true;
	$("step-apply").hidden = true;
	$("result").hidden = true;
	$("device-result").hidden = true;
	$("port-pick").hidden = true;
	$("apply-status").textContent = "";
	detail("");
	status("");
}
