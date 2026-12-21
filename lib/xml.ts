// A tolerant XML reader for the Deluge's files, and in-place edits.
//
// The firmware's reader (src/deluge/storage/Deserializer.cpp) accepts any field as an attribute or as a child element
// with text, several top-level elements (official firmware writes <firmwareVersion> before <song>), raw '&' (it
// neither escapes nor decodes entities), either quote style, and CP437 bytes. DOMParser rejects most of that, so this
// scans the text itself and records where every value sits. Work on the file decoded as latin1, so string indices are
// byte offsets, and edit by splicing new values into the original text: nothing is ever re-serialized.
//
// Format-agnostic: the tree (parseXml), a field in either form (field), the node helpers (child, walk, ancestor) and the
// splice (spliceText). What a song holds is read in songxml.ts.

/** Where a value sits in the song text (latin1, so string indices are byte offsets). */
export interface Span {
	start: number;
	end: number;
}

export interface SpanValue extends Span {
	value: string;
}

/** An element of the light tree parseXml builds. */
export interface XmlNode {
	name: string;
	start: number;
	end: number;
	attrs: Map<string, SpanValue>;
	children: XmlNode[];
	text: SpanValue | null;
	parent: XmlNode | null;
	contentStart: number;
	contentEnd: number;
}

/** A field as an attribute or a child element's text. start -1: an element with no content to write into. */
export interface Field extends SpanValue {
	form: "attr" | "element";
}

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

export const child = (node: XmlNode, name: string): XmlNode | null => node.children.find((c) => c.name === name) || null;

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

export function* walk(node: XmlNode): Generator<XmlNode> {
	yield node;
	for (const c of node.children) yield* walk(c);
}

export const ancestor = (node: XmlNode, names: string[]): XmlNode | null => {
	for (let p = node.parent; p; p = p.parent) if (names.includes(p.name)) return p;
	return null;
};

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
