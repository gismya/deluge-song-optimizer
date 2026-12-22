// What the page tells the musician about the checked song and their choice of fixes, worked out from plain numbers:
// the verdict at the top of the report (headline, bullets, button), the intro lines of the fixes and the settings, step
// 3's note, the replace options' warnings and "Still to sort out". The page (page/) only turns these into elements.
//
// pageText(state) -> PageText. state: the session's summary, fixes, replace choice and effects and next song name,
//   whether the package is the card (over USB), and what step 3 has made (state the page keeps: the zip, the writes,
//   which of them has the current choice, a write that replaced originals).
// fileSizeText(before, after, converted): a fix box's size line.
//
// This module owns what the words claim: a file is lighter when it comes out smaller (a sample raised to 44.1 kHz
// grows: it is easier to play, not lighter), a size change under SAME_SIZE is "about the same", and AUDIO_RAM is the
// Deluge's sample memory.

import { joinAnd, plural, size, songTitle } from "./words.ts";
import type { FixFinding, ReplaceEffects, ReplaceOptions, SessionSummary } from "./types.ts";

/** The "stealable" SDRAM where sample clusters live: 0x0FDE0000 - __sdram_bss_end (0x0C042F18 in the Release map). */
export const AUDIO_RAM = 0x0fde0000 - 0x0c042f18;

/**
 * A size that changes by this share or less is "about the same": a fix box says so, the verdict says nothing about the
 * total, and a converted file isn't called lighter.
 */
export const SAME_SIZE = 0.05;

type SizeChange = "smaller" | "same" | "bigger";
const sizeChange = (before: number, after: number): SizeChange => (Math.abs(after - before) <= before * SAME_SIZE ? "same" : after < before ? "smaller" : "bigger");

/** What step 3 has made for this song; the page keeps it. */
export interface Made {
	/** A zip was made (with the current choice or not). */
	readonly zip: boolean;
	/** The songs written over USB, by title, oldest first. */
	readonly writes: readonly string[];
	/** The result made with the current choice: the latest write, else the zip; null for none. */
	readonly current: "zip" | "write" | null;
	/** A write replaced originals on the card: what the page read is out of date until the song is checked again. */
	readonly originalsReplaced: boolean;
}

export interface PageState {
	readonly summary: SessionSummary;
	readonly fixes: readonly Pick<FixFinding, "defaultOn">[];
	readonly replace: ReplaceOptions;
	readonly replaceEffects: ReplaceEffects;
	/** The path the next optimized song gets (session.songName()). */
	readonly nextSong: string;
	/** The package is the Deluge's card, over USB. */
	readonly onDevice: boolean;
	readonly made: Made;
}

/** A verdict bullet's tone: "bad" for what stays broken, "warn" for a sound the fixes change. */
export type Tone = "plain" | "warn" | "bad";

export interface PageText {
	/** The line under "Make the samples lighter". */
	readonly fixesIntro: string;
	/** The line under "Settings to look at on the Deluge". */
	readonly adviceIntro: string;
	readonly verdict: {
		readonly headline: string;
		readonly bullets: readonly { readonly tone: Tone; readonly text: string }[];
		/** The verdict's button, which goes to step 3; null: no button. */
		readonly action: string | null;
	};
	/** Step 3's note: what making the zip or writing does now. */
	readonly applyNote: string;
	/** The replace options' warnings, as of the current choice. */
	readonly replaceWarnings: readonly string[];
	/** "Still to sort out: …" for a result made now, or "". */
	readonly leftOver: string;
}

export function pageText(state: PageState): PageText {
	return {
		fixesIntro: fixesIntro(state),
		adviceIntro: adviceIntro(state),
		verdict: { headline: headline(state), bullets: bullets(state), action: action(state) },
		applyNote: applyNote(state),
		replaceWarnings: replaceWarnings(state),
		leftOver: leftOver(state),
	};
}

/** A fix box's size line: its size now, and once converted if a ticked fix converts it. */
export function fileSizeText(before: number, after: number, converted: boolean): string {
	if (!converted) return `${size(before)}, unchanged`;
	return sizeChange(before, after) === "same" ? `${size(before)}, about the same size` : `${size(before)} → about ${size(after)}`;
}

const it = (n: number) => (n === 1 ? "it" : "them");
// nothing read, and nothing that should have been
const noSamples = ({ summary: { before, left } }: PageState) => !before && !left.missing && !left.stuck;
const openAdvice = ({ summary }: PageState) => summary.advice.filter((g) => !g.solved);

function fixesIntro(state: PageState): string {
	const { fixes } = state;
	if (noSamples(state)) return "There are no samples to make lighter.";
	if (!fixes.length) return "The samples are already in a shape the Deluge plays easily.";
	return fixes.some((f) => f.defaultOn)
		? "The fixes ticked for you don't change how the song sounds. Untick anything you'd rather keep as it is."
		: "Nothing needs fixing. These are optional, and change the sound.";
}

function adviceIntro({ summary }: PageState): string {
	if (!summary.advice.length) return "Nothing stands out.";
	return summary.advice.some((g) => !g.solved) ? "Change these in the song on the Deluge. Heaviest first: open one to see what to do." : "Nothing left to change: the ticked fixes take care of it.";
}

function headline(state: PageState): string {
	const { restored, converted, changesSound, left } = state.summary;
	// what the ticked fixes do to the files they convert but don't make play: lighter if smaller, else easier to play
	const lighter = converted.filter((c) => sizeChange(c.before, c.after) === "smaller").length;
	const easier = converted.length - lighter;
	const does = (other: string) =>
		joinAnd([lighter ? `${plural(lighter, other)} lighter` : "", easier ? `${lighter ? easier : plural(easier, other)} easier for the Deluge to play` : ""].filter(Boolean));
	if (restored.length)
		return `${plural(restored.length, "sample")} won't play on the Deluge. The ticked fixes make ${it(restored.length)} play${converted.length ? ` and make ${does("other sample")}` : ""}.`;
	if (converted.length) return `The ticked fixes make ${does("sample")}${changesSound.length ? "" : " without changing the sound"}.`;
	if (state.fixes.some((f) => f.defaultOn)) return "No fixes are ticked.";
	if (noSamples(state)) return "This song uses no samples.";
	if (left.missing || left.stuck) return "The samples that are here are in good shape, but some are missing or won't play.";
	return openAdvice(state).length ? "The samples are in good shape. The settings below are where the weight is." : "The samples are in good shape.";
}

function bullets(state: PageState): { tone: Tone; text: string }[] {
	const { changesSound, soundChanging, before, after, left } = state.summary;
	const { missing, stuck, unticked } = left;
	const out: { tone: Tone; text: string }[] = [];
	if (changesSound.length) out.push({ tone: "warn", text: `You ticked ${soundChanging === 1 ? "a fix that changes" : "fixes that change"} the sound: ${joinAnd(changesSound)}.` });
	if (unticked) out.push({ tone: "bad", text: `${plural(unticked, "sample")} won't play unless you tick “Re-save as a standard WAV” for ${it(unticked)}.` });
	if (stuck) out.push({ tone: "bad", text: `${plural(stuck, "sample")} won't play, and this page can't fix ${it(stuck)}: see Problems.` });
	if (missing) out.push({ tone: "bad", text: `${plural(missing, "sample")} ${missing === 1 ? "is" : "are"} missing: see Problems.` });
	if (before > AUDIO_RAM) out.push({ tone: "bad", text: "The samples are bigger than the Deluge's sample memory, so long samples playing at once may cut out." });
	const change = sizeChange(before, after);
	if (change === "smaller")
		out.push({
			tone: "plain",
			text: `The samples shrink from ${size(before)} to about ${size(after)} (${Math.round((1 - after / before) * 100)}% smaller), so they load faster and leave more memory free.`,
		});
	if (change === "bigger")
		out.push({
			tone: "plain",
			text: `The samples grow from ${size(before)} to about ${size(after)} (${Math.round((after / before - 1) * 100)}% bigger): they take more memory, but the Deluge plays them with less work.`,
		});
	const open = openAdvice(state);
	if (open.length) {
		const top = open.slice(0, 3).map((g) => g.title.toLowerCase());
		out.push({ tone: "plain", text: `On the Deluge: ${plural(open.length, "setting")} to look at below. The heaviest: ${joinAnd(top)}.` });
	}
	return out;
}

function action({ summary, onDevice, made }: PageState): string | null {
	if (made.current === "zip") return "Go to the download";
	if (made.current === "write") return "See what was written";
	if (!summary.ticked.length) return null;
	if (onDevice) return made.writes.length ? "Write a new version…" : "Write to the Deluge…";
	return made.zip ? "Make the zip again" : "Make the optimized zip";
}

// Each later rule wins: a replace option changes what the plain note says, and a write that replaced originals stops
// step 3 whatever else holds.
function applyNote({ summary, replace, nextSong, onDevice, made }: PageState): string {
	if (made.originalsReplaced) return "That write replaced originals on the card, so what this page read is out of date. Check the song again (step 1) before you make another version.";
	const n = summary.ticked.length;
	const next = `“${songTitle(nextSong)}”`;
	const ticked = `${plural(n, "fix", "fixes")} ticked.`;
	const writeCurrent = made.current === "write";
	if (n && (replace.replaceSong || replace.replaceSamples) && !writeCurrent)
		return `${ticked} ${onDevice ? "Writing replaces" : "The zip's files replace, once copied to the card,"} ${joinAnd(
			[replace.replaceSong && `the song ${next}`, replace.replaceSamples && "the original samples it converts"].filter((x) => x !== false),
		)}. Experimental: back up your card first.`;
	if (onDevice) {
		if (!n) return "No fixes are ticked, so there's nothing to write.";
		if (writeCurrent) return `“${made.writes.at(-1)}” on the card already has exactly these fixes. Change a fix to write a different version.`;
		return `${ticked} Writing puts a new song, ${next}, and the converted samples on the Deluge's card, next to the originals. Nothing on the card is replaced.`;
	}
	return n
		? `${ticked} You get a zip with a new song, ${next}, and the samples it uses. Your original song stays as it is.`
		: "No fixes are ticked. You can still make the zip: it packs the song and its samples together.";
}

function replaceWarnings({ replace, replaceEffects, onDevice }: PageState): string[] {
	const warn: string[] = [];
	if (replace.replaceSamples) {
		const { resampled, soundChanged, otherSongs } = replaceEffects;
		warn.push("Every song, kit and synth that uses a replaced sample gets the converted one.");
		if (resampled.length)
			warn.push(
				`${plural(resampled.length, "sample")} also ${resampled.length === 1 ? "gets" : "get"} a new sample rate: everywhere but in this song, ${resampled.length === 1 ? "its" : "their"} start, end and loop points will be off.${
					replace.replaceSong ? "" : " That includes your original song: replace it too, or use the new one."
				}`,
			);
		if (soundChanged.length)
			warn.push(
				`${plural(soundChanged.length, "ticked fix", "ticked fixes")} change${soundChanged.length === 1 ? "s" : ""} the sound, for everything that uses ${soundChanged.length === 1 ? "that sample" : "those samples"}.`,
			);
		if (otherSongs?.length) warn.push(`Other songs that use them: ${joinAnd(otherSongs.map(songTitle))}.`);
		else if (onDevice && !otherSongs) warn.push("“Check the other songs” above shows which other songs use them.");
	}
	if (replace.replaceSong && onDevice) warn.push("Load another song on the Deluge before you write: replacing the song that's loaded can confuse it.");
	return warn;
}

function leftOver({ summary }: PageState): string {
	const { missing, stuck, unticked } = summary.left;
	const parts: string[] = [];
	if (missing) parts.push(`${plural(missing, "sample")} missing`);
	if (stuck + unticked) parts.push(`${plural(stuck + unticked, "sample")} the Deluge can't play`);
	const n = missing + stuck + unticked;
	return parts.length ? `Still to sort out on the Deluge: ${joinAnd(parts)} (see Problems above). ${n === 1 ? "That sound stays" : "Those sounds stay"} silent until then.` : "";
}
