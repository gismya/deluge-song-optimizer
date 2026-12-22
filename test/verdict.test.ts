import { test } from "node:test";
import assert from "node:assert/strict";
import { packageFromFiles } from "../lib/package.ts";
import { analyze } from "../lib/analyze.ts";
import { checkSession } from "../lib/session.ts";
import { AUDIO_RAM, fileSizeText, pageText } from "../lib/verdict.ts";
import type { Made, PageState, PageText } from "../lib/verdict.ts";
import { makeWav, fromLatin1 } from "./helpers.ts";
import type { CheckSession } from "../lib/session.ts";
import type { AdviceGroup, ConvertedFile, FixFinding, SessionSummary } from "../lib/types.ts";

// ---- through the session: a song with one sample at the given rate, its default fixes ticked ----

async function oneSample(rate: number): Promise<CheckSession> {
	const wav = makeWav({ frames: Array.from({ length: 20000 }, (_, i) => [Math.sin(i / 10) * 0.5]), rate });
	const song = `<song><instruments><sound name="S" polyphonic="auto"><osc1 type="sample" fileName="SAMPLES/LO.WAV"><zone startSamplePos="0" endSamplePos="20000" /></osc1></sound></instruments></song>`;
	const files: Record<string, Uint8Array> = { "SONGS/X.XML": fromLatin1(song), "SAMPLES/LO.WAV": wav };
	const pkg = packageFromFiles(Object.entries(files).map(([name, data]) => ({ name, size: data.length, read: async () => data })));
	return checkSession(pkg, await analyze(pkg, "SONGS/X.XML", { yieldEvery: async () => {} }));
}

const stateOf = (s: CheckSession): PageState => ({
	summary: s.summary(),
	fixes: s.fixes,
	replace: s.replace,
	replaceEffects: s.replaceEffects(),
	nextSong: s.songName(),
	onDevice: false,
	made: { zip: false, writes: [], current: null, originalsReplaced: false },
});

test("a sample raised to 44.1 kHz gets bigger: the verdict doesn't call it lighter, and says it grows", async () => {
	const s = await oneSample(22050);
	const { converted, before, after } = s.summary();
	assert.deepEqual(
		converted.map((c) => c.path),
		["SAMPLES/LO.WAV"],
	);
	assert.ok(after > before * 1.9, "the file doubles");
	const { verdict } = pageText(stateOf(s));
	assert.doesNotMatch(verdict.headline, /lighter/);
	assert.equal(verdict.headline, "The ticked fixes make 1 sample easier for the Deluge to play without changing the sound.");
	assert.deepEqual(
		verdict.bullets.map((b) => b.text),
		["The samples grow from 40 KB to about 80 KB (100% bigger): they take more memory, but the Deluge plays them with less work."],
	);
});

test("a sample brought down to 44.1 kHz gets smaller: lighter, and the shrink is said", async () => {
	const s = await oneSample(96000);
	const { verdict } = pageText(stateOf(s));
	assert.equal(verdict.headline, "The ticked fixes make 1 sample lighter without changing the sound.");
	assert.match(verdict.bullets.map((b) => b.text).join("\n"), /^The samples shrink from 40 KB to about 18 KB \(54% smaller\)/);
});

// ---- tables: a state in, the texts out ----

let n = 0;
const fix = (defaultOn = true): FixFinding => ({
	id: `F-rate:${n++}`,
	rule: "F-rate",
	kind: "fix",
	title: "Convert to 44.1 kHz",
	gist: "",
	why: null,
	cite: "",
	learnMore: null,
	defaultOn,
	changesSound: false,
	saves: [],
	file: `SAMPLES/${n}.WAV`,
	label: "",
	message: "",
	apply: () => {},
});
const group = (title: string, solved = false): AdviceGroup => ({ rule: "A-unison", title, gist: "", why: null, learnMore: null, items: [], silent: 0, solved });
const file = (before: number, after: number): ConvertedFile => ({ path: `SAMPLES/${n++}.WAV`, before, after });

type Over = Partial<Omit<PageState, "summary" | "made">> & { summary?: Partial<SessionSummary>; made?: Partial<Made> };
function state(over: Over = {}): PageState {
	const { summary, made, ...rest } = over;
	return {
		summary: {
			ticked: [],
			restored: [],
			converted: [],
			changesSound: [],
			soundChanging: 0,
			before: 1e6,
			after: 1e6,
			errors: [],
			left: { missing: 0, stuck: 0, unticked: 0 },
			advice: [],
			shared: null,
			...summary,
		},
		fixes: [],
		replace: { replaceSong: false, replaceSamples: false },
		replaceEffects: { samples: [], resampled: [], soundChanged: [], otherSongs: null },
		nextSong: "SONGS/X OPT.XML",
		onDevice: false,
		made: { zip: false, writes: [], current: null, originalsReplaced: false, ...made },
		...rest,
	};
}
const ticked = (k: number, defaultOn = true) => Array.from({ length: k }, () => fix(defaultOn));
const left = (missing = 0, stuck = 0, unticked = 0) => ({ missing, stuck, unticked });

function table<T>(name: string, rows: [string, Over, T][], get: (t: PageText) => T): void {
	test(name, () => {
		for (const [label, over, want] of rows) assert.deepEqual(get(pageText(state(over))), want, label);
	});
}

table(
	"the headline: what the ticked fixes do, else what's wrong, else good shape",
	[
		["a sample made to play", { summary: { ticked: ticked(1), restored: ["A"] } }, "1 sample won't play on the Deluge. The ticked fixes make it play."],
		[
			"made to play, and another lighter",
			{ summary: { ticked: ticked(3), restored: ["A", "B"], converted: [file(100, 50)] } },
			"2 samples won't play on the Deluge. The ticked fixes make them play and make 1 other sample lighter.",
		],
		[
			"made to play, and another raised to 44.1 kHz",
			{ summary: { ticked: ticked(2), restored: ["A"], converted: [file(100, 200)] } },
			"1 sample won't play on the Deluge. The ticked fixes make it play and make 1 other sample easier for the Deluge to play.",
		],
		[
			"made to play, two lighter and one the same size",
			{ summary: { ticked: ticked(4), restored: ["A"], converted: [file(100, 50), file(100, 67), file(100, 100)] } },
			"1 sample won't play on the Deluge. The ticked fixes make it play and make 2 other samples lighter and 1 easier for the Deluge to play.",
		],
		["two lighter", { summary: { ticked: ticked(2), converted: [file(100, 50), file(100, 67)] } }, "The ticked fixes make 2 samples lighter without changing the sound."],
		[
			"one lighter, with a fix that changes the sound",
			{ summary: { ticked: ticked(1), converted: [file(100, 50)], changesSound: ["loses stereo width"], soundChanging: 1 } },
			"The ticked fixes make 1 sample lighter.",
		],
		[
			"an AIFF re-saved as a WAV: the same size",
			{ summary: { ticked: ticked(1), converted: [file(1000, 1002)] } },
			"The ticked fixes make 1 sample easier for the Deluge to play without changing the sound.",
		],
		[
			"2 lighter, 3 not",
			{ summary: { ticked: ticked(5), converted: [file(100, 50), file(100, 50), file(100, 200), file(100, 96), file(100, 104)] } },
			"The ticked fixes make 2 samples lighter and 3 easier for the Deluge to play without changing the sound.",
		],
		["5% smaller is about the same", { summary: { ticked: ticked(1), converted: [file(1000, 950)] } }, "The ticked fixes make 1 sample easier for the Deluge to play without changing the sound."],
		["over 5% smaller is lighter", { summary: { ticked: ticked(1), converted: [file(1000, 949)] } }, "The ticked fixes make 1 sample lighter without changing the sound."],
		["a fix ticked by default, unticked", { fixes: ticked(2) }, "No fixes are ticked."],
		["unticked, with a sample missing", { fixes: ticked(1), summary: { left: left(1) } }, "No fixes are ticked."],
		["only optional fixes, a sample missing", { fixes: ticked(1, false), summary: { left: left(1) } }, "The samples that are here are in good shape, but some are missing or won't play."],
		["a sample nothing makes play", { summary: { left: left(0, 1) } }, "The samples that are here are in good shape, but some are missing or won't play."],
		["settings left to change", { summary: { advice: [group("Unison"), group("Filters", true)] } }, "The samples are in good shape. The settings below are where the weight is."],
		["every setting taken care of", { summary: { advice: [group("Unison", true)] } }, "The samples are in good shape."],
		["nothing at all", {}, "The samples are in good shape."],
		["no samples", { summary: { before: 0, after: 0, advice: [group("Unison")] } }, "This song uses no samples."],
		["its only sample missing", { summary: { before: 0, after: 0, left: left(1) } }, "The samples that are here are in good shape, but some are missing or won't play."],
	],
	(t) => t.verdict.headline,
);

table(
	"the bullets, in order, each with its tone",
	[
		["none", {}, []],
		[
			"a fix that changes the sound",
			{ summary: { changesSound: ["loses stereo width"], soundChanging: 1 } },
			[{ tone: "warn", text: "You ticked a fix that changes the sound: loses stereo width." }],
		],
		[
			"three fixes, two kinds of change",
			{ summary: { changesSound: ["loses stereo width", "moves it to the centre"], soundChanging: 3 } },
			[{ tone: "warn", text: "You ticked fixes that change the sound: loses stereo width and moves it to the centre." }],
		],
		["a fix that would make it play, unticked", { summary: { left: left(0, 0, 1) } }, [{ tone: "bad", text: "1 sample won't play unless you tick “Re-save as a standard WAV” for it." }]],
		["two", { summary: { left: left(0, 0, 2) } }, [{ tone: "bad", text: "2 samples won't play unless you tick “Re-save as a standard WAV” for them." }]],
		["nothing makes it play", { summary: { left: left(0, 1) } }, [{ tone: "bad", text: "1 sample won't play, and this page can't fix it: see Problems." }]],
		["two missing", { summary: { left: left(2) } }, [{ tone: "bad", text: "2 samples are missing: see Problems." }]],
		["one missing", { summary: { left: left(1) } }, [{ tone: "bad", text: "1 sample is missing: see Problems." }]],
		[
			"more samples than the sample memory holds",
			{ summary: { before: AUDIO_RAM + 1, after: AUDIO_RAM + 1 } },
			[{ tone: "bad", text: "The samples are bigger than the Deluge's sample memory, so long samples playing at once may cut out." }],
		],
		["exactly the sample memory", { summary: { before: AUDIO_RAM, after: AUDIO_RAM } }, []],
		["5% smaller: not worth saying", { summary: { before: 1e6, after: 950_000 } }, []],
		["5% bigger: not worth saying", { summary: { before: 1e6, after: 1_050_000 } }, []],
		[
			"over 5% smaller",
			{ summary: { before: 1e6, after: 949_000 } },
			[{ tone: "plain", text: "The samples shrink from 1.00 MB to about 949 KB (5% smaller), so they load faster and leave more memory free." }],
		],
		[
			"bigger",
			{ summary: { before: 1e6, after: 1.5e6 } },
			[{ tone: "plain", text: "The samples grow from 1.00 MB to about 1.50 MB (50% bigger): they take more memory, but the Deluge plays them with less work." }],
		],
		[
			"settings to change: the three heaviest open ones",
			{ summary: { advice: [group("Unison"), group("Time-stretched samples"), group("Voice priority", true), group("Filters"), group("Grain")] } },
			[{ tone: "plain", text: "On the Deluge: 4 settings to look at below. The heaviest: unison, time-stretched samples and filters." }],
		],
		["every setting taken care of", { summary: { advice: [group("Unison", true)] } }, []],
		[
			"all of them, in order",
			{
				summary: {
					changesSound: ["loses stereo width"],
					soundChanging: 1,
					left: left(1, 1, 1),
					before: AUDIO_RAM * 2,
					after: AUDIO_RAM,
					advice: [group("Unison")],
				},
			},
			[
				{ tone: "warn", text: "You ticked a fix that changes the sound: loses stereo width." },
				{ tone: "bad", text: "1 sample won't play unless you tick “Re-save as a standard WAV” for it." },
				{ tone: "bad", text: "1 sample won't play, and this page can't fix it: see Problems." },
				{ tone: "bad", text: "1 sample is missing: see Problems." },
				{ tone: "bad", text: "The samples are bigger than the Deluge's sample memory, so long samples playing at once may cut out." },
				{ tone: "plain", text: "The samples shrink from 129.2 MB to about 64.6 MB (50% smaller), so they load faster and leave more memory free." },
				{ tone: "plain", text: "On the Deluge: 1 setting to look at below. The heaviest: unison." },
			],
		],
	],
	(t) => t.verdict.bullets,
);

table(
	"the verdict's button: to the result made with the current choice, else to make one",
	[
		["nothing ticked, nothing made", {}, null],
		["nothing ticked, an earlier zip", { made: { zip: true } }, null],
		["ticked", { summary: { ticked: ticked(1) } }, "Make the optimized zip"],
		["ticked, an earlier zip", { summary: { ticked: ticked(1) }, made: { zip: true } }, "Make the zip again"],
		["the zip has this choice", { made: { zip: true, current: "zip" } }, "Go to the download"],
		["over USB", { onDevice: true, summary: { ticked: ticked(1) } }, "Write to the Deluge…"],
		["over USB, written before", { onDevice: true, summary: { ticked: ticked(1) }, made: { writes: ["X OPT"] } }, "Write a new version…"],
		["over USB, a zip made before", { onDevice: true, summary: { ticked: ticked(1) }, made: { zip: true } }, "Write to the Deluge…"],
		["the write has this choice", { onDevice: true, summary: { ticked: ticked(1) }, made: { writes: ["X OPT"], current: "write" } }, "See what was written"],
	],
	(t) => t.verdict.action,
);

const ticks = { summary: { ticked: ticked(2) } };
table(
	"step 3's note: the replace note overrides the plain one, a write that replaced originals overrides both",
	[
		["a zip, nothing ticked", {}, "No fixes are ticked. You can still make the zip: it packs the song and its samples together."],
		["a zip", ticks, "2 fixes ticked. You get a zip with a new song, “X OPT”, and the samples it uses. Your original song stays as it is."],
		["over USB, nothing ticked", { onDevice: true }, "No fixes are ticked, so there's nothing to write."],
		[
			"over USB",
			{ onDevice: true, summary: { ticked: ticked(1) }, nextSong: "SONGS/X OPT2.XML" },
			"1 fix ticked. Writing puts a new song, “X OPT2”, and the converted samples on the Deluge's card, next to the originals. Nothing on the card is replaced.",
		],
		[
			"over USB, written with this choice",
			{ ...ticks, onDevice: true, made: { writes: ["X OPT", "X OPT2"], current: "write" } },
			"“X OPT2” on the card already has exactly these fixes. Change a fix to write a different version.",
		],
		[
			"a zip, replacing the song",
			{ ...ticks, replace: { replaceSong: true, replaceSamples: false }, nextSong: "SONGS/X.XML" },
			"2 fixes ticked. The zip's files replace, once copied to the card, the song “X”. Experimental: back up your card first.",
		],
		[
			"over USB, replacing both",
			{ ...ticks, onDevice: true, replace: { replaceSong: true, replaceSamples: true }, nextSong: "SONGS/X.XML" },
			"2 fixes ticked. Writing replaces the song “X” and the original samples it converts. Experimental: back up your card first.",
		],
		[
			"over USB, replacing the samples, written with this choice",
			{ ...ticks, onDevice: true, replace: { replaceSong: false, replaceSamples: true }, made: { writes: ["X OPT"], current: "write" } },
			"“X OPT” on the card already has exactly these fixes. Change a fix to write a different version.",
		],
		["replacing, nothing ticked", { replace: { replaceSong: true, replaceSamples: true } }, "No fixes are ticked. You can still make the zip: it packs the song and its samples together."],
		[
			"a write replaced originals",
			{ ...ticks, onDevice: true, replace: { replaceSong: true, replaceSamples: true }, made: { writes: ["X"], current: "write", originalsReplaced: true } },
			"That write replaced originals on the card, so what this page read is out of date. Check the song again (step 1) before you make another version.",
		],
	],
	(t) => t.applyNote,
);

const effects = (resampled: string[], soundChanged: string[], otherSongs: string[] | null) => ({ samples: [...resampled, ...soundChanged], resampled, soundChanged, otherSongs });
const samplesOnly = { replaceSong: false, replaceSamples: true };
const both = { replaceSong: true, replaceSamples: true };
const everyUser = "Every song, kit and synth that uses a replaced sample gets the converted one.";
table(
	"the replace warnings",
	[
		["nothing replaced", {}, []],
		["the song only, a zip", { replace: { replaceSong: true, replaceSamples: false } }, []],
		[
			"the song only, over USB",
			{ onDevice: true, replace: { replaceSong: true, replaceSamples: false } },
			["Load another song on the Deluge before you write: replacing the song that's loaded can confuse it."],
		],
		["the samples, a zip", { replace: samplesOnly }, [everyUser]],
		[
			"one resampled, the song kept",
			{ replace: samplesOnly, replaceEffects: effects(["A"], [], null) },
			[
				everyUser,
				"1 sample also gets a new sample rate: everywhere but in this song, its start, end and loop points will be off. That includes your original song: replace it too, or use the new one.",
			],
		],
		[
			"two resampled, the song replaced too, two whose sound changes, other songs known, over USB",
			{ onDevice: true, replace: both, replaceEffects: effects(["A", "B"], ["C", "D"], ["SONGS/ONE.XML", "SONGS/TWO.XML"]) },
			[
				everyUser,
				"2 samples also get a new sample rate: everywhere but in this song, their start, end and loop points will be off.",
				"2 ticked fixes change the sound, for everything that uses those samples.",
				"Other songs that use them: ONE and TWO.",
				"Load another song on the Deluge before you write: replacing the song that's loaded can confuse it.",
			],
		],
		["one whose sound changes", { replace: samplesOnly, replaceEffects: effects([], ["C"], null) }, [everyUser, "1 ticked fix changes the sound, for everything that uses that sample."]],
		["over USB, the other songs not read yet", { onDevice: true, replace: samplesOnly }, [everyUser, "“Check the other songs” above shows which other songs use them."]],
		["over USB, no other song uses them", { onDevice: true, replace: samplesOnly, replaceEffects: effects([], [], []) }, [everyUser]],
	],
	(t) => t.replaceWarnings,
);

table(
	"what's still to sort out",
	[
		["nothing", {}, ""],
		["one missing", { summary: { left: left(1) } }, "Still to sort out on the Deluge: 1 sample missing (see Problems above). That sound stays silent until then."],
		[
			"missing, stuck and unticked",
			{ summary: { left: left(1, 1, 1) } },
			"Still to sort out on the Deluge: 1 sample missing and 2 samples the Deluge can't play (see Problems above). Those sounds stay silent until then.",
		],
	],
	(t) => t.leftOver,
);

table(
	"the intro lines of the fixes and the settings",
	[
		["no samples", { summary: { before: 0, after: 0 } }, ["There are no samples to make lighter.", "Nothing stands out."]],
		["no fixes, no advice", {}, ["The samples are already in a shape the Deluge plays easily.", "Nothing stands out."]],
		[
			"fixes ticked for you, settings to change",
			{ fixes: [fix(false), fix(true)], summary: { advice: [group("Unison", true), group("Filters")] } },
			[
				"The fixes ticked for you don't change how the song sounds. Untick anything you'd rather keep as it is.",
				"Change these in the song on the Deluge. Heaviest first: open one to see what to do.",
			],
		],
		[
			"optional fixes only, every setting taken care of",
			{ fixes: [fix(false)], summary: { advice: [group("Unison", true)] } },
			["Nothing needs fixing. These are optional, and change the sound.", "Nothing left to change: the ticked fixes take care of it."],
		],
	],
	(t) => [t.fixesIntro, t.adviceIntro],
);

test("a fix box's size line: about the same within 5%, as the verdict", () => {
	assert.equal(fileSizeText(1e6, 5e5, false), "1.00 MB, unchanged");
	assert.equal(fileSizeText(1e6, 960_000, true), "1.00 MB, about the same size");
	assert.equal(fileSizeText(1e6, 1_050_000, true), "1.00 MB, about the same size");
	assert.equal(fileSizeText(1e6, 940_000, true), "1.00 MB → about 940 KB");
	assert.equal(fileSizeText(40044, 80044, true), "40 KB → about 80 KB");
});
