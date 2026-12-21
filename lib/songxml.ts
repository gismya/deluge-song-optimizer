// A tolerant scanner for Deluge song XML, and in-place edits.
//
// The firmware's reader (src/deluge/storage/Deserializer.cpp) accepts any field as an attribute or as a child element
// with text, several top-level elements (official firmware writes <firmwareVersion> before <song>), raw '&' (it
// neither escapes nor decodes entities), either quote style, and CP437 bytes. DOMParser rejects most of that, so this
// scans the text itself and records where every value sits. Work on the file decoded as latin1, so string indices are
// byte offsets, and edit by splicing new values into the original text: nothing is ever re-serialized.

import type {
	AnalogDelay,
	AudioClipInfo,
	ClipInfo,
	DelayState,
	Envelope,
	Field,
	FilterUse,
	Note,
	Positions,
	PositionName,
	RefContext,
	SongRef,
	SongScan,
	Sound,
	XmlNode,
} from "./types.ts";

const WS = /\s/;

/** Parse into a light tree. Node: {name, start, end, attrs: Map name->{value,start,end}, children, text, parent}. */
export function parseXml(t: string): { roots: XmlNode[] } {
	const roots: XmlNode[] = [];
	const stack: XmlNode[] = [];
	let i = 0;
	const n = t.length;
	while (i < n) {
		const lt = t.indexOf("<", i);
		if (lt < 0) break;
		const top = stack[stack.length - 1];
		if (top && top.children.length === 0 && top.text === null) {
			// element text: the first run of text inside the element, trimmed
			let a = i,
				b = lt;
			while (a < b && WS.test(t.charAt(a))) a++;
			while (b > a && WS.test(t.charAt(b - 1))) b--;
			if (b > a) top.text = { value: t.slice(a, b), start: a, end: b };
		}
		if (t.startsWith("<?", lt)) {
			const e = t.indexOf("?>", lt);
			i = e < 0 ? n : e + 2;
			continue;
		}
		if (t.startsWith("<!--", lt)) {
			const e = t.indexOf("-->", lt);
			i = e < 0 ? n : e + 3;
			continue;
		}
		if (t.startsWith("<!", lt)) {
			const e = t.indexOf(">", lt);
			i = e < 0 ? n : e + 1;
			continue;
		}
		if (t[lt + 1] === "/") {
			// closing tags close by depth; the firmware doesn't check their names either
			const e = t.indexOf(">", lt);
			const node = stack.pop();
			if (node) {
				node.contentEnd = lt;
				node.end = e < 0 ? n : e + 1;
			}
			i = e < 0 ? n : e + 1;
			continue;
		}
		// opening tag
		let j = lt + 1;
		while (j < n && !WS.test(t.charAt(j)) && t[j] !== ">" && t[j] !== "/") j++;
		const node: XmlNode = {
			name: t.slice(lt + 1, j),
			start: lt,
			end: -1,
			attrs: new Map(),
			children: [],
			text: null,
			parent: top || null,
			contentStart: -1,
			contentEnd: -1,
		};
		let closed = false;
		while (j < n) {
			while (j < n && WS.test(t.charAt(j))) j++;
			if (t[j] === ">") {
				j++;
				break;
			}
			if (t[j] === "/" && t[j + 1] === ">") {
				j += 2;
				closed = true;
				break;
			}
			const a0 = j;
			while (j < n && !WS.test(t.charAt(j)) && t[j] !== "=" && t[j] !== ">" && t[j] !== "/") j++;
			const name = t.slice(a0, j);
			while (j < n && WS.test(t.charAt(j))) j++;
			if (t[j] !== "=") {
				if (j === a0) j++; // a stray character: step over it
				continue;
			}
			j++;
			while (j < n && WS.test(t.charAt(j))) j++;
			const q = t[j];
			if (q === '"' || q === "'") {
				const e = t.indexOf(q, j + 1);
				const end = e < 0 ? n : e;
				node.attrs.set(name, { value: t.slice(j + 1, end), start: j + 1, end });
				j = end + 1;
			} else {
				const v0 = j;
				while (j < n && !WS.test(t.charAt(j)) && t[j] !== ">") j++;
				node.attrs.set(name, { value: t.slice(v0, j), start: v0, end: j });
			}
		}
		if (top) top.children.push(node);
		else roots.push(node);
		node.contentStart = j;
		if (closed) node.end = j;
		else stack.push(node);
		i = j;
	}
	return { roots };
}

const child = (node: XmlNode, name: string): XmlNode | null => node.children.find((c) => c.name === name) || null;

/** A field as an attribute or a child element's text: {value, start, end, form} or null. */
export function field(node: XmlNode | null | undefined, name: string): Field | null {
	if (!node) return null;
	const a = node.attrs.get(name);
	if (a) return { ...a, form: "attr" };
	const c = child(node, name);
	if (!c) return null;
	if (c.text) return { ...c.text, form: "element" };
	if (c.contentStart >= 0 && c.contentEnd >= c.contentStart)
		return { value: "", start: c.contentStart, end: c.contentStart, form: "element" };
	return { value: "", start: -1, end: -1, form: "element" };
}

function* walk(node: XmlNode): Generator<XmlNode> {
	yield node;
	for (const c of node.children) yield* walk(c);
}

const ancestor = (node: XmlNode, names: string[]): XmlNode | null => {
	for (let p = node.parent; p; p = p.parent) if (names.includes(p.name)) return p;
	return null;
};

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const int32 = (hex: string): number => parseInt(hex, 16) | 0;

/**
 * A param string's values: [the value, then each automation node's value], or null. The firmware writes:
 * - "0x" + 8 hex digits, then 16 per automation node: its value (8) and position (8) (modulation/automation/
 *   auto_param.cpp:2050-2077, 1.3);
 * - "1:" + the clip value (8 hex digits, or "w" + 16), then per node its position (8 hex digits) and its offset from
 *   the clip value, encoded the same way (auto_param_storage.cpp writeLayeredToFile, 1.4 on);
 * - a plain decimal (old files, and a few settings).
 * So a value is automated when there's more than one; a ":" alone doesn't say so.
 */
export function paramValues(s: string | null | undefined): [number, ...number[]] | null {
	if (s == null) return null;
	const v = String(s).trim();
	if (/^0x[0-9a-f]{9,}$/i.test(v)) {
		const out: [number, ...number[]] = [int32(v.slice(2, 10))];
		for (let i = 10; i + 16 <= v.length; i += 16) out.push(int32(v.slice(i, i + 8)));
		return out;
	}
	if (/^0x[0-9a-f]+$/i.test(v)) return [int32(v.slice(2))];
	if (v.startsWith("1:")) {
		let i = 2;
		const read = () => {
			if (v[i] === "w") {
				const n = Number(BigInt.asIntN(64, BigInt(`0x${v.slice(i + 1, i + 17)}`)));
				i += 17;
				return n;
			}
			const n = int32(v.slice(i, i + 8));
			i += 8;
			return n;
		};
		if (!/^[0-9a-f]{8}|^w[0-9a-f]{16}/i.test(v.slice(2))) return null;
		const clip = read();
		const clamp = (n: number) => Math.min(INT32_MAX, Math.max(INT32_MIN, n));
		const out: [number, ...number[]] = [clamp(clip)];
		while (i + 16 <= v.length) {
			i += 8; // the node's position
			out.push(clamp(clip + read()));
		}
		return out;
	}
	if (/^[0-9A-F]{8}$/.test(v)) return [int32(v)];
	if (/^-?\d+$/.test(v)) return [parseInt(v, 10)];
	return null;
}

/** A param's value (the one it sits at without automation), or null. */
export const paramValue = (s: string | null | undefined): number | null => paramValues(s)?.[0] ?? null;

const POSITIONS: PositionName[] = ["startSamplePos", "endSamplePos", "startLoopPos", "endLoopPos"];
const SOUND_TAGS = ["sound", "synth"];
const OSC_TAGS = ["osc1", "osc2"];

function readPositions(node: XmlNode | null): Positions {
	const out: Positions = {};
	if (!node) return out;
	for (const k of POSITIONS) {
		const f = field(node, k);
		if (f && f.start >= 0 && /^-?\d+$/.test(f.value.trim())) out[k] = { value: parseInt(f.value, 10), start: f.start, end: f.end };
	}
	return out;
}

function soundName(s: XmlNode, index: number): string {
	return (
		field(s, "name")?.value ||
		field(s, "presetName")?.value ||
		(ancestor(s, ["kit"]) ? `kit row ${index + 1}` : `synth ${index + 1}`)
	);
}

// Pitch sources that change during a note. With one patched to pitch, or with portamento, the firmware skips its cache
// of resampled audio (voice.cpp:2131-2180), and a pitch that moves mid-note drops the cache (voice_sample.cpp:430-439):
// every voice is resampled live. Velocity and note set the pitch once per note, so the cache still works for them.
const PITCH_MOVERS: Record<string, string> = {
	envelope1: "envelope 1",
	envelope2: "envelope 2",
	envelope3: "envelope 3",
	envelope4: "envelope 4",
	lfo1: "LFO 1",
	lfo2: "LFO 2",
	lfo3: "LFO 3",
	lfo4: "LFO 4",
	random: "random",
	aftertouch: "aftertouch",
	compressor: "sidechain",
	x: "MPE X",
	y: "MPE Y",
};
const PITCH_TARGETS: Record<string, number[]> = { pitch: [0, 1], oscAPitch: [0], oscBPitch: [1] };
const PARAM_MIN = -2147483648;

// Whether a filter runs on every voice, and what keeps it on: "set" (FREQUENCY away from open), "morph", "cable",
// "expression" (only cables from X, Y or aftertouch: at 0, so doing nothing, unless a controller sends them: an MPE
// controller or an external mod wheel, model/instrument/melodic_instrument.cpp:358-391; the default patch has Y to the
// LPF, processing/sound/sound.cpp:271-294), "drive" (the LPF's Drive mode always runs), or null. As the firmware decides it (processing/sound/sound.cpp:2526-2537):
// the LPF runs unless FREQUENCY is at 0x7FFFFFD2 or above, MORPH at its minimum and nothing patched to FREQUENCY; the
// HPF unless FREQUENCY and MORPH are at their minimum and nothing is patched. MODE OFF switches one off
// (model/voice/voice.cpp:997-998). Any root (the sound's params, each clip's) and any automation value counts.
const LPF_OPEN = 0x7fffffd2;
function filterUse(roots: XmlNode[], mode: string | undefined, k: "lpf" | "hpf"): FilterUse {
	if (mode === "Off") return null;
	if (k === "lpf" && mode === "24dBDrive") return "drive";
	const used: { set: boolean; morph: boolean; cables: PatchCable[] } = { set: false, morph: false, cables: [] };
	const values = (n: XmlNode, name: string, attr: string) => paramValues(n.attrs.get(name)?.value ?? (n.name === name ? n.text?.value : null) ?? (n.name === k ? n.attrs.get(attr)?.value : null)) || [];
	for (const root of roots) {
		for (const n of walkOwn(root)) {
			used.set ||= values(n, `${k}Frequency`, "frequency").some((x) => (k === "lpf" ? x < LPF_OPEN : x !== PARAM_MIN));
			used.morph ||= values(n, `${k}Morph`, "morph").some((x) => x > PARAM_MIN);
		}
		used.cables.push(...patchCables(root).filter((c) => c.amount && (c.destination === `${k}Frequency` || c.destination === `${k}Morph`)));
	}
	if (used.set) return "set";
	if (used.morph) return "morph";
	if (!used.cables.length) return null;
	return used.cables.every((c) => c.source !== undefined && ["x", "y", "aftertouch"].includes(c.source)) ? "expression" : "cable";
}

/** Every value a param takes under these roots (attribute or element form, with automation). */
function paramAll(roots: XmlNode[], name: string): number[] {
	const out: number[] = [];
	for (const root of roots)
		for (const n of walkOwn(root)) out.push(...(paramValues(n.attrs.get(name)?.value ?? (n.name === name ? n.text?.value : null)) || []));
	return out;
}
const above = (roots: XmlNode[], name: string): boolean => paramAll(roots, name).some((x) => x > PARAM_MIN);
const patchedTo = (roots: XmlNode[], name: string): boolean => roots.some((r) => patchCables(r).some((c) => c.amount && c.destination === name));

// The delay runs while its feedback is above 0 (dsp/delay/delay.cpp:98); ANALOG adds saturation on every sample it
// processes (delay.cpp:330-350), which the docs count among the heaviest things (cpu_and_memory.mdx).
const delayState = (owner: XmlNode, roots: XmlNode[]): DelayState => ({
	analog: field(child(owner, "delay"), "analog")?.value === "1",
	on: above(roots, "delayFeedback") || patchedTo(roots, "delayFeedback"),
});

/** A node's subtree without the sounds nested in it (a kit's rows). */
function* walkOwn(node: XmlNode): Generator<XmlNode> {
	yield node;
	for (const c of node.children) if (!SOUND_TAGS.includes(c.name)) yield* walkOwn(c);
}

/** The node's own patch cables (not the ones inside depthControlledBy): [{source, destination, amount}]. */
interface PatchCable {
	source: string | undefined;
	destination: string | undefined;
	amount: number | null;
}

function patchCables(node: XmlNode): PatchCable[] {
	const out: PatchCable[] = [];
	for (const n of walkOwn(node)) {
		if (n.name !== "patchCable" || n.parent?.name !== "patchCables") continue;
		// with automation, the amount furthest from 0 (a cable that's ever on counts)
		const values = paramValues(field(n, "amount")?.value ?? field(n, "amountLayered")?.value);
		const amount = values ? values.reduce((m, x) => (Math.abs(x) > Math.abs(m) ? x : m), 0) : null;
		out.push({ source: field(n, "source")?.value, destination: field(n, "destination")?.value, amount });
	}
	return out;
}

// A preset's identity as a clip names it: the old slot form becomes "002NAME" plus a sub-slot letter
// (instrument_clip.cpp:2507-2527).
function presetKey(name: string | undefined, slot: string | undefined, subSlot: string | undefined): string {
	let k = name || "";
	if (slot != null && /^\d+$/.test(slot)) k = String(parseInt(slot, 10)).padStart(3, "0") + k;
	const sub = subSlot != null ? parseInt(subSlot, 10) : -1;
	if (sub >= 0 && sub < 26) k += String.fromCharCode(65 + sub);
	return k;
}

// Note data hex: per note 8 hex digits of position and 8 of length (ticks), then velocity and more; the digits per note
// depend on the tag (model/note/note_row.cpp:3363-3541).
const NOTE_HEX = { noteData: 20, noteDataWithLift: 22, noteDataWithIteranceAndFill: 26, noteDataWithSplitProb: 28 };

/** A note row's notes as [[pos, length], ...] in ticks, from any of the hex forms or the old <notes><note> form. */
export function rowNotes(row: XmlNode): Note[] {
	for (const [tag, n] of Object.entries(NOTE_HEX)) {
		const f = field(row, tag);
		if (!f) continue;
		const hex = f.value.trim().replace(/^0x/i, "");
		const out: Note[] = [];
		for (let i = 0; i + 16 <= hex.length; i += n) out.push([parseInt(hex.slice(i, i + 8), 16), Math.max(1, parseInt(hex.slice(i + 8, i + 16), 16))]);
		return out;
	}
	const notes = child(row, "notes");
	if (!notes) return [];
	return notes.children
		.filter((c) => c.name === "note")
		.map((c): Note => [parseInt(field(c, "pos")?.value || "0", 10), Math.max(1, parseInt(field(c, "length")?.value || "1", 10))]);
}

/**
 * Each sound's clips: Map(sound node -> [{clip, params, rows}]). `params` is the clip's soundParams for that sound (the
 * params it plays with), `rows` the note rows it plays. A synth clip names its sound (instrumentPresetName, + folder):
 * all its rows. A kit clip's note row points at the kit's drumIndex-th sound source, counting MIDI and gate rows too.
 */
/** A clip that plays a sound: the clip, the soundParams it plays it with, and its note rows for that sound. */
interface SoundClip {
	clip: XmlNode;
	params: XmlNode | null;
	rows: XmlNode[];
}

function clipsBySound(song: XmlNode): Map<XmlNode, SoundClip[]> {
	const synths = new Map<string, XmlNode>();
	const kits = new Map<string, XmlNode>();
	const add = (map: Map<string, XmlNode>, key: string, node: XmlNode) => map.has(key) || map.set(key, node);
	for (const n of walk(song)) {
		if (n.parent?.name !== "instruments") continue;
		const map = n.name === "kit" ? kits : SOUND_TAGS.includes(n.name) ? synths : null;
		if (!map) continue;
		const key = presetKey(field(n, "presetName")?.value || field(n, "name")?.value, field(n, "presetSlot")?.value, field(n, "presetSubSlot")?.value);
		add(map, `${key}|${field(n, "presetFolder")?.value || ""}`, n);
		add(map, key, n);
	}
	const out = new Map<XmlNode, SoundClip[]>();
	const push = (sound: XmlNode, entry: SoundClip) => {
		const list = out.get(sound);
		if (list) list.push(entry);
		else out.set(sound, [entry]);
	};
	for (const c of walk(song)) {
		if (c.name !== "instrumentClip") continue;
		const key = presetKey(field(c, "instrumentPresetName")?.value, field(c, "instrumentPresetSlot")?.value, field(c, "instrumentPresetSubSlot")?.value);
		const folder = field(c, "instrumentPresetFolder")?.value || "";
		const kit = kits.get(`${key}|${folder}`) || kits.get(key);
		const rows = child(c, "noteRows")?.children.filter((r) => r.name === "noteRow") || [];
		if (kit && rows.some((r) => field(r, "drumIndex"))) {
			const drums = child(kit, "soundSources")?.children || [];
			for (const r of rows) {
				const i = field(r, "drumIndex");
				const d = i && drums[parseInt(i.value, 10)];
				if (d && SOUND_TAGS.includes(d.name)) push(d, { clip: c, params: child(r, "soundParams"), rows: [r] });
			}
			continue;
		}
		const synth = synths.get(`${key}|${folder}`) || synths.get(key);
		if (synth) push(synth, { clip: c, params: child(c, "soundParams"), rows });
	}
	return out;
}

/**
 * Does a clip play a note of this sound (a scanned sound, with its `clips`)? A note in a row that isn't muted: a muted
 * row plays nothing (model/note/note_row.cpp:2153; the firmware's own "won't sound" test,
 * model/clip/instrument_clip.cpp:3234, takes a muted row as an empty one). The voice estimate, the advice and what
 * sends to an effect all ask this.
 */
export const playsNotes = (sound: Pick<Sound, "clips">): boolean => (sound.clips || []).some((c) => c.rows.some((r) => !r.muted && r.notes.length));

/** A clip as the load estimate reads it: its section, loop length and each row's notes. */
function clipInfo({ clip, rows }: SoundClip): ClipInfo {
	const int = (node: XmlNode, name: string) => {
		const v = field(node, name)?.value;
		return v != null && /^-?\d+$/.test(v.trim()) ? parseInt(v, 10) : null;
	};
	return {
		section: int(clip, "section") ?? 0,
		length: int(clip, "length") ?? int(clip, "trackLength") ?? 0,
		rows: rows.map((r) => ({ length: int(r, "length"), muted: field(r, "muted")?.value === "1", notes: rowNotes(r) })),
	};
}

function soundInfo(s: XmlNode, index: number, clips: SoundClip[] = []): Sound {
	const kit = ancestor(s, ["kit"]);
	const extraParams = clips.map((c) => c.params).filter((p) => p !== null);
	const val = (name: string) => field(s, name)?.value;
	const oscs = OSC_TAGS.map((o) => child(s, o)).filter((o) => o !== null);
	const oscTypes = oscs.map((o) => field(o, "type")?.value || "");
	const unison = child(s, "unison");
	// A kit row keeps its arpeggiator in the sound; a synth's is in each clip (model/clip/instrument_clip.cpp:2404,
	// processing/sound/sound.cpp:4263-4267), so a synth arpeggiates if any of its clips does.
	const arpOn = (node: XmlNode) => (field(child(node, "arpeggiator"), "mode")?.value || field(child(node, "arpeggiator"), "arpMode")?.value || "off") !== "off";
	const arp = arpOn(s) || (!kit && clips.some((c) => arpOn(c.clip)));
	// The sound's own params, then each clip's: the longest release and every pitch mover count.
	const paramRoots = [s, ...extraParams];
	// envelope1 from the sound's own params, then each clip's: the longest decay and release, the most sustain.
	const env: Envelope = { decay: null, sustain: null, release: null };
	for (const root of paramRoots)
		for (const n of walkOwn(root))
			for (const k of ["decay", "sustain", "release"] as const) {
				const old = "env1" + k.charAt(0).toUpperCase() + k.slice(1);
				const vs = n.name === "envelope1" ? paramValues(field(n, k)?.value) : paramValues(n.attrs.get(old)?.value);
				if (vs) env[k] = Math.max(env[k] ?? vs[0], ...vs); // automated: its longest setting
			}
	const release = env.release;
	const voicePriority = val("voicePriority");
	const maxVoices = val("maxVoices");
	const sampleOscs = oscs.filter((o) => (field(o, "type")?.value || "sample") === "sample");
	// Oscillators (0 = osc1) playing a sample with the default smooth interpolation.
	const smooth = OSC_TAGS.map((name) => {
		const o = child(s, name);
		const sample = o && (field(o, "type")?.value || "sample") === "sample";
		const hasFile = o && (field(o, "fileName")?.value || child(o, "sampleRanges"));
		return !!(sample && hasFile && field(o, "linearInterpolation")?.value !== "1");
	});
	const movers = new Set<string>();
	for (const root of paramRoots) {
		for (const c of patchCables(root)) {
			const label = c.source === undefined ? undefined : PITCH_MOVERS[c.source];
			const targets = c.destination === undefined ? undefined : PITCH_TARGETS[c.destination];
			if (label && targets && c.amount && targets.some((i) => smooth[i])) movers.add(label);
		}
		for (const n of walkOwn(root)) {
			const p = paramValues(n.attrs.get("portamento")?.value);
			if (n.name !== "modKnob" && p?.some((x) => x !== PARAM_MIN) && smooth.some(Boolean)) movers.add("portamento");
		}
	}
	return {
		name: soundName(s, index),
		node: s,
		inKit: !!kit,
		kitNode: kit,
		kitName: kit ? field(kit, "presetName")?.value || field(kit, "name")?.value || "the kit" : null,
		polyphonic: val("polyphonic") || "auto",
		mode: val("mode") || "subtractive",
		voicePriority: voicePriority != null ? parseInt(voicePriority, 10) : 1,
		maxVoices: maxVoices != null ? parseInt(maxVoices, 10) : null,
		lpfMode: val("lpfMode") || "",
		modFXType: val("modFXType") || "none",
		dx7EngineMode: val("dx7enginemode") ?? null,
		oscTypes,
		unison: unison ? parseInt(field(unison, "num")?.value || "1", 10) : 1,
		unisonSpread: unison ? paramValue(field(unison, "spread")?.value) || 0 : 0,
		// the noise allows note tails and keeps a voice going past its samples (sound.cpp:1936-1945, voice.cpp:1686-1708)
		noise: above(paramRoots, "noiseVolume"),
		arp,
		// The arpeggiator's extra notes (modulation/arpeggiator.cpp:588-616, 1415-1440): RATCHETS split a step into 2, 4
		// or 8 notes and CHORD POLYPHONY adds up to 3 notes to a step, each with its probability above 0. Chords aren't
		// available on kit rows. They may be stored as params or on the arpeggiator itself (arpeggiator.cpp:1796).
		arpNotes: (() => {
			const roots = [...paramRoots, child(s, "arpeggiator"), ...(kit ? [] : clips.map((c) => child(c.clip, "arpeggiator")))].filter((r) => r !== null);
			return {
				ratchets: arp && above(roots, "ratchetAmount") && above(roots, "ratchetProbability"),
				chords: arp && !kit && above(roots, "chordPolyphony") && above(roots, "chordProbability"),
			};
		})(),
		delay: delayState(s, paramRoots),
		filters: { lpf: filterUse(paramRoots, val("lpfMode"), "lpf"), hpf: filterUse(paramRoots, val("hpfMode"), "hpf") },
		release,
		env,
		pitchMovers: [...movers],
		clips: clips.map(clipInfo),
		timeStretch: sampleOscs.some(
			(o) =>
				field(o, "timeStretchEnable")?.value === "1" ||
				(paramValues(field(o, "timeStretchAmount")?.value) || []).some((x) => x !== 0) ||
				field(o, "loopMode")?.value === "3",
		),
		loopModes: sampleOscs.map((o) => field(o, "loopMode")?.value ?? null),
	};
}

/**
 * Scan a song. Returns {firmwareVersion, refs, sounds, audioClips}.
 * ref: {owner, attr, path, span:{start,end}, active, wavetable, positions:{name:{value,start,end}}, context}
 *   active = the firmware loads it (osc type sample/wavetable; sound.cpp:4351-4363), wavetable = a wavetable osc/range.
 */
export function scanSong(text: string): SongScan {
	const { roots } = parseXml(text);
	const song = roots.find((r) => r.name === "song") || roots[roots.length - 1];
	const fwRoot = roots.find((r) => r.name === "firmwareVersion");
	const firmwareVersion = field(song, "firmwareVersion")?.value || fwRoot?.text?.value || null;
	// Samples per tick: timePerTimerTick and its 32-bit fraction (song.cpp:1229-1230).
	const tpt = parseInt(field(song, "timePerTimerTick")?.value || "", 10);
	const samplesPerTick = tpt > 0 ? tpt + (parseInt(field(song, "timerTickFraction")?.value || "0", 10) >>> 0) / 2 ** 32 : null;
	const refs: SongRef[] = [];
	const sounds: Sound[] = [];
	const soundByNode = new Map<XmlNode, Sound>();
	const audioClips: AudioClipInfo[] = [];
	if (!song) return { firmwareVersion, samplesPerTick, refs, sounds, audioClips, reverbSenders: [], analogDelays: [] };

	let si = 0;
	const fromClips = clipsBySound(song);
	for (const n of walk(song)) {
		if (SOUND_TAGS.includes(n.name)) {
			const info = soundInfo(n, si++, fromClips.get(n));
			sounds.push(info);
			soundByNode.set(n, info);
		}
	}
	for (const n of walk(song)) {
		let attr: SongRef["attr"] | null = null;
		if (n.name === "audioClip") attr = "filePath";
		else if ([...OSC_TAGS, "sampleRange", "wavetableRange", "alternate", ...SOUND_TAGS].includes(n.name)) attr = "fileName";
		if (!attr) continue;
		const f = field(n, attr);
		if (!f || f.start < 0) continue;
		let active = true,
			wavetable = n.name === "wavetableRange";
		const osc = OSC_TAGS.includes(n.name) ? n : ancestor(n, OSC_TAGS);
		if (osc && n.name !== "audioClip") {
			const type = field(osc, "type")?.value;
			if (type === "wavetable") wavetable = true;
			if (type && type !== "sample" && type !== "wavetable") active = false;
		}
		let context: RefContext;
		if (n.name === "audioClip") {
			const name = field(n, "trackName")?.value || field(n, "clipName")?.value || "audio clip";
			const endPos = field(n, "endSamplePos");
			context = { kind: "audioClip", name };
			audioClips.push({
				name,
				node: n,
				path: f.value,
				pitchSpeedIndependent: field(n, "pitchSpeedIndependent")?.value === "1",
				section: parseInt(field(n, "section")?.value || "0", 10) || 0,
				// what decides whether it's stretched in real time (model/clip/audio_clip.cpp:602-675)
				length: parseInt(field(n, "length")?.value ?? field(n, "trackLength")?.value ?? "0", 10) || 0,
				start: parseInt(field(n, "startSamplePos")?.value ?? "0", 10) || 0,
				end: endPos ? parseInt(endPos.value, 10) : null,
				transpose: parseInt(field(n, "transpose")?.value ?? "0", 10) || 0,
				cents: parseInt(field(n, "cents")?.value ?? "0", 10) || 0,
				delay: delayState(n, [n]),
			});
		} else {
			const s = SOUND_TAGS.includes(n.name) ? n : ancestor(n, SOUND_TAGS);
			const info = s ? soundByNode.get(s) : undefined;
			context = { kind: "sound", name: info ? info.name : "?", inKit: info?.inKit || false, soundIndex: info ? sounds.indexOf(info) : -1 };
		}
		const zone = n.name === "audioClip" ? n : child(n, "zone");
		refs.push({
			owner: n.name,
			attr,
			path: f.value,
			span: { start: f.start, end: f.end },
			form: f.form,
			active,
			wavetable,
			positions: readPositions(zone),
			context,
		});
	}
	return { firmwareVersion, samplesPerTick, refs, sounds, audioClips, reverbSenders: reverbSenders(song, soundByNode), analogDelays: analogDelays(song, sounds, audioClips) };
}

/**
 * What sends to the song's reverb: [names]. The reverb runs while anything sounding sends to it, and for 12 s after
 * (processing/engines/audio_engine.cpp:1063-1066, model/mod_controllable/mod_controllable_audio.cpp:272-274), the
 * same cost whatever the number of senders. A sound counts only if a clip plays a note of it; clip params count for
 * their clip's sound or kit, automation as a send.
 */
function reverbSenders(song: XmlNode, soundByNode: Map<XmlNode, Sound>): string[] {
	const OWNERS = [...SOUND_TAGS, "kit", "audioClip", "instrumentClip", "song"];
	const out = new Set<string>();
	for (const n of walk(song)) {
		const raw = n.name === "reverbAmount" ? n.text?.value : n.attrs.get("reverbAmount")?.value;
		if (raw == null) continue;
		if (!paramValues(raw)?.some((x) => x > PARAM_MIN)) continue; // at 0 all the time: no send
		let o: XmlNode | null = n;
		while (o && !OWNERS.includes(o.name)) o = o.parent;
		if (!o) continue;
		if (SOUND_TAGS.includes(o.name)) {
			const info = soundByNode.get(o);
			if (info && playsNotes(info)) out.add(info.name);
		} else if (o.name === "kit") out.add(field(o, "presetName")?.value || field(o, "name")?.value || "a kit");
		else if (o.name === "audioClip") out.add(field(o, "trackName")?.value || field(o, "clipName")?.value || "an audio clip");
		else if (o.name === "instrumentClip") out.add(field(o, "instrumentPresetName")?.value || "a clip");
		else out.add("the song");
	}
	return [...out];
}

/**
 * What runs an analog delay: [{name, sound?}]: sounds that play notes, audio clips, kits (their own delay) and the
 * song's, each with ANALOG on and its delay's feedback above 0.
 */
function analogDelays(song: XmlNode, sounds: Sound[], audioClips: AudioClipInfo[]): AnalogDelay[] {
	const out: AnalogDelay[] = [];
	sounds.forEach((s, i) => {
		if (s.delay.analog && s.delay.on && playsNotes(s)) out.push({ name: s.name, sound: i });
	});
	for (const c of audioClips) if (c.delay.analog && c.delay.on) out.push({ name: `audio clip ${c.name}` });
	// The song's params are in <songParams> (model/song/song.cpp:1304); a kit's own in each of its clips' <kitParams>
	// (model/clip/instrument_clip.cpp:2415), or its <defaultParams>.
	const song_ = delayState(song, [child(song, "songParams")].filter((r) => r !== null));
	if (song_.analog && song_.on) out.push({ name: "the song" });
	for (const n of walk(song)) {
		if (n.name !== "kit") continue;
		const name = field(n, "presetName")?.value || field(n, "name")?.value || "";
		const roots: (XmlNode | null)[] = [child(n, "defaultParams")];
		for (const c of walk(song)) if (c.name === "instrumentClip" && (field(c, "instrumentPresetName")?.value || "") === name) roots.push(child(c, "kitParams"));
		const d = delayState(n, roots.filter((r) => r !== null));
		if (d.analog && d.on) out.push({ name: name || "a kit" });
	}
	return out;
}

/** A new value for a span of the song text. */
export interface SpanEdit {
	start: number;
	end: number;
	value: string;
}

/** Replace [{start, end, value}] spans in text. Edits must not overlap. */
export function spliceText(text: string, edits: readonly SpanEdit[]): string {
	const sorted = [...edits].sort((a, b) => a.start - b.start);
	let out = "",
		at = 0;
	for (const e of sorted) {
		if (e.start < at) throw new Error(`edits overlap at ${e.start}`);
		out += text.slice(at, e.start) + e.value;
		at = e.end;
	}
	return out + text.slice(at);
}
