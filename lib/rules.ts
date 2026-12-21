// The diagnostics: one table entry per rule. Adding a rule = adding an entry, where it belongs in the table.
//
// Entry: {id, kind: "fix" | "advice" | "error", title, gist, when, ticked?, heavy?, why?, cite, learnMore?,
//   detect(analysis, earlier, context) -> [finding fields]}
//   The table's order is the page's: errors, then fixes, then advice heaviest first. The advice cards (report.ts) and
//   help.html list the checks in this order, so put a new advice rule where its weight is.
//   `heavy` (advice): a setting heavy enough that voice PRIORITY matters (A-priority). `earlier`: the findings of the
//   rules above this one in the table, for a rule that builds on them (A-priority). `context`: what's known beside the
//   analysis, {otherUsers, rules}: which other songs use its files (analyze.ts otherSongUsers), or null until they're
//   read, and the table runRules runs (A-priority reads `heavy` from it).
//   `learnMore` {label, url}: a Deluge Community docs page that tells more than the card does (menu paths, the
//   settings around it, an alternative), not one that only restates it.
//   help.html lists every rule from these: `gist` is its one line (a dozen words), `when` says in plain words what makes
//   it fire, `ticked` (fixes) whether its box starts ticked. `mono` (fixes): it makes a stereo file mono, so a sound
//   that plays it stops doing twice the work (report.ts).
//   A finding: {message, file?, label?, saves?: ["CPU","RAM","SD"], changesSound?: string|false, restores?, defaultOn?,
//   apply?(op), sound?, solvedBy?}
//   `sound`: the index of the sound an advice finding is about (analysis.sounds, soundRecords; recordOf(a, s) reads a
//   sound's record). The page leaves a finding about a sound no clip plays out of its card and counts it (leftOut), so
//   a rule leaves `plays` to it. `solvedBy`: the fix rule whose ticked fix on the
//   finding's `file` takes care of it alone.
//   kind "fix" findings get a checkbox, grouped by file on the page: `label` is the short text next to it ("48 kHz →
//   44.1 kHz"), `message` the per-file detail, and the rule's `why` is said once for all its files. apply(op) adds the
//   change to that file's conversion (planner.ts). `restores` marks a fix that makes an unplayable sample play.
//   Wording is for musicians: no firmware jargon in title, label, message or why; the firmware lives in `cite`.
//   `cite` says where in the firmware the rule comes from (src/deluge/...).
//   The shapes are typed in types.ts: Rule (an entry), ErrorDetected / FixDetected / AdviceDetected (what detect()
//   returns for each kind) and Finding (what runRules makes of them).

import { decodable } from "./analyze.ts";
import { recordOf, soundRecords } from "./load.ts";
import type { AdviceDetected, AdviceFinding, Analysis, AnalysisFile, AudioInfo, ErrorFinding, Finding, FindingHead, FixFinding, LoadProblem, OtherUsers, Rule, Sound, SoundRecord, StereoClass } from "./types.ts";
import type { XmlNode } from "./xml.ts";

const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const list = (names: Iterable<string>): string => {
	const a = [...names];
	return a.length <= 3 ? a.join(", ") : `${a.slice(0, 3).join(", ")} and ${a.length - 3} more`;
};
const used = (f: AnalysisFile): string => `used by ${list(f.users)}`;

// Files a sample fix may touch: decodable, not a wavetable (resampling or mono-izing breaks a wavetable's cycles,
// audio_file.cpp:107-119), and in a shape the converter writes (1-2 channels).
const convertible = (a: Analysis): AnalysisFile[] => [...a.files.values()].filter((f) => decodable(f.info) && !f.wavetable && f.info.channels <= 2);

const srcBits = (info: AudioInfo): number => (info.float ? 32 : info.bits);

// One channel silent: AUTO keeps the other. The sound then plays in the centre instead of on one side.
const oneSided = (st: StereoClass): boolean => !st.identical && st.auto !== "MIX";

// The convertible stereo files whose channels are the same, or one of them silent (classifyStereo's `safe`), each with
// its classification.
const safeStereo = (a: Analysis): { f: AnalysisFile; st: StereoClass }[] => convertible(a).flatMap((f) => (f.stereo?.safe ? [{ f, st: f.stereo }] : []));

// A load problem (audio.ts loadProblems) in plain words; the firmware detail stays in the finding's `technical`.
function plainProblem(p: LoadProblem, info: AudioInfo): string {
	switch (p.code) {
		case "empty":
			return "the file is empty";
		case "tooBig":
			return "it's over 1 GB";
		case "aifc":
			return "it's a compressed AIFF (AIFF-C)";
		case "notAudio":
			return "it isn't a WAV or AIFF file";
		case "noFmt":
		case "noData":
			return "the file is damaged";
		case "extensible":
		case "format":
			return "it's in a WAV variant the Deluge can't open";
		case "comm18":
			return "its AIFF header is in a form the Deluge can't read";
		case "bits":
			return `${info.bits}-bit audio isn't supported`;
		case "channels":
			return `it has ${info.channels} channels (only mono or stereo play)`;
		case "rate":
			return `its sample rate (${info.rate / 1000} kHz) is outside what the Deluge plays`;
		default:
			return p.message;
	}
}

// A file some fix rule offers to convert (whether or not it ends up ticked).
const wouldConvert = (f: AnalysisFile): boolean =>
	f.info.rate !== 44100 || f.info.channels === 2 || srcBits(f.info) > 16 || f.info.container === "aiff" || f.info.extensible || f.info.formatTag !== 1;

export const RULES: Rule[] = [
	// ---- errors ----
	{
		id: "E-missing",
		kind: "error",
		title: "Missing sample",
		when: "A sample the song uses isn't in what you opened (or, over USB, isn't on the card).",
		gist: "a sample the song names isn't there, so that sound is silent.",
		cite: "storage/audio/audio_file_manager.cpp:481-760 (no card-wide search); processing/source.cpp:112-125",
		learnMore: {"label": "SD card layout", "url": "https://delugecommunity.com/guidebook/15-songs-and-files/03-sd-card-layout/#samples-and-recordings"},
		detect(a) {
			const byPath = new Map();
			for (const r of a.refs) {
				if (!r.active || !r.path || r.resolved) continue;
				if (!byPath.has(r.path)) byPath.set(r.path, new Set());
				byPath.get(r.path).add(r.context.kind === "audioClip" ? `audio clip “${r.context.name}”` : `the sound “${r.context.name}”`);
			}
			return [...byPath].map(([path, who]) => ({
				file: path,
				message: `${path} isn't ${a.onCard ? "on the card" : "in what you opened"}, so ${list(who)} will be silent${
					[...who].some((w) => w.startsWith("audio clip")) ? " (and the Deluge shows an error when the song loads)" : ""
				}. Put the file back at that path, or pick another sample for ${[...who].length > 1 ? "them" : "it"} on the Deluge.`,
			}));
		},
	},
	{
		id: "E-unloadable",
		kind: "error",
		title: "The Deluge can't load this sample",
		when: "The file isn't a WAV or AIFF the Deluge reads (a compressed AIFF, an unusual WAV type, more than 2 channels, a rate outside 5–96 kHz), or it's empty, damaged or over 1 GB.",
		gist: "the file is in a form the Deluge won't play.",
		cite: "storage/audio/audio_file.cpp:131-186, 308-354; audio_file_manager.cpp:861-875",
		learnMore: {"label": "Audio files the Deluge plays", "url": "https://delugecommunity.com/manual/device_overview/audio_files/"},
		detect(a) {
			return [...a.files.values()]
				.filter((f) => f.problems.length)
				.map((f) => {
					const fixable = f.problems.every((p) => p.code === "extensible" || p.code === "rate" || p.code === "comm18" || p.code === "format");
					return {
						file: f.path,
						message: `${base(f.path)} won't play on the Deluge: ${f.problems.map((p) => plainProblem(p, f.info)).join("; ")}.${
							fixable && decodable(f.info) && !f.wavetable ? " The “Re-save as a standard WAV” fix below makes it play." : ""
						}`,
						technical: f.problems.map((p) => p.message).join(" "),
					};
				});
		},
	},

	// ---- fixes ----
	{
		id: "F-rate",
		kind: "fix",
		title: "Convert to 44.1 kHz",
		when: "A sample isn't at 44.1 kHz.",
		gist: "samples not at 44.1 kHz are recalculated as they play.",
		ticked: true,
		why: "The Deluge runs at 44.1 kHz. A sample at another rate is recalculated to play, even at its original pitch, which costs CPU and RAM. At 44.1 kHz it plays straight from the card. The song's start, end and loop points move to match, and nothing you can hear is lost.",
		cite: "model/sample/sample_holder_for_voice.cpp:179 (neutral increment = rate/44100); model/voice/voice_sample.cpp:1082-1106 (sinc unless native); model/sample/sample.cpp:171-240 (cache of resampled audio)",
		detect(a) {
			return convertible(a)
				.filter((f) => f.info.rate !== 44100)
				.map((f) => ({
					file: f.path,
					label: `${f.info.rate / 1000} kHz → 44.1 kHz`,
					message: f.info.rate < 44100 ? "Below 44.1 kHz, so the file gets bigger, but it plays without the extra work." : "",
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
		mono: true,
		title: "Stereo to mono",
		when: "A stereo sample whose left and right are identical, or differ by less than -60 dB.",
		gist: "stereo with the same sound on both sides does twice the work.",
		ticked: true,
		why: "A stereo sample makes the whole voice stereo: twice the work, memory and card reading. When both channels carry the same sound, mono sounds the same.",
		cite: "processing/source.cpp:89-101 (a stereo file makes the whole voice stereo); model/voice/voice.cpp:1514-1606",
		detect(a) {
			return safeStereo(a)
				.filter(({ st }) => !oneSided(st))
				.map(({ f, st }) => ({
					file: f.path,
					label: "Stereo → mono",
					message: st.identical ? "Left and right are identical." : "Left and right are practically identical.",
					saves: ["CPU", "RAM", "SD"],
					changesSound: false,
					defaultOn: true,
					apply: (op) => (op.mono = st.auto),
				}));
		},
	},
	{
		id: "F-mono-side",
		kind: "fix",
		mono: true,
		title: "Stereo with one silent channel to mono",
		when: "A stereo sample with one silent channel.",
		gist: "a stereo sample with one silent side does twice the work.",
		ticked: false,
		why: "A sample with one silent channel is usually a mono recording that landed on one side. It costs twice the work of mono and plays only on that side. As mono it plays in the centre.",
		cite: "processing/source.cpp:89-101 (a stereo file makes the whole voice stereo); model/sample/sample_recorder.cpp (inputHasNoRightChannel); gismya/deluge-generative#614 (AUTO)",
		detect(a) {
			return safeStereo(a)
				.filter(({ st }) => oneSided(st))
				.map(({ f, st }) => {
					const side = st.auto === "LEFT" ? "left" : "right";
					return {
						file: f.path,
						label: "Stereo → mono",
						message: `The ${side === "left" ? "right" : "left"} channel is silent, so it plays only on the ${side} now.`,
						saves: ["CPU", "RAM", "SD"],
						changesSound: "moves it to the centre",
						defaultOn: false,
						apply: (op) => (op.mono = st.auto),
					};
				});
		},
	},
	{
		id: "F-mono-stereo",
		kind: "fix",
		mono: true,
		title: "Mix stereo down to mono",
		when: "Any other stereo sample.",
		gist: "half the cost, but the sound loses its width.",
		ticked: false,
		why: "Mixing left and right together halves the cost, but the sound is no longer wide. Worth it for sounds that don't need width, like kicks and basses.",
		cite: "processing/source.cpp:89-101; gismya/deluge-generative#614 (MIX = (L+R)/2)",
		detect(a) {
			return convertible(a)
				.filter((f) => f.stereo && !f.stereo.safe)
				.map((f) => ({
					file: f.path,
					label: "Mix stereo → mono",
					message: "",
					saves: ["CPU", "RAM", "SD"],
					changesSound: "loses stereo width",
					defaultOn: false,
					apply: (op) => (op.mono = "MIX"),
				}));
		},
	},
	{
		id: "F-bits",
		kind: "fix",
		title: "Convert to 16-bit",
		when: "A sample at 24 or 32 bits, or floating point.",
		gist: "less memory and card reading; same CPU.",
		ticked: true,
		why: "16-bit sounds the same for nearly all music and takes a third less memory and card reading than 24-bit, and half of what 32-bit takes. It doesn't save CPU.",
		cite: "model/sample/sample_low_level_reader.cpp:1121-1133 (same CPU at any depth); storage/cluster/cluster.cpp:68-161",
		detect(a) {
			return convertible(a)
				.filter((f) => srcBits(f.info) > 16)
				.map((f) => ({
					file: f.path,
					label: `${f.info.float ? "32-bit float" : `${f.info.bits}-bit`} → 16-bit`,
					message: "",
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
		title: "Re-save as a standard WAV",
		when: "An AIFF file, a floating-point WAV, or a WAV variant the Deluge can't open.",
		gist: "AIFF, float and odd WAVs become a plain WAV.",
		ticked: true,
		why: "Some WAV variants don't load on the Deluge at all, and AIFF and floating-point files are converted every time the song loads. A standard WAV loads directly.",
		cite: "storage/audio/audio_file.cpp:159-166 (EXTENSIBLE rejected), 336-340 (AIFF byte-swapped); util/fixedpoint.h:136-138",
		detect(a) {
			return convertible(a)
				.filter((f) => f.info.container === "aiff" || f.info.float || f.info.extensible || f.info.formatTag !== 1)
				.map((f) => {
					const restores = f.info.extensible || (f.info.container === "wav" && !(f.info.formatTag === 1 || f.info.formatTag === 3));
					return {
						file: f.path,
						label: f.info.container === "aiff" ? "AIFF → WAV" : "Re-save as a standard WAV",
						message: "",
						restores,
						saves: restores ? [] : ["CPU"],
						changesSound: false,
						defaultOn: true,
						apply: (op) => (op.format = true),
					};
				});
		},
	},

	// ---- advice (settings on the Deluge; nothing written) ----
	{
		id: "A-timestretch",
		kind: "advice",
		heavy: true,
		title: "Time-stretched samples",
		when: "A sound with a sample oscillator that's time-stretched: PITCH/SPEED independent, SPEED moved from the middle, or REPEAT set to STRETCH.",
		gist: "the most expensive way to play a sample.",
		why: "Time-stretching is the most expensive way to play a sample. Turn it off where you don't need it.",
		cite: "model/voice/voice_unison_part_source.cpp:143-150, 201-218; model/voice/voice_sample.cpp:1323-1369",
		learnMore: {"label": "Time-stretching & pitch shifting", "url": "https://delugecommunity.com/guidebook/16-audio/14-time-stretching-pitch-shifting/"},
		detect(a) {
			return a.sounds
				.filter((s) => s.timeStretch)
				.map((s) => ({
					subject: s.name,
						sound: a.sounds.indexOf(s),
					message: `${s.name}: its sample is time-stretched (PITCH/SPEED independent, or SPEED moved). That's the most expensive way to play a sample. Turn it off where you don't need it.`,
				}));
		},
	},
	{
		id: "A-clip-stretch",
		kind: "advice",
		title: "Audio clip stretched in real time",
		when: "An audio clip with PITCH/SPEED independent whose file isn't 44.1 kHz, is transposed, or doesn't fit the clip's length at the song's tempo; or a transposed clip with PITCH/SPEED linked.",
		gist: "stretched in real time for as long as it plays.",
		why: "Stretching an audio clip in real time to keep it in time is heavy, for as long as it plays. Converting the file to 44.1 kHz (ticked above) fixes the rate; a file cut to the clip's length at this tempo fixes the length. Or link PITCH/SPEED: it then changes speed like a record, which is light, but its pitch follows the tempo.",
		cite: "model/clip/audio_clip.cpp:602-675 (independent: stretched unless within about 0.7% of the clip's length at a native rate with no transpose; linked: only with transpose or cents); docs: manual/device_overview/audio_files.mdx (audio clips are always stretched to stay in sync)",
		learnMore: {"label": "Independent pitch / speed", "url": "https://delugecommunity.com/guidebook/16-audio/14-time-stretching-pitch-shifting/#independent-pitch--speed-control"},
		detect(a) {
			const spt = a.scan.samplesPerTick;
			return a.audioClips
				.flatMap((c) => {
					const path = a.refs.find((r) => r.owner === "audioClip" && r.path === c.path)?.resolved;
					const f = path ? a.files.get(path) : undefined;
					return f && f.info.rate ? [{ c, f }] : [];
				})
				.map(({ c, f }) => {
					const frames = (c.end ?? f.info.frames) - (c.start || 0);
					// how much faster than recorded it plays to fit the clip at the song's tempo, in time (the firmware divides
					// out the file's rate, audio_clip.cpp:614-617); it lets 16661327..16893911 / 2^24 pass unstretched
					const speed = spt && c.length && frames > 0 ? (frames * 44100) / f.info.rate / (c.length * spt) : 1;
					const offTempo = speed < 16661327 / 2 ** 24 || speed >= 16893911 / 2 ** 24;
					const transposed = !!(c.transpose || c.cents);
					const why = c.pitchSpeedIndependent
						? [f.info.rate !== 44100 && `${f.info.rate / 1000} kHz`, transposed && "transposed", offTempo && `${Math.abs(Math.round((speed - 1) * 100)) || "<1"}% ${speed > 1 ? "faster" : "slower"} to fit the tempo`]
						: [transposed && "transposed with PITCH/SPEED linked"];
					return { c, f, why: why.filter(Boolean), onlyRate: c.pitchSpeedIndependent && f.info.rate !== 44100 && !transposed && !offTempo };
				})
				.filter(({ why }) => why.length)
				.map(({ c, f, why, onlyRate }) => ({
					file: f.path,
					subject: `audio clip ${c.name}`,
					detail: `${base(f.path)}: ${why.join(", ")}`,
					solvedBy: onlyRate ? "F-rate" : null, // the 44.1 kHz fix alone takes care of it
					message: `Audio clip ${c.name} plays ${base(f.path)} (${why.join(", ")}), so the Deluge stretches it in real time for as long as it plays, which is heavy.`,
				}));
		},
	},
	{
		id: "A-unison",
		kind: "advice",
		heavy: true,
		title: "Unison",
		when: "A sound with UNISON > NUMBER above 1.",
		gist: "each unison voice is a full copy of the sound.",
		why: "Every note plays as many copies of the sound as UNISON > NUMBER says. Lower it where you don't need the thickness.",
		cite: "model/voice/voice.cpp:1970 (each unison part renders the whole source); processing/source.cpp:94-96",
		learnMore: {"label": "Setting the synth unison", "url": "https://delugecommunity.com/guidebook/07-synthesizers/09-deluge-voices/#setting-the-synth-unison"},
		detect(a) {
			return a.sounds
				.filter((s) => s.unison > 1)
				.map((s) => ({
					message: `${s.name}: UNISON is ${s.unison}, so every note plays ${s.unison} copies of the sound. Lower UNISON > NUMBER if you don't need the thickness.`,
					subject: s.name,
					sound: a.sounds.indexOf(s),
					detail: `UNISON ${s.unison}`,
					// the page adds "twice that work while its sample is stereo" unless a mono fix for each is ticked
					stereoFiles: recordOf(a, s).stereoFiles,
				}));
		},
	},
	{
		id: "A-poly",
		kind: "advice",
		heavy: true,
		title: "Voices piling up",
		when: "A sound on POLYPHONY poly with the arpeggiator on, a long release, a long decay with SUSTAIN at 0, or a long one-shot sample (REPEAT ONCE, which plays to its end), and MAX VOICES above 4.",
		gist: "long notes or the arpeggiator stack up voices.",
		why: "Notes keep sounding and stack up. Set POLYPHONY to AUTO, shorten the release (the decay, with SUSTAIN at 0; a one-shot sample plays to its end, so move its END in or set REPEAT to CUT), or lower MAX VOICES: past it, the oldest note fades out.",
		cite: "processing/sound/sound.cpp:1612-1644 (non-POLY releases older voices); sound.cpp:1926-1960 (allowNoteTails: no note-offs for one-shot samples or SUSTAIN 0); model/voice/voice.cpp:581; sound.cpp:4909-4915 (maxVoices, default 8, sound.h:121); gui/menu_item/voice/polyphony.h (1-16 or OFF = 127, POLY only)",
		learnMore: {"label": "Polyphony and maximum voices", "url": "https://delugecommunity.com/guidebook/07-synthesizers/09-deluge-voices/#setting-the-synth-polyphony"},
		detect(a) {
			// the tail that keeps its voices going, if it's long (load.ts tailOf)
			const longTail = (s: Sound) => {
				const t = recordOf(a, s).tail;
				return t.long ? t.kind : null;
			};
			const name = { release: "release", decay: "decay", sample: "one-shot sample" } as const;
			const shorter = { release: "a shorter release", decay: "a shorter decay", sample: "a shorter sample (its END moved in) or REPEAT CUT" } as const;
			return a.sounds
				.filter((s) => s.polyphonic === "poly" && (s.arp || longTail(s)) && !(s.maxVoices != null && s.maxVoices <= 4))
				.map((s) => {
					const max = s.maxVoices ?? 8;
					const cap = max > 16 ? "Max Voices off" : `Max Voices ${max}`;
					const tail = longTail(s);
					const why = [s.arp && "arpeggiator on", tail && `long ${name[tail]}`].filter(Boolean);
					const what = [s.arp && "the arpeggiator on", tail && `a long ${name[tail]}${tail === "sample" ? ", which plays to its end whatever the note's length" : ""}`];
					return {
						subject: s.name,
						sound: a.sounds.indexOf(s),
						detail: [...why, cap].join(", "),
						message: `${s.name}: POLYPHONY is poly, with ${what.filter(Boolean).join(" and ")}, so voices stack up (${cap}). AUTO, ${shorter[tail ?? "release"]} or a lower MAX VOICES keeps the count down.`,
					};
				});
		},
	},
	{
		id: "A-arp-notes",
		kind: "advice",
		title: "Arpeggiator chords and ratchets",
		when: "A sound with the arpeggiator on and CHORD POLYPHONY or RATCHET AMOUNT up, each with its probability above 0.",
		gist: "extra arpeggiator notes, each one a voice.",
		why: "Chords play up to 4 notes on a step, and ratchets split a step into 2, 4 or 8 quick notes. Each note is a voice, and with a long release they pile up. Lower them, or their probability, in the arpeggiator's RANDOMIZER menu where you don't need them. The voice counts on this page don't include these notes.",
		cite: "modulation/arpeggiator.cpp:588-616 (ratchets: 2, 4 or 8 notes), 1415-1440 (chords: up to 3 more notes); docs: features/arpeggiator.mdx (Randomizer)",
		learnMore: {"label": "The arpeggiator's randomizer: ratchets and chords", "url": "https://delugecommunity.com/features/arpeggiator/#randomizer-rand"},
		detect(a) {
			return a.sounds
				.filter((s) => s.arpNotes?.chords || s.arpNotes?.ratchets)
				.map((s) => {
					const what = [s.arpNotes.chords && "chords of up to 4 notes", s.arpNotes.ratchets && "ratchets of up to 8 notes a step"].filter(Boolean);
					return {
						subject: s.name,
						sound: a.sounds.indexOf(s),
						detail: what.join(", "),
						message: `${s.name}: its arpeggiator plays ${what.join(" and ")}, each note a voice.`,
					};
				});
		},
	},
	{
		id: "A-pitch-moves",
		kind: "advice",
		title: "Samples with moving pitch",
		when: "A sample oscillator on the default interpolation whose pitch an LFO, an envelope or portamento moves.",
		gist: "every note is recalculated live; LINEAR is cheaper.",
		why: "Pitch that moves is costly: the Deluge recalculates every note live at its finest quality. INTERPOLATION set to LINEAR in the oscillator menu cut such a voice's cost by about a quarter on firmware 1.3; very high notes may sound a little harsher.",
		cite: "model/voice/voice.cpp:2131-2192 (no cache with porta, or env/LFO/random/aftertouch to pitch); model/voice/voice_sample.cpp:430-439 (pitch change drops the cache); model/sample/sample_controls.cpp:28-50 (linear: 2 taps, sinc: 16)",
		learnMore: {"label": "Sample interpolation and pitch", "url": "https://delugecommunity.com/guidebook/21-settings-and-system/05-deluge-cpu-performance/#sample-interpolation--pitch"},
		detect(a) {
			return a.sounds
				.filter((s) => s.pitchMovers?.length)
				.map((s) => ({
					subject: s.name,
						sound: a.sounds.indexOf(s),
					detail: s.pitchMovers.join(", "),
					message: `${s.name}: ${s.pitchMovers.join(", ")} moves a sample's pitch, so every note is recalculated live. INTERPOLATION set to LINEAR is cheaper.`,
				}));
		},
	},
	{
		id: "A-delay",
		kind: "advice",
		title: "Analog delay",
		when: "Something that plays has its delay on (AMOUNT above 0) with ANALOG on.",
		gist: "the analog delay is among the heaviest effects.",
		why: "The analog delay is one of the heaviest effects, the Deluge's documentation says (not measured here). Turn the delay's ANALOG off where you don't need its warmth: the digital delay is lighter.",
		cite: "dsp/delay/delay.cpp:98 (runs while feedback is above 0), 330-350 (analog saturation on every sample); docs: manual/device_overview/cpu_and_memory.mdx, guidebook/11-effects/06-delay.mdx (not measured on hardware here)",
		learnMore: {"label": "The delay's ANALOG setting", "url": "https://delugecommunity.com/guidebook/11-effects/06-delay/#analog"},
		detect(a) {
			return a.analogDelays.map((d) => ({ subject: d.name, sound: d.sound ?? null, message: `${d.name}: its delay is on with ANALOG on.` }));
		},
	},
	{
		id: "A-dx7",
		kind: "advice",
		heavy: true,
		title: "DX7 engine",
		when: "A sound with a DX7 oscillator. The card says when its ENGINE VERSION is VINTAGE, the slowest.",
		gist: "6-operator FM on every voice; VINTAGE is the slowest engine.",
		why: "A DX7 oscillator runs 6-operator FM on every voice, and the VINTAGE engine is the slowest (AUTO picks it for some algorithms). Fewer voices, or ENGINE VERSION set to MODERN, help.",
		cite: "dsp/dx/dx7note.cpp:66-78 (the MkI core, VINTAGE, is the slow path); gui/menu_item/dx/engine_select.cpp:46 (auto, modern, vintage); model/voice/voice.cpp:1273+; LINEAR: hardware run on 1.3, a voice with LFO pitch 1.90x, with LINEAR 1.46x",
		learnMore: {"label": "DX7 engine versions", "url": "https://delugecommunity.com/features/dx_synth/#engine-versions"},
		detect(a) {
			return a.sounds
				.filter((s) => s.oscTypes.includes("dx7"))
				.map((s) => ({
					subject: s.name,
						sound: a.sounds.indexOf(s),
					detail: s.dx7EngineMode === "2" ? "VINTAGE engine" : null,
					message: `${s.name}: a DX7 oscillator runs 6-operator FM on every voice${
						s.dx7EngineMode === "2" ? ", and its ENGINE VERSION is VINTAGE, the slowest" : ""
					}. Fewer voices, or ENGINE VERSION set to MODERN, help.`,
				}));
		},
	},
	{
		id: "A-grain",
		kind: "advice",
		heavy: true,
		title: "Grain mod FX",
		when: "A sound with MOD-FX TYPE Grain.",
		gist: "one of the heaviest mod FX.",
		why: "MOD-FX TYPE Grain is one of the heaviest mod FX. Another type, or none, is lighter.",
		cite: "model/mod_controllable/mod_controllable_audio.cpp:168-174",
		learnMore: {"label": "Mod FX types", "url": "https://delugecommunity.com/guidebook/11-effects/08-modulation-effects/#mod-fx-types-and-their-controls"},
		detect(a) {
			return a.sounds
				.filter((s) => s.modFXType === "grain")
				.map((s) => ({ subject: s.name,
						sound: a.sounds.indexOf(s), message: `${s.name}: MOD-FX TYPE is Grain, one of the heaviest mod FX. Another type, or none, is lighter.` }));
		},
	},
	{
		id: "A-drive",
		kind: "advice",
		heavy: true,
		title: "Drive filter always on",
		when: "A sound with LPF MODE Drive.",
		gist: "runs on every voice, even with the filter open.",
		why: "LPF MODE Drive runs on every voice, even with the filter open. Use 24dB where you don't need the drive.",
		cite: "processing/sound/sound.cpp:2526-2537 (drive LPF always runs); dsp/filter/lpladder.cpp:58-75",
		learnMore: {"label": "Filter modes", "url": "https://delugecommunity.com/guidebook/07-synthesizers/07-filters/"},
		detect(a) {
			return a.sounds
				.filter((s) => s.lpfMode === "24dBDrive")
				.map((s) => ({
					subject: s.name,
						sound: a.sounds.indexOf(s),
					message: `${s.name}: LPF MODE is Drive, which runs on every voice even with the filter open. Use 24dB if you don't need the drive.`,
				}));
		},
	},
	{
		id: "A-filters",
		kind: "advice",
		title: "Filters on",
		when: "A sound runs its LPF or HPF: FREQUENCY away from fully open, MORPH up, a cable to it, or automation. LPF Drive has its own card.",
		gist: "each filter that's on adds work to every voice.",
		why: "Each filter that's on adds work to every voice: about a third more for a simple synth voice. Listed first: open filters kept on only by the Y cable new sounds get (from MPE or a mod wheel). It does nothing without such a controller, so delete it if you don't use one. Switch the others off only where you don't hear them: LPF FREQUENCY all the way up with MORPH at 0 and nothing patched to it, HPF FREQUENCY all the way down, or MODE OFF.",
		cite: "processing/sound/sound.cpp:2526-2537 (doLPF/doHPF), 3217-3219; model/voice/voice.cpp:997-998 (MODE OFF); hardware run on 1.4: a running filter costs 1.25-1.55x a 470 ns saw voice; Y: model/instrument/melodic_instrument.cpp:358-391, default patch processing/sound/sound.cpp:271-294",
		learnMore: {"label": "Filters: modes and morph", "url": "https://delugecommunity.com/guidebook/07-synthesizers/07-filters/"},
		detect(a) {
			const say: Record<string, string> = { set: "", morph: " (open, kept on by MORPH)", cable: " (open, kept on by a cable)", expression: " (open, kept on only by the Y cable)" };
			return a.sounds
				.map((s) => ({ s, lpf: s.filters?.lpf === "drive" ? null : s.filters?.lpf, hpf: s.filters?.hpf }))
				.filter(({ lpf, hpf }) => lpf || hpf)
				.map(({ s, lpf, hpf }) => ({
					subject: s.name,
					sound: a.sounds.indexOf(s),
					detail: [lpf && `LPF${say[lpf]}`, hpf && `HPF${say[hpf]}`].filter(Boolean).join(", "),
					message: `${s.name}: ${[lpf && "its LPF", hpf && "its HPF"].filter(Boolean).join(" and ")} ${lpf && hpf ? "run" : "runs"} on every voice.`,
					// open filters first: kept on only by an expression cable (doing nothing without a controller), then by
					// another cable or MORPH, then filters that are set
					rank: [lpf, hpf].includes("set") ? 2 : [lpf, hpf].every((x) => !x || x === "expression") ? 0 : 1,
				}))
				.sort((x, y) => x.rank - y.rank);
		},
	},
	{
		id: "A-reverb",
		kind: "advice",
		title: "Reverb on",
		when: "Anything that plays sends to the reverb: REVERB › AMOUNT above 0, or automated.",
		gist: "about 5% of the CPU while anything sends to it.",
		why: "The reverb runs while anything sends to it, and for 12 seconds after: about 5% of the CPU on firmware 1.4, however many send. To stop it, set REVERB › AMOUNT to 0 on everything listed.",
		cite: "processing/engines/audio_engine.cpp:1063-1066 (on while sent to, 12 s hold); model/mod_controllable/mod_controllable_audio.cpp:272-274; hardware run on 1.4: about 1.2 µs a sample, 5.4% of the budget",
		learnMore: {"label": "Setting the reverb send", "url": "https://delugecommunity.com/guidebook/11-effects/07-reverb/#setting-reverb-send-amount"},
		detect(a) {
			return a.reverbSenders.map((name) => ({ subject: name, message: `${name} sends to the reverb, which keeps it running (about 5% of the CPU).` }));
		},
	},
	{
		id: "A-many-sounds",
		kind: "advice",
		heavy: true,
		title: "Many sounds",
		when: "The song has more than 50 sounds (synths and kit rows together).",
		gist: "past about 50 sounds the per-sound overhead shows.",
		cite: "website manual, cpu_and_memory.mdx (per-sound overhead); processing/sound/sound.cpp:2176-2215",
		learnMore: {"label": "What uses CPU", "url": "https://delugecommunity.com/guidebook/21-settings-and-system/05-deluge-cpu-performance/#considerations-for-cpu-power"},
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
		id: "A-unused-rows",
		kind: "advice",
		title: "Kit rows with no notes",
		when: "A kit that has clips has rows with no notes in any of them.",
		gist: "rows with no notes still load samples and cost a little.",
		why: "A row with no notes still loads its samples and costs about 0.1% of the CPU (measured on 1.3). If you don't play it live, delete it: hold a pad in the row and press SAVE/DELETE.",
		cite: "hardware run on 1.3: 32 silent kit rows cost about 3% of the render budget; gui/views/instrument_clip_view.cpp:588-630 (SAVE/DELETE with one pad of a kit row held deletes the row)",
		detect(a) {
			const kits = new Map<XmlNode, [Sound, ...Sound[]]>();
			for (const s of a.sounds) {
				if (!s.kitNode) continue;
				const rows = kits.get(s.kitNode);
				if (rows) rows.push(s);
				else kits.set(s.kitNode, [s]);
			}
			const out: AdviceDetected[] = [];
			for (const rows of kits.values()) {
				// Only kits some clip plays: if none matched, every row would look unused.
				if (!rows.some((s) => s.clips?.length)) continue;
				// a muted row's notes count: they play again when it's unmuted
				const unused = rows.filter((s) => !recordOf(a, s).hasNotes).map((s) => s.name);
				if (!unused.length) continue;
				const kit = rows[0].kitName;
				if (unused.length === rows.length) {
					out.push({
						subject: kit,
						detail: `none of its ${rows.length} rows has notes`,
						message: `${kit}: none of its ${rows.length} rows has notes in any clip. If you don't play it live, delete its clips: in song view, hold the clip's pad and press SAVE/DELETE.`,
					});
					continue;
				}
				out.push({
					subject: kit,
					detail: `${unused.length} of ${rows.length} rows: ${list(unused)}`,
					message: `${kit}: ${unused.length} of its ${rows.length} rows have no notes in any clip (${unused.join(", ")}). If you don't play them live, delete them: hold a pad in each row and press SAVE/DELETE.`,
				});
			}
			return out;
		},
	},
	{
		id: "A-priority",
		kind: "advice",
		title: "Voice priority",
		when: "Another settings check found something heavy in what the song plays, and every sound has the same voice PRIORITY.",
		gist: "tell the Deluge which notes to drop first.",
		cite: "model/voice/voice.cpp:2565-2581 (cull order); processing/engines/audio_engine.cpp:454-527",
		detect(a, earlier, { rules }) {
			// a heavy finding the page shows: not one about a sound no clip plays. Heavy as the table runRules runs says.
			const records = soundRecords(a);
			const heavy = earlier.some((f) => rules.find((r) => r.id === f.rule)?.heavy && !leftOut(records, f));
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
		title: "Other songs use these samples too",
		when: "Only after “Check the other songs” (over USB): a sample this song's fixes would convert is used by another song too.",
		gist: "other songs keep the original files.",
		why: "Other songs aren't changed: they keep the original files. Check them here too if you want them lighter.",
		cite: "storage/audio/audio_file_manager.cpp:435-461 (a song loads the files it names; converted files get new names, so other songs keep the originals)",
		learnMore: {"label": "Collect media: give a song its own copies", "url": "https://delugecommunity.com/guidebook/15-songs-and-files/02-collect-media-function/"},
		detect: (a, earlier, { otherUsers }) =>
			otherUsers
				? convertible(a)
						.filter((f) => otherUsers.get(f.path)?.size && wouldConvert(f))
						.map((f) => ({
							file: f.path,
							subject: base(f.path),
							detail: `also in ${list([...(otherUsers.get(f.path) ?? [])].map((s) => base(s).replace(/\.xml$/i, "")))}`,
							message: `${base(f.path)} is also used by ${list([...(otherUsers.get(f.path) ?? [])].map((s) => base(s).replace(/\.xml$/i, "")))}. They aren't changed: they keep the original file. Check them here too if you want them lighter.`,
						}))
				: [],
	},
];

/**
 * A finding about a sound no clip plays (no notes, or only in muted rows): it costs no voices, so the page leaves it
 * out of its card. records: soundRecords(analysis).
 */
export const leftOut = (records: readonly Pick<SoundRecord, "plays">[], f: Finding): boolean => f.kind === "advice" && f.sound != null && records[f.sound]?.plays === false;

/**
 * Run every rule, in the table's order. Returns findings with {id, rule, kind, title, cite, ...detected fields}.
 * otherUsers: which other songs use the analysis's files (analyze.ts otherSongUsers), once they've been read.
 */
export function runRules(analysis: Analysis, { otherUsers = null, rules = RULES }: { otherUsers?: OtherUsers | null; rules?: readonly Rule[] } = {}): Finding[] {
	const out: Finding[] = [];
	const context = { otherUsers, rules };
	for (const rule of rules) {
		const earlier = out.slice();
		// the fields every finding has, which the detected ones may override
		const head = <K extends Rule["kind"]>(kind: K, i: number, file: string | undefined): FindingHead<K> => ({
			id: `${rule.id}:${file ?? i}`,
			rule: rule.id,
			kind,
			title: rule.title,
			gist: rule.gist,
			why: rule.why ?? null,
			cite: rule.cite,
			learnMore: rule.learnMore ?? null,
			defaultOn: false,
			changesSound: false,
			saves: [],
		});
		if (rule.kind === "error") rule.detect(analysis, earlier, context).forEach((f, i) => out.push({ ...head(rule.kind, i, f.file), ...f } satisfies ErrorFinding));
		else if (rule.kind === "fix") rule.detect(analysis, earlier, context).forEach((f, i) => out.push({ ...head(rule.kind, i, f.file), ...f } satisfies FixFinding));
		else rule.detect(analysis, earlier, context).forEach((f, i) => out.push({ ...head(rule.kind, i, f.file), ...f } satisfies AdviceFinding));
	}
	return out;
}
