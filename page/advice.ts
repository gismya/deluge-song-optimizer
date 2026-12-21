// Step 2's settings to look at on the Deluge: the advice cards (one per check, its cases with their voice counts),
// the "Learn more" links, and "Check it on the Deluge".

import { estimateVoices, soundRecords } from "../lib/load.ts";
import { plural } from "../lib/words.ts";
import type { AdviceFinding, AdviceItem, LearnMore } from "../lib/types.ts";
import { $, h } from "./dom.ts";
import { checked, state, words } from "./state.ts";

// What the analysis knows about a finding's sound (lib/load.ts soundRecords), or null.
const recordOf = (f: AdviceFinding) => (f.sound != null && soundRecords(checked().analysis)[f.sound]) || null;

// How many voices each sound plays, estimated from the song's notes (lib/load.ts). It matched the Deluge's own count on
// real songs; what one voice costs varies too much by sound to rank by it yet, so the page shows counts, not labels.
const voices = () => (state.session ? estimateVoices(state.session.analysis) : null);
const voiceCount = (v: number): string => (v >= 10 ? String(Math.round(v)) : String(Math.round(v * 10) / 10));
function voicesOf(f: AdviceFinding): string | null {
	// a sound that doesn't play is left out of the cards (report.ts); no count without a tempo or a voice (avg and peak
	// are null together)
	const s = recordOf(f);
	if (!s?.plays || !s.peak || s.avg == null) return null;
	const arp = s.arp ? " + arpeggiator notes" : "";
	const v = (n: number) => `${n} ${n === 1 ? "voice" : "voices"}`;
	if (s.avg < 0.95) return `now and then, up to ${v(s.peak)}${arp}`;
	if (Math.round(s.avg) >= s.peak) return `${v(s.peak)} all the time${arp}`;
	return `about ${voiceCount(s.avg)}, up to ${v(s.peak)}${arp}`;
}

// A Deluge Community docs page with more on a card (rules.ts `learnMore`), opened in a new tab.
export const learnMore = (l: LearnMore | null) =>
	l ? h("p", { class: "learn-more" }, h("a", { href: l.url, target: "_blank", rel: "noopener" }, `Learn more: ${l.label}`), h("span", { class: "visually-hidden" }, " (opens in a new tab)")) : null;

const SHOW_CASES = 8; // a longer list folds the rest into "and N more"

export function renderAdvice(): void {
	const advice = $("advice");
	if (!advice) return;
	// one group per setting, heaviest first: what the ticked fixes take care of is solved and goes last
	const groups = checked().summary().advice;
	const open = (state.adviceOpen ??= new Set(groups.filter((g) => !g.solved).slice(0, 2).map((g) => g.rule)));
	const intro = $("advice-intro");
	if (intro) intro.textContent = words().adviceIntro;
	// the ticked fix that takes care of it, by its title (rules.ts solvedBy, report.ts solvedByFix)
	const solvedTag = (fixes: (string | null)[]) => {
		const titles = [...new Set(fixes)];
		return h("span", { class: "tag saves" }, titles.length === 1 ? `taken care of by the ticked “${titles[0]}” fix` : "taken care of by the ticked fixes");
	};
	const caseItem = ({ finding: f, solvedByFix, stillStereo }: AdviceItem) =>
		h(
			"li",
			{ class: solvedByFix ? "solved" : null },
			h("span", { class: "subject" }, f.subject),
			f.detail ? h("span", { class: "muted" }, `: ${f.detail}`) : null,
			voicesOf(f) ? h("span", { class: "muted" }, ` · ${voicesOf(f)}`) : null,
			stillStereo ? h("span", { class: "muted" }, " (stereo sample: twice the work again, see the stereo fixes above)") : null,
			solvedByFix ? [" ", solvedTag([solvedByFix])] : null,
		);
	const names = (cases: AdviceItem[]) => {
		const a = [...new Set(cases.map((i) => i.finding.subject))];
		return a.length <= 3 ? a.join(", ") : `${a.slice(0, 2).join(", ")} and ${a.length - 2} more`;
	};
	advice.replaceChildren(
		h(
			"ul",
			{ class: "settings" },
			groups.map((g) => {
				const allSolved = g.solved;
				const cases = g.items.filter((i) => i.finding.subject);
				const shown = cases.length > SHOW_CASES ? cases.slice(0, SHOW_CASES - 2) : cases;
				const rest = cases.slice(shown.length);
				const details = h(
					"details",
					{ open: !allSolved && open.has(g.rule) },
					h(
						"summary",
						{},
						h("span", { class: "name" }, g.title),
						cases.length > 1 ? h("span", { class: "count" }, ` (${cases.length})`) : null,
						allSolved ? [" ", solvedTag(g.items.map((i) => i.solvedByFix))] : h("span", { class: "gist" }, cases.length ? ` — ${names(cases)}` : ` — ${g.gist}`),
					),
					allSolved
						? null
						: [
								h("p", {}, cases.length ? g.why : g.items.map((i) => i.finding.message).join(" ")),
								cases.length
									? h(
											"ul",
											{ class: "cases" },
											shown.map(caseItem),
											rest.length
												? h("li", {}, h("details", {}, h("summary", {}, `and ${rest.length} more`), h("ul", { class: "cases" }, rest.map(caseItem))))
												: null,
										)
									: null,
								g.silent ? h("p", { class: "muted" }, `Left out: ${plural(g.silent, "sound")} that no clip plays (no notes, or only in muted rows).`) : null,
								learnMore(g.learnMore),
							],
				);
				details.addEventListener("toggle", () => (details.open ? open.add(g.rule) : open.delete(g.rule)));
				return h("li", { class: `advice${allSolved ? " solved" : ""}` }, details);
			}),
		),
	);
}

// The Deluge's own views measure the song while it plays; this page only reads the file. VOICE USAGE is in 1.3 and
// later (gui/menu_item/cpu/voice_usage.h, #5005). HIGH CPU INDICATOR (#1765) came in 1.1, but release 1.2 took it out
// of the DEFAULTS menu (d25572145e, on release/1.2 only; the 1.2 changelog calls it removed); 1.3 and main list it.
export function measureOnDeluge(): HTMLElement {
	const busiest = voices()?.busiest;
	return h(
		"details",
		{ class: "notes" },
		h("summary", {}, "Check it on the Deluge"),
		h("p", {}, "The Deluge shows how hard it works while the song plays. Try the song you have now, then the lighter one:"),
		h(
			"ol",
			{ class: "next-steps" },
			h("li", {}, "In ", h("b", {}, "SETTINGS › DEFAULTS"), ", turn ", h("b", {}, "HIGH CPU INDICATOR"), " on. The PLAY button then blinks whenever the Deluge cuts a note short to keep up."),
			h(
				"li",
				{},
				"Play the busiest part of the song and open ",
				h("b", {}, "SETTINGS › VOICE USAGE"),
				". ",
				h("b", {}, "MAX"),
				" is the most voices that played at once since you opened it (",
				h("a", { href: "https://delugecommunity.com/guidebook/07-synthesizers/09-deluge-voices/#checking-voice-usage", target: "_blank", rel: "noopener" }, "how to read it"),
				").",
				busiest?.avg
					? ` From its notes, this song's busiest section plays about ${voiceCount(busiest.avg)} voices at a time, so expect a number near that.`
					: null,
			),
		),
		h(
			"p",
			{ class: "muted" },
			"The sample fixes make each voice cheaper, so the voice count may not change: what should stop is the blinking. The Deluge settings in step 2 lower the count itself. Both need firmware 1.3 or later: 1.2 doesn't have Voice usage, and leaves High CPU indicator out of its menu.",
		),
	);
}
