// Builds a test song package from the fixtures: the firmware-saved kit_song.XML with generated WAVs, and (with
// extras) a hand-written DEMO song that hits every rule: AIFF, float, 96 kHz, a wavetable, a missing file, a
// collected-media reference, a raw '&' in a path, unison, drive, grain, a stretched audio clip.
//
//   node tools/make_test_package.js OUT.zip [--small]

import { readFileSync, writeFileSync } from "node:fs";
import { writeZip } from "../lib/zip.js";
import { makeWav, makeAiff, chunk, smplBody, stereoNoise, Rng } from "../test/helpers.js";

const D = "SAMPLES/MONOTEST";

function monoNoise(seed, n) {
	const rng = new Rng(seed);
	return Array.from({ length: n }, () => [rng.next(-20000, 20000)]);
}

const sine = (n, freq, rate, amp, ch = 1) =>
	Array.from({ length: n }, (_, i) => {
		const v = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / rate));
		return ch === 1 ? [v] : [v, v];
	});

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
	if (extras) files.push(...demoSong());
	return files;
}

function demoSong() {
	const loopFrames = 96000;
	const song = `<?xml version="1.0" encoding="UTF-8"?>
<song
	firmwareVersion="c1.3.0"
	earliestCompatibleFirmware="4.1.0-alpha">
	<instruments>
		<sound
			name="PAD & CO"
			polyphonic="poly"
			voicePriority="1"
			mode="subtractive"
			lpfMode="24dBDrive"
			modFXType="grain">
			<osc1
				type="sample"
				loopMode="2"
				fileName="SAMPLES/DEMO/Pad R&B.aif">
				<zone
					startSamplePos="4800"
					endSamplePos="43200"
					startLoopPos="9600"
					endLoopPos="38400" />
			</osc1>
			<osc2
				type="wavetable"
				fileName="SAMPLES/WAVETABLES/Saw.wav" />
			<unison num="4" detune="8" spread="0" />
			<defaultParams>
				<envelope1>
					<attack>0x80000000</attack>
					<release>0x40000000</release>
				</envelope1>
				<patchCables>
					<patchCable source="lfo1" destination="pitch" amount="0x08000000" />
				</patchCables>
			</defaultParams>
		</sound>
		<kit presetName="DEMO KIT">
			<soundSources>
				<sound>
					<name>HAT</name>
					<polyphonic>auto</polyphonic>
					<osc1>
						<type>sample</type>
						<fileName>SAMPLES/DEMO/Hat float.wav</fileName>
						<zone>
							<startSamplePos>0</startSamplePos>
							<endSamplePos>9999999</endSamplePos>
						</zone>
					</osc1>
				</sound>
				<sound name="CLAP" polyphonic="auto">
					<osc1 type="sample" fileName="SAMPLES/DEMO/Perc/Clap.wav">
						<zone startSamplePos="960" endSamplePos="48000" />
					</osc1>
				</sound>
${Array.from(
	{ length: 9 },
	(_, i) => `				<sound name="VOX_HOOK_D${i ? i + 1 : ""}" polyphonic="auto">
					<osc1 type="sample" fileName="SAMPLES/DEMO/Hat float.wav" timeStretchEnable="1">
						<zone startSamplePos="0" endSamplePos="9999999" />
					</osc1>
				</sound>
`,
).join("")}				<sound name="GONE" polyphonic="auto">
					<osc1 type="sample" fileName="SAMPLES/DEMO/Missing.wav">
						<zone startSamplePos="0" endSamplePos="9999999" />
					</osc1>
				</sound>
			</soundSources>
		</kit>
		<audioTrack name="LOOP" />
	</instruments>
	<sessionClips>
		<instrumentClip instrumentPresetName="DEMO KIT" length="384">
			<noteRows>
				<noteRow drumIndex="1">
					<soundParams>
						<patchCables>
							<patchCable source="envelope2" destination="pitch" amount="0x20000000" />
						</patchCables>
					</soundParams>
				</noteRow>
			</noteRows>
		</instrumentClip>
		<audioClip
			trackName="LOOP"
			filePath="SAMPLES/DEMO/Loop 48k.wav"
			startSamplePos="0"
			endSamplePos="${loopFrames}"
			pitchSpeedIndependent="1"
			length="768" />
	</sessionClips>
</song>
`;
	const rng = new Rng(21);
	const loop = Array.from({ length: loopFrames }, (_, i) => {
		const v = Math.round(12000 * Math.sin((2 * Math.PI * 220 * i) / 48000));
		return [v + rng.next(-3000, 3000), -v + rng.next(-3000, 3000)];
	});
	const clm = chunk("clm ", new TextEncoder().encode("<!>2048 01000000 wavetable"));
	return [
		{ name: "SONGS/DEMO.XML", data: new Uint8Array(Buffer.from(song, "latin1")) },
		{ name: "SAMPLES/DEMO/Pad R&B.aif", data: makeAiff({ frames: sine(48000, 330, 48000, 4000000, 2), bits: 24, rate: 48000 }) },
		{
			name: "SAMPLES/DEMO/Hat float.wav",
			data: makeWav({ frames: sine(8000, 7000, 44100, 1).map((f, i) => [f[0] * 0.3 * Math.exp(-i / 1500)]), bits: 32, tag: 3, float: true }),
		},
		{ name: "SONGS/DEMO/DEMO_Perc_Clap.wav", data: makeWav({ frames: monoNoise(22, 96000), rate: 96000 }) },
		{ name: "SAMPLES/WAVETABLES/Saw.wav", data: makeWav({ frames: Array.from({ length: 2048 * 4 }, (_, i) => [((i % 2048) - 1024) * 30]), rate: 48000, before: [clm] }) },
		{ name: "SAMPLES/DEMO/Loop 48k.wav", data: makeWav({ frames: loop, rate: 48000 }) },
	];
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const out = process.argv[2];
	if (!out) {
		console.error("usage: node tools/make_test_package.js OUT.zip [--small]");
		process.exit(2);
	}
	const small = process.argv.includes("--small");
	const files = buildTestPackage({ longFrames: small ? 200000 : 6000640, extras: true });
	writeFileSync(out, writeZip(files));
	console.log(`${out}: ${files.length} files`);
}
