// help.html: lists every check straight from the rules table, so the help can't drift from what the page does.

import { citeParts, FIRMWARE_COMMIT, FIRMWARE_REPO, FIRMWARE_TREE } from "./lib/firmware.ts";
import { RULES } from "./lib/rules.ts";
import type { Rule, RuleKind } from "./lib/types.ts";

const KINDS: { kind: RuleKind; title: string }[] = [
	{ kind: "error", title: "Problems" },
	{ kind: "fix", title: "Sample fixes" },
	{ kind: "advice", title: "Settings on the Deluge" },
];

type Child = Node | string | null;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string | null | undefined> = {}, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) if (v != null) k === "class" ? (el.className = v) : el.setAttribute(k, v);
	for (const c of children.flat()) if (c != null) el.append(c);
	return el;
}

// The page's own elements (help.html has them).
const byId = (id: string): HTMLElement => {
	const el = document.getElementById(id);
	if (!el) throw new Error(`help.html has no #${id}`);
	return el;
};

const check = (r: Rule) =>
	h(
		"li",
		{ id: r.id },
		h(
			"details",
			{},
			h(
				"summary",
				{},
				h("span", { class: `name${r.kind === "error" ? " bad" : ""}` }, r.title),
				h("span", { class: "gist" }, ` — ${r.gist}`),
				r.ticked != null ? h("span", { class: `tag${r.ticked ? " saves" : ""}` }, r.ticked ? "ticked" : "not ticked") : null,
			),
			h("p", {}, h("b", {}, "Shows up when: "), r.when),
			r.why ? h("p", {}, r.why) : null,
			r.learnMore ? h("p", { class: "learn-more" }, h("a", { href: r.learnMore.url, target: "_blank", rel: "noopener" }, `Learn more: ${r.learnMore.label}`)) : null,
			h(
				"div",
				{ class: "cite" },
				"Firmware: ",
				citeParts(r.cite).map((p) => (typeof p === "string" ? p : h("a", { href: p.url, target: "_blank", rel: "noopener" }, p.text))),
			),
		),
	);

byId("checks").replaceChildren(
	...KINDS.flatMap(({ kind, title }) => {
		const rules = RULES.filter((r) => r.kind === kind);
		return [h("h3", {}, `${title} (${rules.length})`), h("ul", { class: "checks" }, rules.map(check))];
	}),
);

// Open the check a link points at (help.html#A-reverb).
const target = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1)))?.querySelector("details") : null;
if (target) target.open = true;

const box = h("input", { type: "checkbox", id: "show-cites" });
box.addEventListener("change", () => document.body.classList.toggle("show-cites", box.checked));
byId("cite-toggle-slot").replaceChildren(
	box,
	h("label", { for: "show-cites" }, "Show where each check comes from in the firmware"),
	h("span", {}, "(line numbers: ", h("a", { href: FIRMWARE_TREE, target: "_blank", rel: "noopener" }, `${FIRMWARE_REPO} at ${FIRMWARE_COMMIT.slice(0, 7)}`), ")"),
);
