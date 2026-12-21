// Builds a test song package from the fixtures: the firmware-saved kit_song.XML with generated WAVs, and (with
// extras) the example song DEMO from lib/example.ts, which trips nearly every check.
//
//   node tools/make_test_package.ts OUT.zip [--small]

import { readFileSync, writeFileSync } from "node:fs";
import { writeZip } from "../lib/zip.ts";
import { exampleFiles } from "../lib/example.ts";
import { makeWav, chunk, smplBody, stereoNoise, Rng } from "../test/helpers.ts";
import type { Frame } from "../test/helpers.ts";

const D = "SAMPLES/MONOTEST";

function monoNoise(seed: number, n: number): Frame[] {
	const rng = new Rng(seed);
	return Array.from({ length: n }, () => [rng.next(-20000, 20000)]);
}

export function buildTestPackage({ longFrames = 6000640, extras = false } = {}) {
	const song = readFileSync(new URL("../test/fixtures/kit_song.XML", import.meta.url));
	const files = [
		{ name: "SONGS/KITSONG.XML", data: new Uint8Array(song) },
		// KICK: stereo with identical channels (dual mono)
		{ name: `${D}/KICK.WAV`, data: makeWav({ frames: stereoNoise(14, 20011).map((f) => [f[0], f[0]]) }) },
		// SHARED: real stereo
		{ name: `${D}/SHARED.WAV`, data: makeWav({ frames: stereoNoise(15, 20011) }) },
		// ST16: 16-bit stereo, but with a WAVE_FORMAT_EXTENSIBLE header (silent on the Deluge), junk and smpl before data
		{
			name: `${D}/ST16.WAV`,
			data: makeWav({
				frames: stereoNoise(1, 30011),
				tag: 0xfffe,
				subFormat: 1,
				before: [chunk("junk", new Uint8Array(5)), chunk("smpl", smplBody({ unity: 60, fraction: 0x40000000, loops: [[1000, 20000]] }))],
			}),
		},
		// ST24R: 24-bit 48 kHz stereo, right channel near-silent (AUTO picks LEFT), as in the mono milestone's fixtures
		{
			name: `${D}/ST24R.WAV`,
			data: makeWav({
				frames: (() => {
					const rng = new Rng(2);
					return Array.from({ length: 25013 }, () => [rng.next(-8000000, 8000000), rng.next(-2, 2)]);
				})(),
				bits: 24,
				rate: 48000,
			}),
		},
		// LONG: 16-bit mono 44.1 kHz, nothing to fix
		{ name: `${D}/LONG.WAV`, data: makeWav({ frames: monoNoise(16, longFrames) }) },
	];
	if (extras) files.push(...exampleFiles());
	return files;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const out = process.argv[2];
	if (!out) {
		console.error("usage: node tools/make_test_package.ts OUT.zip [--small]");
		process.exit(2);
	}
	const small = process.argv.includes("--small");
	const files = buildTestPackage({ longFrames: small ? 200000 : 6000640, extras: true });
	writeFileSync(out, writeZip(files));
	console.log(`${out}: ${files.length} files`);
}
