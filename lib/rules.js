// The diagnostics: one table entry per rule. Adding a rule = adding an entry.
//
// Entry: {id, kind: "fix" | "advice" | "error", title, cite, detect(analysis) -> [finding fields]}
//   A finding: {message, file?, saves?: ["CPU","RAM","SD"], changesSound?: string|false, defaultOn?, apply?(op)}
//   kind "fix" findings get a checkbox; apply(op) adds the change to that file's conversion (planner.js).
//   `cite` says where in the firmware the rule comes from (src/deluge/...).

import { decodable } from "./analyze.js";

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const list = (names) => {
	const a = [...names];
	return a.length <= 3 ? a.join(", ") : `${a.slice(0, 3).join(", ")} and ${a.length - 3} more`;
};
const used = (f) => `used by ${list(f.users)}`;

// Files a sample fix may touch: decodable, not a wavetable (resampling or mono-izing breaks a wavetable's cycles,
// audio_file.cpp:107-119), and in a shape the converter writes (1-2 channels).
const convertible = (a) => [...a.files.values()].filter((f) => decodable(f.info) && !f.wavetable && f.info.channels <= 2);

const srcBits = (info) => (info.float ? 32 : info.bits);

// A file some fix rule offers to convert (whether or not it ends up ticked).
const wouldConvert = (f) =>
	f.info.rate !== 44100 || f.info.channels === 2 || srcBits(f.info) > 16 || f.info.container === "aiff" || f.info.extensible || f.info.formatTag !== 1;

export const RULES = [
	// ---- errors ----
	{
		id: "E-missing",
		kind: "error",
		title: "Missing sample",
		cite: "storage/audio/audio_file_manager.cpp:481-760 (no card-wide search); processing/source.cpp:112-125",
		detect(a) {
			const byPath = new Map();
			for (const r of a.refs) {
				if (!r.active || !r.path || r.resolved) continue;
				if (!byPath.has(r.path)) byPath.set(r.path, new Set());
				byPath.get(r.path).add(r.context.kind === "audioClip" ? `audio clip ${r.context.name}` : r.context.name);
			}
			return [...byPath].map(([path, who]) => ({
				file: path,
				message: `${path} isn't in the package. ${list(who)} will be silent${
					[...who].some((w) => w.startsWith("audio clip")) ? " (the audio clip also shows an error when the song loads)" : ""
				}.`,
			}));
		},
	},
	{
		id: "E-unloadable",
		kind: "error",
		title: "The Deluge can't load this sample",
		cite: "storage/audio/audio_file.cpp:131-186, 308-354; audio_file_manager.cpp:861-875",
		detect(a) {
			return [...a.files.values()]
				.filter((f) => f.problems.length)
				.map((f) => {
					const fixable = f.problems.every((p) => p.code === "extensible" || p.code === "rate" || p.code === "comm18" || p.code === "format");
					return {
						file: f.path,
						message: `${base(f.path)} is silent on the Deluge: ${f.problems.map((p) => p.message).join(" ")}${
							fixable && decodable(f.info) && !f.wavetable ? " The fix below rewrites it so it loads." : ""
						}`,
					};
				});
		},
	},

	// ---- fixes ----
	{
		id: "F-rate",
		kind: "fix",
		title: "Resample to 44.1 kHz",
		cite: "model/sample/sample_holder_for_voice.cpp:179 (neutral increment = rate/44100); model/voice/voice_sample.cpp:1082-1106 (sinc unless native)",
		detect(a) {
			return convertible(a)
				.filter((f) => f.info.rate !== 44100)
				.map((f) => ({
					file: f.path,
					message: `${base(f.path)} is ${f.info.rate / 1000} kHz, ${used(f)}. The Deluge runs every voice of it through its 16-tap interpolator, even at the original pitch. At 44.1 kHz it plays straight through.${
						f.info.rate < 44100 ? " (This file gets bigger: it's below 44.1 kHz.)" : ""
					} Sample positions in the song are rescaled to match.${
						f.info.rate > 44100 ? " Only content above 20 kHz goes, which nobody hears." : ""
					}`,
					saves: f.info.rate > 44100 ? ["CPU", "RAM", "SD"] : ["CPU"],
					changesSound: false,
					defaultOn: true,
					apply: (op) => (op.rate = 44100),
				}));
		},
	},
	{
		id: "F-mono-safe",
		kind: "fix",
		title: "Make mono (no audible change)",
		cite: "processing/source.cpp:89-101 (a stereo file makes the whole voice stereo); model/voice/voice.cpp:1514-1606",
		detect(a) {
			return convertible(a)
				.filter((f) => f.stereo?.safe)
				.map((f) => {
					const how = f.stereo.identical
						? "its left and right channels are identical"
						: f.stereo.auto === "MIX"
							? "its left and right channels are the same to within -60 dB"
							: `its ${f.stereo.auto === "LEFT" ? "right" : "left"} channel is near-silent`;
					return {
						file: f.path,
						message: `${base(f.path)} is stereo but ${how}. Mono halves the voice's sample and filter work, its RAM and its SD reads.`,
						saves: ["CPU", "RAM", "SD"],
						changesSound: false,
						defaultOn: true,
						apply: (op) => (op.mono = f.stereo.auto),
					};
				});
		},
	},
	{
		id: "F-mono-stereo",
		kind: "fix",
		title: "Mix down to mono (loses stereo width)",
		cite: "processing/source.cpp:89-101; gismya/deluge-generative#614 (MIX = (L+R)/2)",
		detect(a) {
			return convertible(a)
				.filter((f) => f.stereo && !f.stereo.safe)
				.map((f) => ({
					file: f.path,
					message: `${base(f.path)} has real stereo content. Mixing L+R to mono halves its cost, but you lose the stereo width.`,
					saves: ["CPU", "RAM", "SD"],
					changesSound: "Loses the stereo image.",
					defaultOn: false,
					apply: (op) => (op.mono = "MIX"),
				}));
		},
	},
	{
		id: "F-bits",
		kind: "fix",
		title: "Convert to 16-bit",
		cite: "model/sample/sample_low_level_reader.cpp:1121-1133 (same CPU at any depth); storage/cluster/cluster.cpp:68-161",
		detect(a) {
			return convertible(a)
				.filter((f) => srcBits(f.info) > 16)
				.map((f) => ({
					file: f.path,
					message: `${base(f.path)} is ${f.info.float ? "32-bit float" : `${f.info.bits}-bit`}. 16-bit (with dither, inaudible for nearly all material) takes ${
						srcBits(f.info) === 24 ? "a third less" : "half the"
					} RAM and SD bandwidth. No CPU saving at play time: the Deluge reads every depth the same way.`,
					saves: ["RAM", "SD"],
					changesSound: false,
					defaultOn: true,
					apply: (op) => (op.bits = 16),
				}));
		},
	},
	{
		id: "F-format",
		kind: "fix",
		title: "Rewrite as plain PCM WAV",
		cite: "storage/audio/audio_file.cpp:159-166 (EXTENSIBLE rejected), 336-340 (AIFF byte-swapped); util/fixedpoint.h:136-138",
		detect(a) {
			return convertible(a)
				.filter((f) => f.info.container === "aiff" || f.info.float || f.info.extensible || f.info.formatTag !== 1)
				.map((f) => {
					const what = f.info.extensible
						? "has a WAVE_FORMAT_EXTENSIBLE header, which the Deluge refuses to load"
						: f.info.container === "aiff"
							? "is AIFF, which the Deluge byte-swaps on every load"
							: "is floating point, which the Deluge converts on every load";
					return {
						file: f.path,
						message: `${base(f.path)} ${what}. A plain PCM WAV (format 1) loads directly.`,
						saves: f.info.extensible ? [] : ["CPU"],
						changesSound: false,
						defaultOn: true,
						apply: (op) => (op.format = true),
					};
				});
		},
	},

	// ---- advice (settings on the Deluge; nothing written) ----
	{
		id: "A-unison",
		kind: "advice",
		title: "Unison",
		cite: "model/voice/voice.cpp:1970 (each unison part renders the whole source); processing/source.cpp:94-96",
		detect(a) {
			return a.sounds
				.filter((s) => s.unison > 1)
				.map((s) => {
					const stereo = a.refs.some((r) => r.context.name === s.name && a.files.get(r.resolved)?.info.channels === 2);
					return {
						message: `${s.name}: unison ${s.unison} renders ${s.unison}× the oscillators per note${
							stereo ? ", and its sample is stereo, so ×2 again" : ""
						}. Lower UNISON > NUMBER if it's not needed.`,
					};
				});
		},
	},
	{
		id: "A-timestretch",
		kind: "advice",
		title: "Time-stretched samples",
		cite: "model/voice/voice_unison_part_source.cpp:143-150, 201-218; model/voice/voice_sample.cpp:1323-1369",
		detect(a) {
			return a.sounds
				.filter((s) => s.timeStretch)
				.map((s) => ({
					message: `${s.name}: its sample is time-stretched (PITCH/SPEED independent, or SPEED moved). That's the most expensive way to play a sample: two interpolated read heads per voice.`,
				}));
		},
	},
	{
		id: "A-clip-stretch",
		kind: "advice",
		title: "Audio clip on the time-stretcher",
		cite: "model/clip/audio_clip.cpp:617-651 (snaps to no-stretch only at the native rate)",
		detect(a) {
			return a.audioClips
				.filter((c) => c.pitchSpeedIndependent)
				.map((c) => ({ c, f: a.files.get(a.refs.find((r) => r.owner === "audioClip" && r.path === c.path)?.resolved) }))
				.filter(({ f }) => f && f.info.rate && f.info.rate !== 44100)
				.map(({ c, f }) => ({
					file: f.path,
					message: `Audio clip ${c.name} plays ${base(f.path)} (${f.info.rate / 1000} kHz) with PITCH/SPEED independent: it probably runs the time-stretcher the whole time it plays (from the code; not yet checked on hardware). Resampling the file to 44.1 kHz (above) should let it play straight through.`,
				}));
		},
	},
	{
		id: "A-poly",
		kind: "advice",
		title: "Voices piling up",
		cite: "processing/sound/sound.cpp:1612-1644 (non-POLY releases older voices); sound.cpp:4913-4915 (maxVoices)",
		detect(a) {
			return a.sounds
				.filter((s) => s.polyphonic === "poly" && (s.arp || (s.release ?? -1) >= 0))
				.map((s) => ({
					message: `${s.name}: POLYPHONY is poly, with ${[s.arp && "the arpeggiator on", (s.release ?? -1) >= 0 && "a long release"]
						.filter(Boolean)
						.join(" and ")}, so voices stack up (up to Max Voices). Auto, or a shorter release, keeps the count down.`,
				}));
		},
	},
	{
		id: "A-many-sounds",
		kind: "advice",
		title: "Many sounds",
		cite: "website manual, cpu_and_memory.mdx (per-sound overhead); processing/sound/sound.cpp:2176-2215",
		detect(a) {
			return a.sounds.length > 50
				? [
						{
							message: `The song has ${a.sounds.length} sounds (synths and kit rows). Each one carries its own FX chain; past about 50 the overhead shows. Delete unused kit rows and tracks.`,
						},
					]
				: [];
		},
	},
	{
		id: "A-drive",
		kind: "advice",
		title: "Drive filter always on",
		cite: "processing/sound/sound.cpp:2526-2537 (drive LPF always runs); dsp/filter/lpladder.cpp:58-75",
		detect(a) {
			return a.sounds
				.filter((s) => s.lpfMode === "24dBDrive")
				.map((s) => ({
					message: `${s.name}: LPF MODE is Drive, which runs on every voice even with the filter open. Use 24dB if you don't need the drive.`,
				}));
		},
	},
	{
		id: "A-grain",
		kind: "advice",
		title: "Grain mod FX",
		cite: "model/mod_controllable/mod_controllable_audio.cpp:168-174",
		detect(a) {
			return a.sounds
				.filter((s) => s.modFXType === "grain")
				.map((s) => ({ message: `${s.name}: MOD-FX TYPE is Grain, likely the heaviest mod FX. Another type, or none, is cheaper.` }));
		},
	},
	{
		id: "A-dx7",
		kind: "advice",
		title: "DX7 engine",
		cite: "dsp/dx/dx7note.cpp:66-78 (MkI core is the slow path); model/voice/voice.cpp:1273+",
		detect(a) {
			return a.sounds
				.filter((s) => s.oscTypes.includes("dx7"))
				.map((s) => ({
					message: `${s.name}: a DX7 oscillator runs 6-operator FM on every voice${
						s.dx7EngineMode === "2" ? ", and it's set to the MkI engine, the slowest" : ""
					}. Fewer voices, or the modern engine, help.`,
				}));
		},
	},
	{
		id: "A-priority",
		kind: "advice",
		title: "Voice priority",
		cite: "model/voice/voice.cpp:2565-2581 (cull order); processing/engines/audio_engine.cpp:454-527",
		detect(a) {
			const heavy = RULES.filter((r) => ["A-unison", "A-timestretch", "A-poly", "A-many-sounds", "A-drive", "A-grain", "A-dx7"].includes(r.id)).some(
				(r) => r.detect(a).length,
			);
			const same = new Set(a.sounds.map((s) => s.voicePriority)).size <= 1;
			return heavy && same && a.sounds.length > 1
				? [
						{
							message:
								"All sounds have the same voice PRIORITY. When the Deluge runs out of CPU it drops voices from low-priority sounds first: set your lead and drums to high, pads to low.",
						},
					]
				: [];
		},
	},
	{
		id: "A-shared",
		kind: "advice",
		title: "Other songs use this sample too",
		cite: "storage/audio/audio_file_manager.cpp:435-461 (a song loads the files it names; converted files get new names, so other songs keep the originals)",
		detect: (a) =>
			a.otherUsers
				? convertible(a)
						.filter((f) => a.otherUsers.get(f.path)?.size && wouldConvert(f))
						.map((f) => ({
							file: f.path,
							message: `${base(f.path)} is also used by ${list([...a.otherUsers.get(f.path)].map(base))}. Those songs keep using the original file: the fixes here write a new one for this song only. Check those songs here too if you want them lighter.`,
						}))
				: [],
	},
];

/** Run every rule. Returns findings with {id, rule, kind, title, cite, ...detected fields}. */
export function runRules(analysis, rules = RULES) {
	const out = [];
	for (const rule of rules) {
		rule.detect(analysis).forEach((f, i) => {
			out.push({
				id: `${rule.id}:${f.file ?? i}`,
				rule: rule.id,
				kind: rule.kind,
				title: rule.title,
				cite: rule.cite,
				defaultOn: false,
				changesSound: false,
				saves: [],
				...f,
			});
		});
	}
	return out;
}
