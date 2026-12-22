// Step 2, the report: its sections (renderReport), the verdict at the top, the fix boxes with their checkboxes, the
// problems, "Why these fixes help" and "Check the other songs". choiceChanged() redraws what a change of fixes moves.

import { otherSongUsers } from "../lib/analyze.ts";
import { fileSizeText } from "../lib/verdict.ts";
import { base, joinAnd, plural, size } from "../lib/words.ts";
import type { AnalysisFile, DevicePackage, Finding, FixFinding, Saving } from "../lib/types.ts";
import { $, goTo, h, messageOf } from "./dom.ts";
import type { Child } from "./dom.ts";
import { phaseMeter, rateOf, secs, transferText } from "./transfer.ts";
import { checked, currentResult, opened, state, words } from "./state.ts";
import { learnMore, measureOnDeluge, renderAdvice } from "./advice.ts";
import { hueOf, renderPads } from "./pads.ts";
import { renderSampleSize, renderSampleTable, samplesDetails } from "./samples.ts";
import { renderApply } from "./apply.ts";

/** Everything that depends on the choice of fixes, redrawn after a change. */
export function choiceChanged(): void {
	$("apply-status").textContent = "";
	renderVerdict();
	renderPads();
	renderAdvice();
	renderSampleSize();
	renderSampleTable();
	renderApply();
}

export function renderReport(): void {
	const pkg = opened();
	const session = checked();
	const { errors, advice } = session.summary();
	const fixes = session.fixes;
	const text = words();
	const part = (title: string, ...children: Child[]) => h("div", { class: "part" }, h("h3", {}, title), children);
	$("report").replaceChildren(
		h("div", { id: "verdict" }),
		h("div", { id: "pads", class: "pads" }),
		...(errors.length ? [part("Problems", findingList(errors))] : []),
		part(
			"Make the samples lighter",
			h("p", { class: "muted" }, text.fixesIntro),
			fixes.length ? [h("fieldset", { id: "fixes", class: "plain" }, h("legend", { class: "visually-hidden" }, "Fixes"), fixGroups(fixes)), whyDetails(fixes)] : null,
			pkg.device ? otherSongsOffer(pkg) : null,
		),
		part("Settings to look at on the Deluge", advice.length ? [h("p", { class: "muted", id: "advice-intro" }), h("div", { id: "advice" })] : h("p", { class: "muted" }, text.adviceIntro)),
		h("div", { class: "part" }, samplesDetails()),
	);
	$("measure").replaceChildren(measureOnDeluge());
	renderVerdict();
	renderPads();
	renderAdvice();
}

export function renderVerdict(): void {
	const verdict = $("verdict");
	if (!verdict) return;
	const pkg = opened();
	const { headline, bullets, action } = words().verdict;
	const latest = currentResult();
	const go = () => {
		goTo("step-apply");
		if (!latest) (pkg.device ? $("write-device") : $("apply")).click();
	};
	verdict.replaceChildren(
		h(
			"div",
			{ class: "verdict" },
			h("p", { class: "headline" }, headline),
			bullets.length
				? h(
						"ul",
						{},
						bullets.map((b) => h("li", { class: b.tone === "plain" ? null : b.tone }, b.text)),
					)
				: null,
			action ? h("div", { class: "row" }, h("button", { type: "button", class: "primary", onclick: go, disabled: state.busy }, action)) : null,
		),
	);
}

const SAVES: Record<Saving, string> = { CPU: "CPU", RAM: "memory", SD: "SD card reads" };
const SAVINGS: Saving[] = ["CPU", "RAM", "SD"]; // SAVES's keys, in its order
const fixOrder = (f: FixFinding) => (f.restores ? 0 : f.defaultOn ? 1 : 2);

/** The fixes, one box per sample, each fix a checkbox with a short label. */
function fixGroups(fixes: readonly FixFinding[]): HTMLFieldSetElement[] {
	const session = checked();
	const byFile = new Map<string, FixFinding[]>();
	for (const f of fixes) {
		const list = byFile.get(f.file);
		if (list) list.push(f);
		else byFile.set(f.file, [f]);
	}
	const fixesOf = (path: string) => byFile.get(path) ?? [];
	// a fix's file is one of the analysis's
	const files = [...byFile.keys()].flatMap((p) => session.analysis.files.get(p) ?? []);
	const gain = (f: AnalysisFile) => f.size - session.sizeOf(f.path);
	files.sort((x, y) => Number(fixesOf(y.path).some((f) => f.restores)) - Number(fixesOf(x.path).some((f) => f.restores)) || gain(y) - gain(x));
	return files.map((file) => {
		const items = fixesOf(file.path).sort((x, y) => fixOrder(x) - fixOrder(y));
		const meta = h("div", { class: "group-meta" });
		const options = h("div", {});
		const render = (focusId?: string) => {
			const est = session.sizeOf(file.path);
			const ticked = new Set(items.filter((f) => session.isTicked(f.id)).flatMap((f) => f.saves));
			const saves = SAVINGS.filter((k) => ticked.has(k));
			const users = [...file.users];
			const sizeText = fileSizeText(
				file.size,
				est,
				items.some((f) => session.isTicked(f.id)),
			);
			meta.replaceChildren(
				h("span", {}, users.length ? `Used by ${users.length <= 3 ? joinAnd(users) : `${users.slice(0, 2).join(", ")} and ${users.length - 2} more`}` : ""),
				h("span", { class: "size-change" }, sizeText),
				// said only when it isn't the usual "CPU, memory and SD card reads"
				...(saves.length && saves.length < 3
					? [h("span", { class: "saves-line" }, `Saves ${joinAnd(saves.map((x) => SAVES[x]))}, not ${joinAnd(SAVINGS.filter((k) => !saves.includes(k)).map((x) => SAVES[x]))}`)]
					: []),
			);
			options.replaceChildren(...items.map((f) => fixOption(f, render)));
			if (focusId) options.querySelector<HTMLInputElement>(`[data-id="${CSS.escape(focusId)}"]`)?.focus();
		};
		render();
		return h("fieldset", { class: `fix-group ${hueOf(file.path)}`, "data-file": file.path }, h("legend", {}, base(file.path)), meta, options);
	});
}

function fixOption(f: FixFinding, rerender: (focusId?: string) => void): HTMLLabelElement {
	const session = checked();
	const implied = session.isImplied(f.id);
	const tags: HTMLSpanElement[] = [];
	if (f.restores) tags.push(h("span", { class: "tag restores" }, "makes it play"));
	if (f.changesSound) tags.push(h("span", { class: "tag sound" }, f.changesSound));
	return h(
		"label",
		{ class: "fix-option" },
		h("input", {
			type: "checkbox",
			"data-id": f.id,
			checked: session.isTicked(f.id),
			disabled: implied,
			onchange: (ev) => {
				session.tick(f.id, ev.currentTarget.checked);
				rerender(f.id);
				choiceChanged();
			},
		}),
		h("span", { class: "option-head" }, h("span", { class: "label" }, f.label ?? f.title), ...tags),
		implied ? h("span", { class: "detail" }, "Included: every fix above saves a standard WAV.") : null,
		f.message ? h("span", { class: "detail" }, f.message) : null,
	);
}

function whyDetails(fixes: readonly FixFinding[]): HTMLDetailsElement {
	const rules = [...new Map(fixes.map((f) => [f.rule, f])).values()].filter((f) => f.why);
	return h(
		"details",
		{ class: "why" },
		h("summary", {}, "Why these fixes help"),
		h(
			"dl",
			{},
			rules.flatMap((f) => [h("dt", {}, f.title), h("dd", {}, f.why)]),
		),
	);
}

function findingList(items: readonly Finding[], extra: (f: Finding) => Child = () => null, cls: (f: Finding) => string = () => ""): HTMLUListElement {
	return h(
		"ul",
		{ class: "findings" },
		items.map((f) =>
			h(
				"li",
				{ class: `${f.kind} ${cls(f)}`.trim() },
				h("div", { class: "title" }, f.title),
				cls(f) === "solved" ? null : h("div", {}, f.message),
				extra(f),
				cls(f) === "solved" ? null : learnMore(f.learnMore),
			),
		),
	);
}

// Which other songs on the card use these samples: it reads each other song whole, so the page asks first.
function otherSongsOffer(pkg: DevicePackage): HTMLElement | null {
	const current = checked();
	const others = pkg.songs.filter((s) => s !== current.analysis.songPath);
	if (!others.length) return null;
	const { shared } = current.summary();
	if (shared) {
		return h(
			"p",
			{ class: "muted", id: "others-result", tabindex: "-1" },
			shared.length ? "Other songs that use these samples are listed under Settings below. They aren't changed." : "No other song on the card uses these samples.",
		);
	}
	const bytes = others.reduce((n, s) => n + (pkg.get(s)?.size ?? 0), 0);
	const r = rateOf(pkg.stats);
	const note = h(
		"span",
		{ class: "muted" },
		`Other songs are never changed. To see which of them use these samples too, this reads ${plural(others.length, "song")} (${size(bytes)}${r ? `, ${secs(bytes / r)}` : ""}).`,
	);
	const btn = h(
		"button",
		{
			type: "button",
			onclick: async () => {
				btn.disabled = true;
				const s = checked();
				const start = pkg.stats.bytes;
				const meter = phaseMeter();
				meter.start(start);
				const stop = pkg.onBytes((st) => (note.textContent = `Reading the other songs: ${transferText(st.bytes - start, bytes, meter.rate(st.bytes))}`));
				try {
					const otherUsers = await otherSongUsers(pkg, s.analysis);
					if (state.session !== s) return; // another song was checked meanwhile
					s.setOtherUsers(otherUsers);
					renderReport();
					renderApply();
					$("others-result")?.focus();
				} catch (e) {
					console.error(e);
					note.textContent = `Couldn't read the other songs: ${messageOf(e)}`;
					btn.disabled = false;
				} finally {
					stop();
				}
			},
		},
		"Check the other songs",
	);
	return h("div", { class: "row" }, btn, note);
}
