// Step 2's pad grid: the song's samples, largest first, as rows of 16 pads, lit up to the size a sample comes out at
// with the ticked fixes and dim for what they save. Eight rows show at a time, as on the Deluge, with arrows to scroll
// through the rest and a checkbox to leave out the samples with no fixes. hueOf() gives a sample's colour, which its fix
// box has too.

import { base, size } from "../lib/words.ts";
import type { AnalysisFile } from "../lib/types.ts";
import { $, h, reducedMotion } from "./dom.ts";
import { checked, state } from "./state.ts";

const PADS = 16;
const ROWS = 8; // as many as style.css has colours (hue-1 to hue-8)

/** Every sample, largest first, those of them with fixes, and the ones the grid lists: all, or only those with fixes. */
function samples(): { all: AnalysisFile[]; fixable: AnalysisFile[]; listed: AnalysisFile[] } {
	const session = checked();
	const all = [...session.analysis.files.values()].sort((x, y) => y.size - x.size);
	const withFixes = new Set(session.fixes.map((f) => f.file));
	const fixable = all.filter((f) => withFixes.has(f.path));
	return { all, fixable, listed: state.padsFixable && fixable.length ? fixable : all };
}

/** The class with a sample's colour: its row's in the grid. The colours repeat on each page. */
export const hueOf = (path: string): string => `hue-${(samples().listed.findIndex((f) => f.path === path) % ROWS) + 1}`;

/** Bring a sample's fix box into view, with the focus on its first fix that can be changed. */
function goToFixes(path: string): void {
	const box = document.querySelector(`.fix-group[data-file="${CSS.escape(path)}"]`);
	box?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "center" });
	box?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus({ preventScroll: true });
}

export function renderPads(): void {
	const el = $("pads");
	if (!el) return;
	const session = checked();
	const { all, fixable, listed } = samples();
	el.hidden = !all.length;
	// one scale for every page, filtered or not, so a pad always stands for the same size
	const max = Math.max(1, ...all.flatMap((f) => [f.size, session.sizeOf(f.path)]));
	const padsFor = (bytes: number) => Math.max(1, Math.round((bytes / max) * PADS));
	const cells = (lit: number, was: number) =>
		h(
			"span",
			{ class: "pads-cells", "aria-hidden": "true" },
			Array.from({ length: PADS }, (_, i) => h("i", { class: `pad${i < lit ? " lit" : i < was ? " dim" : ""}` })),
		);
	const row = (f: AnalysisFile, i: number) => {
		const after = session.sizeOf(f.path);
		const [sizeNow, sizeAfter] = [size(f.size), size(after)];
		const content = [
			h("span", { class: "pads-name", title: f.path }, base(f.path)), // a long name is cut short
			cells(padsFor(after), padsFor(f.size)),
			h("span", { class: "pads-size" }, sizeNow === sizeAfter ? sizeNow : `${sizeNow} → ${sizeAfter}`),
		];
		const cls = `pads-row hue-${i + 1}`;
		return fixable.includes(f) ? h("button", { type: "button", class: cls, onclick: () => goToFixes(f.path) }, content) : h("div", { class: cls }, content);
	};
	const start = state.padPage * ROWS;
	const shown = listed.slice(start, start + ROWS);
	const paged = listed.length > ROWS;
	// the last page is as tall as the others, so the arrows stay where they are
	const unused = paged ? Array.from({ length: ROWS - shown.length }, () => h("div", { class: "pads-row", "aria-hidden": "true" }, h("span", { class: "pads-name" }, "\u00a0"), cells(0, 0))) : [];
	const key = (cls: string, text: string) => h("span", {}, h("i", { class: `pad ${cls}` }), text);
	el.replaceChildren(
		h("p", { class: "pads-key" }, h("b", {}, "Samples by size"), key("lit", "after the ticked fixes"), key("dim", "saved")),
		// nothing to leave out when every sample has fixes, or none has
		...(fixable.length && fixable.length < all.length ? [filter(fixable.length, all.length)] : []),
		h("div", { class: "pads-rows" }, shown.map(row), unused),
		...(paged ? [scroller(listed.length)] : []),
	);
}

/** The checkbox that leaves out the samples with no fixes. */
function filter(fixable: number, all: number): HTMLLabelElement {
	const change = (ev: { currentTarget: HTMLInputElement }) => {
		state.padsFixable = ev.currentTarget.checked;
		state.padPage = 0;
		renderPads();
		// the rows' colours have moved: the fix boxes follow
		for (const box of document.querySelectorAll<HTMLElement>(".fix-group")) box.className = `fix-group ${hueOf(box.dataset.file ?? "")}`;
		$("pads")?.querySelector<HTMLInputElement>(".pads-filter input")?.focus({ preventScroll: true }); // the checkbox is new
	};
	return h("label", { class: "pads-filter" }, h("input", { type: "checkbox", checked: state.padsFixable, onchange: change }), `Only samples with fixes (${fixable} of ${all})`);
}

/** The arrows beside the grid, a page of rows each way, and which samples show. */
function scroller(total: number): HTMLElement {
	const range = (page: number) => {
		const [from, to] = [page * ROWS + 1, Math.min(total, (page + 1) * ROWS)];
		return from === to ? `${from}` : `${from}–${to}`;
	};
	const arrow = (by: -1 | 1, sign: string) => {
		const page = state.padPage + by;
		const there = page >= 0 && page * ROWS < total;
		const name = there ? `Show samples ${range(page)} of ${total}` : by < 0 ? "No larger samples" : "No smaller samples";
		const go = () => {
			state.padPage = page;
			renderPads();
			// the arrows are new: the focus goes back to the one pressed, or to the other at either end
			const arrows = [...($("pads")?.querySelectorAll<HTMLButtonElement>(".pads-scroll button") ?? [])];
			(by < 0 ? arrows : arrows.reverse()).find((b) => !b.disabled)?.focus({ preventScroll: true });
		};
		return h("button", { type: "button", "aria-label": name, disabled: !there, onclick: go }, sign);
	};
	return h("div", { class: "pads-scroll" }, arrow(-1, "↑"), h("span", {}, `${range(state.padPage)} `, h("br"), `of ${total}`), arrow(1, "↓"));
}
