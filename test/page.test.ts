// The page's element map (app.ts PageElements) against index.html: an element the page takes to be there is there, and
// one it takes to be the report's (`| null`, made by renderReport) isn't in the HTML.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("index.html has every element app.ts's PageElements says it has, and none of the report's", () => {
	const html = new Set([...read("index.html").matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
	const app = read("app.ts");
	const map = app.slice(app.indexOf("interface PageElements {"), app.indexOf("\n}\n", app.indexOf("interface PageElements {")));
	const entries = [...map.matchAll(/^\t"?([\w-]+)"?: ([^;]+);$/gm)].map((m) => ({ id: m[1] ?? "", nullable: /\|\s*null/.test(m[2] ?? "") }));
	assert.ok(entries.length > 50, `read ${entries.length} entries`);
	const missing = entries.filter((e) => !e.nullable && !html.has(e.id)).map((e) => e.id);
	assert.deepEqual(missing, [], "taken to be in index.html, but not there");
	const made = entries.filter((e) => e.nullable).map((e) => e.id);
	assert.deepEqual(made.filter((id) => html.has(id)), [], "in index.html, but typed as the report's (| null)");
	assert.deepEqual(made.sort(), ["advice", "advice-intro", "fixes", "others-result", "sample-table", "verdict"]);
});
