// Builds the site into a folder of static files: tsc compiles the page (app.ts and page/, help.ts and the lib/ modules
// they import), then the files the page loads as they are are copied next to them.
//
//   node tools/build_site.ts         dist/: what's deployed (npx wrangler deploy serves it)
//   node tools/build_site.ts --dev   dist-dev/: the same plus the fake Deluge behind ?fake-deluge= (docs/development.md)
//
// The folder is emptied first, so nothing stale ships.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The files the page loads that aren't compiled: the pages, the style sheet, its fonts, the images and Cloudflare's headers file. */
const STATIC = ["index.html", "help.html", "style.css", "fonts", "images", "_headers"];

const dev = process.argv.includes("--dev");
const root = fileURLToPath(new URL("..", import.meta.url));
const out = `${root}${dev ? "dist-dev" : "dist"}`;
const tsc = `${root}node_modules/typescript/bin/tsc`;

rmSync(out, { recursive: true, force: true });
execFileSync(process.execPath, [tsc, "-p", `${root}${dev ? "tsconfig.dev.json" : "tsconfig.build.json"}`], { stdio: "inherit" });
for (const f of STATIC) {
	if (!existsSync(`${root}${f}`)) throw new Error(`${f} is missing`);
	cpSync(`${root}${f}`, `${out}/${f}`, { recursive: true });
}
console.log(`${out}: built${dev ? " (dev: with the fake Deluge)" : ""}`);
