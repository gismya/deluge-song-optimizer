// The page's element map (page/dom.ts PageElements) against index.html: an element the page takes to be there is there,
// and one it takes to be the report's (`| null`, made by renderReport) isn't in the HTML. And the page's and lib/'s
// modules import each other without a cycle, and lib/ imports none of the page's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("index.html has every element page/dom.ts's PageElements says it has, and none of the report's", () => {
	const html = new Set([...read("index.html").matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
	const app = read("page/dom.ts");
	const map = app.slice(app.indexOf("interface PageElements {"), app.indexOf("\n}\n", app.indexOf("interface PageElements {")));
	const entries = [...map.matchAll(/^\t"?([\w-]+)"?: ([^;]+);$/gm)].map((m) => ({ id: m[1] ?? "", nullable: /\|\s*null/.test(m[2] ?? "") }));
	assert.ok(entries.length > 50, `read ${entries.length} entries`);
	const missing = entries.filter((e) => !e.nullable && !html.has(e.id)).map((e) => e.id);
	assert.deepEqual(missing, [], "taken to be in index.html, but not there");
	const made = entries.filter((e) => e.nullable).map((e) => e.id);
	assert.deepEqual(
		made.filter((id) => html.has(id)),
		[],
		"in index.html, but typed as the report's (| null)",
	);
	assert.deepEqual(made.sort(), ["advice", "advice-intro", "fixes", "others-result", "pads", "sample-size", "sample-table", "verdict"]);
});

test("the page's and lib/'s modules import each other without a cycle, and lib/ imports none of the page's", () => {
	const files = [
		"app.ts",
		"help.ts",
		...["page", "lib"].flatMap((dir) =>
			readdirSync(new URL(`../${dir}`, import.meta.url))
				.filter((f) => f.endsWith(".ts"))
				.map((f) => `${dir}/${f}`),
		),
	];
	// what each file imports, static or dynamic (a literal path), as a path from the repo root
	const imports = new Map(
		files.map((f) => {
			const dir = f.slice(0, f.lastIndexOf("/") + 1);
			const specs = [...read(f).matchAll(/^(?:import|export)\b[^;]*?from "(\.[^"]+)"|^import "(\.[^"]+)"|\bimport\("(\.[^"]+)"\)/gm)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
			return [f, specs.map((s) => new URL(s, `file:///${dir}`).pathname.slice(1))];
		}),
	);
	assert.ok((imports.get("page/main.ts") ?? []).length > 5, "read page/main.ts's imports");
	assert.ok((imports.get("app.ts") ?? []).includes("page/main.ts"), "app.ts loads page/main.ts");
	assert.ok((imports.get("lib/session.ts") ?? []).length > 3, "read lib/session.ts's imports");
	for (const [f, deps] of imports)
		if (f.startsWith("lib/"))
			assert.deepEqual(
				deps.filter((d) => !d.startsWith("lib/")),
				[],
				`${f} imports outside lib/`,
			);
	// depth-first over every file, lib/'s too (type imports included): a file met again while it's still on the path is
	// a cycle
	const done = new Set<string>();
	const visit = (f: string, path: string[]): void => {
		if (path.includes(f)) assert.fail(`import cycle: ${[...path.slice(path.indexOf(f)), f].join(" -> ")}`);
		if (done.has(f)) return;
		for (const d of imports.get(f) ?? []) visit(d, [...path, f]);
		done.add(f);
	};
	for (const f of files) visit(f, []);
	assert.ok(done.has("page/write.ts") && done.has("lib/types.ts"));
});
