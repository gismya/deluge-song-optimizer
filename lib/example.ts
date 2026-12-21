// The example song behind "Try an example song" and in the test package (tools/make_test_package.ts): DEMO, written by
// hand with generated samples (sine waves and noise, so nothing to license), set up to trip nearly every check.
//
// HAT is in the element form the firmware also reads, PAD & CO has a raw "&" in its name and file name.
//
// Samples: an AIFF (24-bit, 48 kHz, stereo with identical channels), a 32-bit float WAV, a 96 kHz sample found only in
// the song's own folder, a 24-bit stereo sample with a silent right channel, an EXTENSIBLE WAV (silent on the Deluge),
// a wavetable (left alone), real stereo at 48 kHz in an audio clip stretched in real time, and a missing file.
// Settings: unison 4, an analog delay (PAD), arpeggiator chords and ratchets (BELL), LPF Drive, an HPF (HAT), open LPFs kept on by a cable (CLAP) and by Y alone (KICK), Grain, an LFO and an envelope on sample pitch, poly with a long release, reverb, a DX7
// sound on the VINTAGE engine, time-stretched kit rows, kit rows with no notes. Not tripped: "Many sounds" (over 50), and
// "Other songs use these samples" (needs a card).

import { makeWav, makeAiff, chunk, Rng } from "./wavgen.ts";
import type { Frame } from "./wavgen.ts";
import type { Note } from "./types.ts";

const rows = 14; // kit rows; notes on the first 6

function noise(seed: number, n: number, amp = 20000): Frame[] {
	const rng = new Rng(seed);
	return Array.from({ length: n }, () => [rng.next(-amp, amp)]);
}

const sine = (n: number, freq: number, rate: number, amp: number, ch = 1): Frame[] =>
	Array.from({ length: n }, (_, i) => {
		const v = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / rate));
		return ch === 1 ? [v] : [v, v];
	});

// noteDataWithLift: per note position and length (8 hex digits each, in ticks), velocity, lift, probability (20 = always)
const hex = (n: number, w = 8): string => n.toString(16).toUpperCase().padStart(w, "0");
const notes = (list: readonly Note[]): string => `0x${list.map(([pos, len]) => `${hex(pos)}${hex(len)}404014`).join("")}`;
const steps = (every: number, len: number, from = 0, bar = 384): Note[] => Array.from({ length: Math.ceil((bar - from) / every) }, (_, i): Note => [from + i * every, len]);

const kitRow = (name: string, file: string, extra = "", params = ""): string => `				<sound name="${name}" polyphonic="auto">
					<osc1 type="sample" fileName="${file}"${extra}>
						<zone startSamplePos="0" endSamplePos="9999999" />
					</osc1>
${params}				</sound>
`;

export function exampleSong(): string {
	const kitNotes = [steps(48, 12), steps(192, 24, 96), steps(96, 24), steps(192, 24, 96), steps(384, 96), steps(384, 96, 192)];
	return `<?xml version="1.0" encoding="UTF-8"?>
<song
	firmwareVersion="c1.3.0"
	earliestCompatibleFirmware="4.1.0-alpha"
	timePerTimerTick="229"
	timerTickFraction="-1342177280">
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
			<delay analog="1" pingPong="0" syncLevel="7" />
			<defaultParams>
				<envelope1>
					<attack>0x80000000</attack>
					<release>0x40000000</release>
				</envelope1>
				<reverbAmount>0x00000000</reverbAmount>
				<delayFeedback>0x00000000</delayFeedback>
				<patchCables>
					<patchCable source="lfo1" destination="pitch" amount="0x08000000" />
				</patchCables>
			</defaultParams>
		</sound>
		<sound name="BELL" polyphonic="poly" mode="subtractive" dx7enginemode="2">
			<osc1 type="dx7" />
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
					<defaultParams>
						<hpfFrequency>0x00000000</hpfFrequency>
					</defaultParams>
				</sound>
${kitRow(
	"CLAP",
	"SAMPLES/DEMO/Perc/Clap.wav",
	"",
	`					<defaultParams lpfFrequency="0x7FFFFFFF" hpfFrequency="0x80000000">
						<patchCables>
							<patchCable source="velocity" destination="lpfFrequency" amount="0x20000000" />
						</patchCables>
					</defaultParams>
`,
)}${kitRow(
	"KICK",
	"SAMPLES/DEMO/Kick left.wav",
	"",
	`					<defaultParams lpfFrequency="0x7FFFFFFF">
						<patchCables>
							<patchCable source="y" destination="lpfFrequency" amount="0x19999990" />
						</patchCables>
					</defaultParams>
`,
)}${kitRow("SNARE", "SAMPLES/DEMO/Snare.wav")}${Array.from({ length: rows - 5 }, (_, i) => kitRow(`VOX_HOOK_D${i ? i + 1 : ""}`, "SAMPLES/DEMO/Hat float.wav", ' timeStretchEnable="1"')).join(
	"",
)}${kitRow("GONE", "SAMPLES/DEMO/Missing.wav")}			</soundSources>
		</kit>
		<audioTrack name="LOOP" />
	</instruments>
	<sessionClips>
		<instrumentClip instrumentPresetName="DEMO KIT" length="384">
			<noteRows>
${kitNotes
	.map(
		(n, i) =>
			`				<noteRow drumIndex="${i}" noteDataWithLift="${notes(n)}">${
				i === 1
					? `
					<soundParams>
						<patchCables>
							<patchCable source="envelope2" destination="pitch" amount="0x20000000" />
						</patchCables>
					</soundParams>
				`
					: ""
			}</noteRow>`,
	)
	.join("\n")}
			</noteRows>
		</instrumentClip>
		<instrumentClip instrumentPresetName="PAD & CO" length="768">
			<noteRows>
${[48, 52, 55, 59]
	.map(
		(y, i) =>
			`				<noteRow y="${y}" noteDataWithLift="${notes([
				[i * 24, 360],
				[384 + i * 24, 360],
			])}" />`,
	)
	.join("\n")}
			</noteRows>
		</instrumentClip>
		<instrumentClip instrumentPresetName="BELL" length="384">
			<arpeggiator mode="up" syncLevel="7" />
			<soundParams chordPolyphony="0x40000000" chordProbability="0x00000000" ratchetAmount="0x00000000" ratchetProbability="0x00000000" />
			<noteRows>
				<noteRow y="72" noteDataWithLift="${notes(steps(96, 48))}" />
				<noteRow y="79" noteDataWithLift="${notes(steps(96, 48, 48))}" />
			</noteRows>
		</instrumentClip>
		<audioClip
			trackName="LOOP"
			filePath="SAMPLES/DEMO/Loop 48k.wav"
			startSamplePos="0"
			endSamplePos="96000"
			pitchSpeedIndependent="1"
			length="768" />
	</sessionClips>
</song>
`;
}

/** The example package's files: [{name, data}], laid out like an SD card. */
export function exampleFiles(): { name: string; data: Uint8Array<ArrayBuffer> }[] {
	const rng = new Rng(21);
	const loop = Array.from({ length: 96000 }, (_, i) => {
		const v = Math.round(12000 * Math.sin((2 * Math.PI * 220 * i) / 48000));
		return [v + rng.next(-3000, 3000), -v + rng.next(-3000, 3000)];
	});
	const kick = Array.from({ length: 22050 }, (_, i) => [Math.round(6000000 * Math.sin((2 * Math.PI * 55 * i) / 44100) * Math.exp(-i / 4000)), 0]);
	const clm = chunk("clm ", new TextEncoder().encode("<!>2048 01000000 wavetable"));
	return [
		{ name: "SONGS/DEMO.XML", data: new TextEncoder().encode(exampleSong()) },
		{ name: "SAMPLES/DEMO/Pad R&B.aif", data: makeAiff({ frames: sine(48000, 330, 48000, 4000000, 2), bits: 24, rate: 48000 }) },
		{
			name: "SAMPLES/DEMO/Hat float.wav",
			data: makeWav({ frames: sine(8000, 7000, 44100, 1).map((f, i) => [f[0]! * 0.3 * Math.exp(-i / 1500)]), bits: 32, tag: 3, float: true }),
		},
		{ name: "SONGS/DEMO/DEMO_Perc_Clap.wav", data: makeWav({ frames: noise(22, 96000), rate: 96000 }) },
		{ name: "SAMPLES/DEMO/Kick left.wav", data: makeWav({ frames: kick, bits: 24 }) },
		{ name: "SAMPLES/DEMO/Snare.wav", data: makeWav({ frames: noise(23, 11025, 12000), tag: 0xfffe, subFormat: 1 }) },
		{ name: "SAMPLES/WAVETABLES/Saw.wav", data: makeWav({ frames: Array.from({ length: 2048 * 4 }, (_, i) => [((i % 2048) - 1024) * 30]), rate: 48000, before: [clm] }) },
		{ name: "SAMPLES/DEMO/Loop 48k.wav", data: makeWav({ frames: loop, rate: 48000 }) },
	];
}
