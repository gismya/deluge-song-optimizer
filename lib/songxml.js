// A tolerant scanner for Deluge song XML, and in-place edits.
//
// The firmware's reader (src/deluge/storage/Deserializer.cpp) accepts any field as an attribute or as a child element
// with text, several top-level elements (official firmware writes <firmwareVersion> before <song>), raw '&' (it
// neither escapes nor decodes entities), either quote style, and CP437 bytes. DOMParser rejects most of that, so this
// scans the text itself and records where every value sits. Work on the file decoded as latin1, so string indices are
// byte offsets, and edit by splicing new values into the original text: nothing is ever re-serialized.

const WS = /\s/;

/** Parse into a light tree. Node: {name, start, end, attrs: Map name->{value,start,end}, children, text, parent}. */
export function parseXml(t) {
	const roots = [];
	const stack = [];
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
			while (a < b && WS.test(t[a])) a++;
			while (b > a && WS.test(t[b - 1])) b--;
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
		while (j < n && !WS.test(t[j]) && t[j] !== ">" && t[j] !== "/") j++;
		const node = {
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
			while (j < n && WS.test(t[j])) j++;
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
			while (j < n && !WS.test(t[j]) && t[j] !== "=" && t[j] !== ">" && t[j] !== "/") j++;
			const name = t.slice(a0, j);
			while (j < n && WS.test(t[j])) j++;
			if (t[j] !== "=") {
				if (j === a0) j++; // a stray character: step over it
				continue;
			}
			j++;
			while (j < n && WS.test(t[j])) j++;
			const q = t[j];
			if (q === '"' || q === "'") {
				const e = t.indexOf(q, j + 1);
				const end = e < 0 ? n : e;
				node.attrs.set(name, { value: t.slice(j + 1, end), start: j + 1, end });
				j = end + 1;
			} else {
				const v0 = j;
				while (j < n && !WS.test(t[j]) && t[j] !== ">") j++;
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

const child = (node, name) => node.children.find((c) => c.name === name) || null;

/** A field as an attribute or a child element's text: {value, start, end, form} or null. */
export function field(node, name) {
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

function* walk(node) {
	yield node;
	for (const c of node.children) yield* walk(c);
}

const ancestor = (node, names) => {
	for (let p = node.parent; p; p = p.parent) if (names.includes(p.name)) return p;
	return null;
};

/** Parse a param value: "0x80000000" (int32), "-2147483648", or "1:30000000"-style automation (its first value). */
export function paramValue(s) {
	if (s == null) return null;
	let v = String(s).trim();
	if (v.includes(":")) v = v.split(":")[1].slice(0, 8);
	if (/^0x[0-9a-f]+$/i.test(v)) return parseInt(v, 16) | 0;
	if (/^[0-9A-F]{8}$/.test(v)) return parseInt(v, 16) | 0;
	if (/^-?\d+$/.test(v)) return parseInt(v, 10);
	return null;
}

const POSITIONS = ["startSamplePos", "endSamplePos", "startLoopPos", "endLoopPos"];
const SOUND_TAGS = ["sound", "synth"];
const OSC_TAGS = ["osc1", "osc2"];

function readPositions(node) {
	const out = {};
	if (!node) return out;
	for (const k of POSITIONS) {
		const f = field(node, k);
		if (f && f.start >= 0 && /^-?\d+$/.test(f.value.trim())) out[k] = { value: parseInt(f.value, 10), start: f.start, end: f.end };
	}
	return out;
}

function soundName(s, index) {
	return (
		field(s, "name")?.value ||
		field(s, "presetName")?.value ||
		(ancestor(s, ["kit"]) ? `kit row ${index + 1}` : `synth ${index + 1}`)
	);
}

function soundInfo(s, index) {
	const val = (name) => field(s, name)?.value;
	const oscs = OSC_TAGS.map((o) => child(s, o)).filter(Boolean);
	const oscTypes = oscs.map((o) => field(o, "type")?.value || "");
	const unison = child(s, "unison");
	const arp = child(s, "arpeggiator");
	const arpMode = field(arp, "mode")?.value || field(arp, "arpMode")?.value || "off";
	let release = null;
	for (const n of walk(s)) {
		if (n !== s && SOUND_TAGS.includes(n.name)) continue;
		if (n.name === "envelope1") release = paramValue(field(n, "release")?.value) ?? release;
		const r = n.attrs.get("env1Release");
		if (r) release = paramValue(r.value) ?? release;
	}
	const sampleOscs = oscs.filter((o) => (field(o, "type")?.value || "sample") === "sample");
	return {
		name: soundName(s, index),
		node: s,
		inKit: !!ancestor(s, ["kit"]),
		polyphonic: val("polyphonic") || "auto",
		mode: val("mode") || "subtractive",
		voicePriority: val("voicePriority") != null ? parseInt(val("voicePriority"), 10) : 1,
		maxVoices: val("maxVoices") != null ? parseInt(val("maxVoices"), 10) : null,
		lpfMode: val("lpfMode") || "",
		modFXType: val("modFXType") || "none",
		dx7EngineMode: val("dx7enginemode") ?? null,
		oscTypes,
		unison: unison ? parseInt(field(unison, "num")?.value || "1", 10) : 1,
		unisonSpread: unison ? paramValue(field(unison, "spread")?.value) || 0 : 0,
		arp: arpMode !== "off",
		release,
		timeStretch: sampleOscs.some(
			(o) =>
				field(o, "timeStretchEnable")?.value === "1" ||
				(paramValue(field(o, "timeStretchAmount")?.value) || 0) !== 0 ||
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
export function scanSong(text) {
	const { roots } = parseXml(text);
	const song = roots.find((r) => r.name === "song") || roots[roots.length - 1];
	const fwRoot = roots.find((r) => r.name === "firmwareVersion");
	const firmwareVersion = field(song, "firmwareVersion")?.value || fwRoot?.text?.value || null;
	const refs = [];
	const sounds = [];
	const soundByNode = new Map();
	const audioClips = [];
	if (!song) return { firmwareVersion, refs, sounds, audioClips };

	let si = 0;
	for (const n of walk(song)) {
		if (SOUND_TAGS.includes(n.name)) {
			const info = soundInfo(n, si++);
			sounds.push(info);
			soundByNode.set(n, info);
		}
	}
	for (const n of walk(song)) {
		let attr = null;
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
		let context;
		if (n.name === "audioClip") {
			const name = field(n, "trackName")?.value || field(n, "clipName")?.value || "audio clip";
			context = { kind: "audioClip", name };
			audioClips.push({
				name,
				node: n,
				path: f.value,
				pitchSpeedIndependent: field(n, "pitchSpeedIndependent")?.value === "1",
			});
		} else {
			const s = SOUND_TAGS.includes(n.name) ? n : ancestor(n, SOUND_TAGS);
			const info = soundByNode.get(s);
			context = { kind: "sound", name: info ? info.name : "?", inKit: info?.inKit || false };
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
	return { firmwareVersion, refs, sounds, audioClips };
}

/** Replace [{start, end, value}] spans in text. Edits must not overlap. */
export function spliceText(text, edits) {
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
