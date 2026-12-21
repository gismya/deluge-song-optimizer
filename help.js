// help.html: lists every check straight from the rules table, so the help can't drift from what the page does.

import { RULES } from "./lib/rules.js";

const KINDS = [
	{
		kind: "error",
		title: "Problems",
		intro: "Samples that won't play. The report lists these first.",
	},
	{
		kind: "fix",
		title: "Sample fixes",
		intro:
			"Changes the page makes to the samples, each a box you can tick or untick. Converted samples get new names next to the originals, and the song is saved as a new song that points at them, so nothing you have is overwritten.",
	},
	{
		kind: "advice",
		title: "Settings to look at on the Deluge",
		intro: "Things the page can't change, but you can, in the song on the Deluge. The report names the sounds each one applies to.",
	},
];

function h(tag, props = {}, ...children) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) if (v != null) k === "class" ? (el.className = v) : el.setAttribute(k, v);
	for (const c of children.flat()) if (c != null) el.append(c);
	return el;
}

const box = h("input", { type: "checkbox", id: "show-cites" });
box.addEventListener("change", () => document.body.classList.toggle("show-cites", box.checked));

document.getElementById("checks").replaceChildren(
	...KINDS.flatMap(({ kind, title, intro }) => {
		const rules = RULES.filter((r) => r.kind === kind);
		return [
			h("h3", {}, `${title} (${rules.length})`),
			h("p", {}, intro),
			h(
				"ul",
				{ class: "findings" },
				rules.map((r) =>
					h(
						"li",
						{ class: kind === "error" ? "error" : kind === "advice" ? "advice" : null, id: r.id },
						h("div", { class: "title" }, r.title),
						h("p", {}, h("b", {}, "Shows up when: "), r.when),
						r.why ? h("p", { class: "muted" }, r.why) : null,
						h("div", { class: "cite" }, `Firmware: ${r.cite}`),
					),
				),
			),
		];
	}),
	h("p", { class: "cite-toggle" }, box, h("label", { for: "show-cites" }, "Show where each check comes from in the Deluge firmware")),
);
