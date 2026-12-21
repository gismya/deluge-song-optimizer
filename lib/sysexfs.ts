// A client for the Deluge's SysEx file protocol (src/deluge/storage/smsysex.cpp), over an injected transport:
// {send(Uint8Array), onMessage(callback) -> unsubscribe}. No DOM, no Web MIDI: the page wraps Web MIDI ports, the tests
// wrap a fake card, the emulator check wraps a socket.
//
// The wire format, from the firmware (paths under src/deluge/):
//   request  F0 00 21 7B 01 04 <msgId> <JSON> [00 <7-bit packed data>] F7    (io/midi/midi_engine.cpp:868)
//   reply    F0 00 21 7B 01 05 <msgId> <JSON> [00 <7-bit packed data>] F7    (storage/smsysex.cpp:123-128)
// The session reply is the one exception: command 04 and msgId 0 (smsysex.cpp:116-121, 745).
// A request, F0 to F7, must fit the 1024-byte receive buffer, or the firmware drops it without a reply
// (io/midi/midi_device.h:161, midi_engine.cpp:741-745). A read returns at most 1024 bytes (smsysex.cpp:31, 524).
// The firmware handles one queued request at a time, in order (smsysex.cpp:781-854).

import type { CardFs, DirEntry, Progress, ReadOptions } from "./types.ts";

/** A link to the Deluge: send a message, and hear every SysEx message that comes back (returns the unsubscribe). */
export interface Transport {
	send(bytes: Uint8Array): void;
	onMessage(cb: (msg: Uint8Array | ArrayLike<number>) => void): () => void;
}

/** The firmware's reply to a session request: this client's message ids are midMin..midMax. */
export interface SessionInfo {
	sid: number;
	tag: string;
	midBase: number;
	midMin: number;
	midMax: number;
}

/** A folder line as the firmware lists it (smsysex.cpp); a DirEntry (types.ts) adds isDir. */
export interface DirLine {
	name: string;
	size: number;
	date: number;
	time: number;
	attr: number;
}

/** Each request's JSON arguments, by op. */
export interface Requests {
	session: { tag: string };
	ping: Record<string, never>;
	dir: { path: string; offset: number; lines: number };
	open: { path: string; write: number };
	close: { fid: number };
	read: { fid: number; addr: number; size: number };
	write: { fid: number; addr: number; size: number };
	rename: { from: string; to: string };
	delete: { path: string };
	mkdir: { path: string };
}

/** Each reply's JSON body ({"^op": body}), by op, as smsysex.cpp writes it. err: a FatFS result code. */
export interface Replies {
	ping: Record<string, never>;
	dir: { list?: DirLine[]; err: number };
	open: { fid: number; size: number; err: number };
	close: { fid: number; err: number };
	read: { fid: number; addr: number; size: number; err: number };
	write: { fid: number; addr: number; size: number; err: number };
	rename: { from: string; to: string; err: number };
	delete: { err: number };
	mkdir: { path: string; err: number };
}

export type Op = keyof Replies;

/** A message of the file protocol: its command, message id, JSON part and unpacked data. */
export interface DecodedMessage {
	cmd: number;
	msgId: number;
	json: unknown;
	data: Uint8Array | null;
}

export interface SysexFsOptions {
	timeoutMs?: number;
	retries?: number;
	readWindow?: number;
	writeWindow?: number;
	readChunk?: number;
	writeChunk?: number;
	dirLines?: number;
	log?: (line: string) => void;
	session?: boolean;
}

export interface RequestOptions<O extends Op> {
	data?: Uint8Array | null;
	match?: (body: Replies[O], data: Uint8Array | null) => boolean;
	timeoutMs?: number;
	retries?: number;
	path?: string | null;
}

/** A request waiting for its reply (null: its id is reserved, the request not sent yet). */
interface Pending {
	op: Op;
	match(body: unknown, data: Uint8Array | null): boolean;
	resolve(reply: { body: unknown; data: Uint8Array | null } | null): void;
	reject(e: Error): void;
}

export const HEADER = [0xf0, 0x00, 0x21, 0x7b, 0x01];
export const CMD_JSON = 0x04;
export const CMD_JSON_REPLY = 0x05;
export const MAX_REQUEST = 1024;
export const READ_CHUNK = 1024;
// The biggest write whose request fits MAX_REQUEST with any fid and addr is 833 bytes (7 + 58 JSON + 1 + 952 packed
// + 1), but on the desk Deluge a USB write of 757 bytes wrote one byte short (749 wrote whole; the cause isn't known,
// scripts/generative/deluge_files.py USB_BLOCKS). 512 stays well clear; writeFile checks every reply's size anyway.
export const MAX_WRITE_CHUNK = 833;
export const WRITE_CHUNK = 512;
export const DIR_LINES = 25; // MAX_DIR_LINES, smsysex.cpp:21
// Over the DIN port (delugemu's UDP bridge): one request at a time, small enough for its buffers (as
// scripts/generative/deluge_files.py DIN_BLOCKS).
export const DIN_OPTIONS = { readChunk: 512, writeChunk: 320, dirLines: 5, readWindow: 1, writeWindow: 1 };

// FatFS result codes (src/fatfs/ff.h:279-299).
export const FRESULT = [
	"OK",
	"DISK_ERR",
	"INT_ERR",
	"NOT_READY",
	"NO_FILE",
	"NO_PATH",
	"INVALID_NAME",
	"DENIED",
	"EXIST",
	"INVALID_OBJECT",
	"WRITE_PROTECTED",
	"INVALID_DRIVE",
	"NOT_ENABLED",
	"NO_FILESYSTEM",
	"MKFS_ABORTED",
	"TIMEOUT",
	"LOCKED",
	"NOT_ENOUGH_CORE",
	"TOO_MANY_OPEN_FILES",
	"INVALID_PARAMETER",
] as const;
/** FatFS result names to their codes: FR.NO_FILE is 4. A name that isn't one is a type error. */
type ResultCodes<T extends readonly string[]> = { readonly [I in keyof T as I extends `${number}` ? T[I] : never]: I extends `${infer N extends number}` ? N : never };
export const FR = Object.fromEntries(FRESULT.map((n, i) => [n, i])) as ResultCodes<typeof FRESULT>;

const FR_TEXT: Partial<Record<number, string>> = {
	[FR.NO_FILE]: "no such file",
	[FR.NO_PATH]: "no such folder",
	[FR.INVALID_NAME]: "invalid name",
	[FR.DENIED]: "access denied (a folder that isn't empty, a full folder, or a read-only file)",
	[FR.EXIST]: "already exists",
	[FR.INVALID_OBJECT]: "the file handle isn't open (the Deluge closed it: it keeps at most 4 open)",
	[FR.WRITE_PROTECTED]: "the card is write-protected",
	[FR.NOT_ENABLED]: "unknown file handle (the Deluge closed it: it keeps at most 4 open)",
	[FR.NOT_ENOUGH_CORE]: "the Deluge is out of memory",
	[FR.DISK_ERR]: "SD card error",
	[FR.NOT_READY]: "no SD card",
};

/** An error's FatFS code (SysexFsError.code), or undefined: what a caller compares with FR. */
export const codeOf = (e: unknown): unknown => (typeof e === "object" && e !== null && "code" in e ? e.code : undefined);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export class SysexFsError extends Error {
	op: string;
	path: string | null;
	code: number | null;
	constructor(op: string, path: string | null, { code = null, message = null }: { code?: number | null; message?: string | null } = {}) {
		const name: string | number = FRESULT[code ?? -1] ?? code ?? "?";
		const what = message ?? (code != null ? `${FR_TEXT[code] ?? `error ${name}`} (FR_${name})` : "failed");
		super(`${op}${path ? ` ${path}` : ""}: ${what}`);
		this.name = "SysexFsError";
		this.op = op;
		this.path = path;
		this.code = code;
	}
}

export class SysexTimeoutError extends SysexFsError {
	constructor(op: string, path: string | null, tries: number) {
		super(op, path, { message: `no reply from the Deluge after ${tries} tr${tries === 1 ? "y" : "ies"}` });
		this.name = "SysexTimeoutError";
	}
}

// ---- 7-bit packing (util/pack.c; the Sequential "packed data format") ----

/** 7 bytes -> 8: a byte of their high bits (bit i = byte i), then the 7 low halves. A short last group is fine. */
export function pack7(src: Uint8Array): Uint8Array {
	const groups = Math.ceil(src.length / 7);
	const out = new Uint8Array(src.length + groups);
	for (let g = 0, o = 0; g < groups; g++) {
		const n = Math.min(7, src.length - g * 7);
		let hi = 0;
		for (let j = 0; j < n; j++) {
			const b = src[g * 7 + j]!;
			out[o + 1 + j] = b & 0x7f;
			if (b & 0x80) hi |= 1 << j;
		}
		out[o] = hi;
		o += n + 1;
	}
	return out;
}

export function unpack7(src: Uint8Array): Uint8Array {
	const groups = Math.ceil(src.length / 8);
	const out = new Uint8Array(Math.max(0, src.length - groups));
	for (let g = 0, o = 0; g < groups; g++) {
		const hi = src[g * 8]!;
		const n = Math.min(7, src.length - g * 8 - 1);
		for (let j = 0; j < n; j++) out[o++] = src[g * 8 + 1 + j]! | (hi & (1 << j) ? 0x80 : 0);
	}
	return out;
}

/** The bytes a request takes on the wire: 5 + 2 + JSON + (1 + packed) + 1. */
export const packedLength = (n: number): number => n + Math.ceil(n / 7);

// ---- framing ----

const ascii7 = (text: string, op: string): Uint8Array => {
	const out = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		// SysEx carries 7-bit bytes only; the firmware reads paths as raw bytes (code page 437) with no escape for more.
		if (c > 0x7f) throw new SysexFsError(op, text, { message: "a name with a non-ASCII character can't be sent over SysEx" });
		out[i] = c;
	}
	return out;
};

/** A request's JSON: one op and its arguments, {open: {...}}. */
export type RequestJson = { [O in keyof Requests]: { [K in O]: Requests[O] } }[keyof Requests];

/** One request message. json: {open: {...}}, data: optional Uint8Array (a write's block). */
export function encodeRequest(msgId: number, json: RequestJson, data: Uint8Array | null = null): Uint8Array {
	const op = Object.keys(json)[0] ?? "?";
	const text = ascii7(JSON.stringify(json), op);
	const packed = data ? pack7(data) : null;
	const out = new Uint8Array(HEADER.length + 2 + text.length + (packed ? 1 + packed.length : 0) + 1);
	out.set(HEADER, 0);
	out[5] = CMD_JSON;
	out[6] = msgId & 0x7f;
	out.set(text, 7);
	let o = 7 + text.length;
	if (packed) {
		out[o++] = 0;
		out.set(packed, o);
		o += packed.length;
	}
	out[o] = 0xf7;
	return out;
}

/** A reply message -> {cmd, msgId, json, data} or null if it isn't a file-protocol message. */
export function decodeMessage(msg: Uint8Array): DecodedMessage | null {
	if (msg.length < 9 || msg[msg.length - 1] !== 0xf7) return null;
	for (let i = 0; i < HEADER.length; i++) if (msg[i] !== HEADER[i]) return null;
	const cmd = msg[5];
	if (cmd !== CMD_JSON && cmd !== CMD_JSON_REPLY) return null;
	let end = 7;
	while (end < msg.length - 1 && msg[end] !== 0) end++;
	let text = "";
	for (let i = 7; i < end; i++) text += String.fromCharCode(msg[i]!);
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return null;
	}
	const data = end < msg.length - 1 ? unpack7(msg.subarray(end + 1, msg.length - 1)) : null;
	return { cmd, msgId: msg[6]!, json, data };
}

/** Turns a raw MIDI byte stream (a socket, a serial port) into whole SysEx messages. Real-time bytes are skipped. */
export class SysexFramer {
	buf: number[];
	inSysex: boolean;
	max: number;
	constructor(maxLength = 1 << 20) {
		this.buf = [];
		this.inSysex = false;
		this.max = maxLength;
	}
	push(bytes: Iterable<number>): Uint8Array[] {
		const out: Uint8Array[] = [];
		for (const b of bytes) {
			if (b >= 0xf8) continue; // real-time: may sit anywhere, even inside a SysEx
			if (b === 0xf0) {
				this.buf = [b];
				this.inSysex = true;
			} else if (b === 0xf7) {
				if (this.inSysex) out.push(Uint8Array.from([...this.buf, b]));
				this.inSysex = false;
				this.buf = [];
			} else if (b & 0x80) {
				this.inSysex = false; // another status byte ends a SysEx
				this.buf = [];
			} else if (this.inSysex) {
				if (this.buf.length < this.max) this.buf.push(b);
			}
		}
		return out;
	}
}

// ---- the client ----

const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** "/SONGS/X.XML" from "SONGS/X.XML", "/SONGS/X.XML" or "SONGS\\X.XML". */
export const devicePath = (p: string): string => "/" + String(p).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
const parentOf = (p: string): string => {
	const d = devicePath(p);
	return d.slice(0, d.lastIndexOf("/")) || "/";
};
const baseOf = (p: string): string => devicePath(p).slice(devicePath(p).lastIndexOf("/") + 1);

export class SysexFs implements CardFs {
	t: Transport;
	timeoutMs: number;
	retries: number;
	readWindow: number;
	writeWindow: number;
	writeChunk: number;
	readChunk: number;
	dirLines: number;
	log: (line: string) => void;
	useSession: boolean;
	pending: Map<number, Pending | null>;
	quarantine: Map<number, number>;
	ids: number[];
	nextId: number;
	lastFid: number;
	sessionWaiter: ((session: SessionInfo) => void) | null;
	stats: { bytesRead: number; bytesWritten: number; retries: number; requests: number };
	unsubscribe: () => void;
	connected?: boolean;
	/** The session the firmware gave (null: it didn't answer; undefined: not asked). */
	session?: SessionInfo | null;
	/**
	 * transport: {send(Uint8Array), onMessage(cb) -> unsubscribe}
	 * opts: timeoutMs (per try), retries (extra tries after a lost reply), readWindow / writeWindow (requests in flight),
	 *       readChunk / writeChunk / dirLines (per request), log (fn), session (false: don't ask for a session id).
	 *       The defaults suit USB. The DIN port has a 512-byte receive ring and drops a reply that doesn't fit its
	 *       1024-byte send buffer (src/definitions.h:72-74, io/midi/cable_types/din.cpp:61): use DIN_OPTIONS there.
	 */
	constructor(transport: Transport, opts: SysexFsOptions = {}) {
		this.t = transport;
		this.timeoutMs = opts.timeoutMs ?? 3000;
		this.retries = opts.retries ?? 3;
		// 2 read replies of 1242 bytes fit the Deluge's USB send ring (1024 packets of 3 bytes); 4 don't, and it drops
		// the rest (midi_device_manager.h:42, midi_device_manager.cpp:692-695)
		this.readWindow = opts.readWindow ?? 2;
		this.writeWindow = opts.writeWindow ?? 2;
		this.writeChunk = Math.min(opts.writeChunk ?? WRITE_CHUNK, MAX_WRITE_CHUNK);
		this.readChunk = Math.min(opts.readChunk ?? READ_CHUNK, READ_CHUNK);
		this.dirLines = Math.min(opts.dirLines ?? DIR_LINES, DIR_LINES);
		this.log = opts.log ?? (() => {});
		this.useSession = opts.session ?? true;
		this.pending = new Map(); // msgId -> {match, resolve}
		this.quarantine = new Map(); // msgId -> time until which it isn't reused (its reply may still come late)
		this.ids = [1, 2, 3, 4, 5, 6, 7];
		this.nextId = 0;
		this.lastFid = 0;
		this.sessionWaiter = null;
		this.stats = { bytesRead: 0, bytesWritten: 0, retries: 0, requests: 0 };
		this.unsubscribe = this.t.onMessage((m) => this.#onMessage(m));
	}

	close() {
		this.unsubscribe();
		for (const p of this.pending.values()) p?.reject(new SysexFsError("close", null, { message: "connection closed" }));
		this.pending.clear();
	}

	#onMessage(raw: Uint8Array | ArrayLike<number>): void {
		const m = decodeMessage(raw instanceof Uint8Array ? raw : Uint8Array.from(raw));
		if (!m) return;
		const json = isRecord(m.json) ? m.json : {};
		if (m.cmd === CMD_JSON && json["^session"]) {
			// the Deluge's JSON: taken to have the shape smsysex.cpp writes
			this.sessionWaiter?.(json["^session"] as SessionInfo);
			return;
		}
		if (m.cmd !== CMD_JSON_REPLY) return;
		const p = this.pending.get(m.msgId);
		if (!p) return; // late reply to a request we gave up on
		const [key] = Object.keys(json);
		if (key !== `^${p.op}`) return; // a stale reply that shares the id
		const body = json[key];
		if (!p.match(body, m.data)) return;
		this.pending.delete(m.msgId);
		p.resolve({ body, data: m.data });
	}

	/** A session gives this client its own message ids (smsysex.cpp:715-754); older firmware may not answer. */
	async connect(): Promise<SessionInfo | null | undefined> {
		if (this.connected) return this.session;
		if (this.useSession) {
			const got = new Promise<SessionInfo>((resolve) => (this.sessionWaiter = resolve));
			for (let i = 0; i < 2 && !this.session; i++) {
				this.t.send(encodeRequest(0, { session: { tag: "song-optimizer" } }));
				this.session = await Promise.race([got, delay(this.timeoutMs).then(() => null)]);
			}
			this.sessionWaiter = null;
			if (this.session) {
				const { midMin, midMax } = this.session;
				this.ids = [];
				for (let id = midMin; id <= midMax; id++) this.ids.push(id);
			}
		}
		this.connected = true;
		await this.ping();
		return this.session;
	}

	async #freeId(): Promise<number> {
		for (;;) {
			const t = now();
			// the ids from nextId on, round to the start
			const order = [...this.ids.slice(this.nextId), ...this.ids.slice(0, this.nextId)];
			for (const [i, id] of order.entries()) {
				if (this.pending.has(id) || (this.quarantine.get(id) ?? 0) > t) continue;
				this.nextId = (this.nextId + i + 1) % this.ids.length;
				// Reserve it now: the caller resumes a microtask later, and another request may look for an id first
				// (several replies in one read resume several readers). Without this two requests could share an id,
				// and the first would wait forever.
				this.pending.set(id, null);
				return id;
			}
			await delay(5);
		}
	}

	/**
	 * One request with retries. op: the JSON key; args: its object; data: a write's block.
	 * match(body, data): is this reply ours (guards against a late reply on a reused id).
	 * Returns {body, data, tries}. Throws SysexTimeoutError after 1 + retries lost replies.
	 */
	async request<O extends Op>(
		op: O,
		args: Requests[O],
		{ data = null, match = () => true, timeoutMs = this.timeoutMs, retries = this.retries, path = null }: RequestOptions<O> = {},
	): Promise<{ body: Replies[O]; data: Uint8Array | null; tries: number }> {
		if (!this.connected) await this.connect();
		// A reply's body is the Deluge's JSON: taken to have the shape smsysex.cpp writes for this op.
		const asReply = (body: unknown) => body as Replies[O];
		// {[op]: args} is this op's request JSON; a computed key widens to a string, so say which
		const msgArgs = { [op]: args } as Record<O, Requests[O]> as RequestJson;
		for (let tries = 1; ; tries++) {
			const id = await this.#freeId();
			const msg = encodeRequest(id, msgArgs, data);
			if (msg.length > MAX_REQUEST) {
				this.pending.delete(id);
				throw new SysexFsError(op, path, { message: `request of ${msg.length} bytes is over the Deluge's ${MAX_REQUEST}` });
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			const reply = new Promise<{ body: unknown; data: Uint8Array | null } | null>((resolve, reject) => {
				const entry: Pending = { op, match: (b, d) => match(asReply(b), d), resolve, reject };
				this.pending.set(id, entry);
				timer = setTimeout(() => {
					if (this.pending.get(id) === entry) {
						this.pending.delete(id);
						this.quarantine.set(id, now() + 2 * timeoutMs); // its reply may still come, late
					}
					resolve(null);
				}, timeoutMs);
			});
			this.stats.requests++;
			this.t.send(msg);
			const r = await reply;
			clearTimeout(timer);
			if (r) return { body: asReply(r.body), data: r.data, tries };
			this.log(`${op}${path ? ` ${path}` : ""}: no reply (try ${tries})`);
			if (tries > retries) throw new SysexTimeoutError(op, path, tries);
			this.stats.retries++;
		}
	}

	async ping(): Promise<void> {
		await this.request("ping", {});
	}

	/** Every entry of a folder: [{name, size, date, time, attr, isDir}]. */
	async dir(path: string): Promise<DirEntry[]> {
		const p = devicePath(path);
		const out: DirEntry[] = [];
		for (let offset = 0; ; ) {
			const { body } = await this.request("dir", { path: p, offset, lines: this.dirLines }, { path: p });
			if (body.err) throw new SysexFsError("dir", p, { code: body.err });
			const list = body.list ?? [];
			for (const e of list) {
				if (e.name === "." || e.name === "..") continue;
				out.push({ name: e.name, size: e.size >>> 0, date: e.date, time: e.time, attr: e.attr, isDir: !!(e.attr & 0x10) });
			}
			if (list.length < this.dirLines) return out;
			offset += list.length;
		}
	}

	/** The entry for a path, or null if it doesn't exist (a listing of its folder; case-insensitive, as FatFS). */
	async stat(path: string): Promise<DirEntry | null> {
		let entries;
		try {
			entries = await this.dir(parentOf(path));
		} catch (e) {
			if (codeOf(e) === FR.NO_PATH || codeOf(e) === FR.NO_FILE) return null;
			throw e;
		}
		const want = baseOf(path).toLowerCase();
		return entries.find((e) => e.name.toLowerCase() === want) ?? null;
	}

	async #open(path: string, write: number): Promise<{ fid: number; size: number }> {
		const before = this.lastFid;
		const { body, tries } = await this.request("open", { path, write }, { path, timeoutMs: this.timeoutMs * (write ? 2 : 1) });
		if (body.err || !body.fid) throw new SysexFsError("open", path, { code: body.err || FR.INT_ERR });
		// A retried open: the lost try opened a handle too (fids count up, smsysex.cpp:141). Close it now, before we
		// write anything: closing it later would write its empty directory entry over this file's.
		// Each lost try took at most one fid; fids this client saw are never closed here.
		if (tries > 1) for (let fid = Math.max(before + 1, body.fid - (tries - 1)); fid < body.fid; fid++) await this.#closeQuietly(fid);
		this.lastFid = Math.max(this.lastFid, body.fid);
		return { fid: body.fid, size: body.size >>> 0 };
	}

	async #closeQuietly(fid: number): Promise<void> {
		try {
			await this.request("close", { fid }, { match: (b) => b.fid === fid, retries: 1 });
		} catch {
			/* best effort */
		}
	}

	async #close(fid: number, path: string): Promise<void> {
		const { body } = await this.request("close", { fid }, { match: (b) => b.fid === fid, path });
		if (body.err) throw new SysexFsError("close", path, { code: body.err });
	}

	/**
	 * Read a file, or part of it. opts: start, length (bytes from start; default to the end), onProgress({done, total}),
	 * onOpen({size}) with the whole file's size. Returns a Uint8Array.
	 */
	async readFile(path: string, { start = 0, length = Infinity, onProgress = () => {}, onOpen = () => {} }: ReadOptions = {}): Promise<Uint8Array> {
		const p = devicePath(path);
		const { fid, size } = await this.#open(p, 0);
		onOpen({ size });
		try {
			const end = Math.min(size, start + length);
			const total = Math.max(0, end - start);
			const out = new Uint8Array(total);
			let next = start;
			let done = 0;
			const one = async (addr: number, n: number) => {
				// A reply with less data than its size lost part of itself on the way (the Deluge's USB send ring drops
				// what doesn't fit, io/midi/midi_device_manager.cpp:692-695): ignore it, so it's retried as lost.
				const match = (b: Replies["read"], d: Uint8Array | null) => b.fid === fid && b.addr === addr && (b.err !== 0 || (d?.length ?? 0) >= b.size);
				const { body, data } = await this.request("read", { fid, addr, size: n }, { path: p, match });
				if (body.err) throw new SysexFsError("read", p, { code: body.err });
				if (body.size !== n || !data || data.length < n) throw new SysexFsError("read", p, { message: `short read at ${addr}: ${body.size} of ${n} bytes` });
				out.set(data.subarray(0, n), addr - start);
				done += n;
				this.stats.bytesRead += n;
				onProgress({ done, total });
			};
			const worker = async () => {
				while (next < end) {
					const addr = next;
					const n = Math.min(this.readChunk, end - addr);
					next += n;
					await one(addr, n);
				}
			};
			onProgress({ done: 0, total });
			await Promise.all(Array.from({ length: Math.max(1, Math.min(this.readWindow, Math.ceil(total / this.readChunk))) }, worker));
			return out;
		} finally {
			await this.#closeQuietly(fid);
		}
	}

	/**
	 * Write a whole file: open with create-always (FA_CREATE_ALWAYS truncates an existing file: smsysex.cpp:146), write
	 * in WRITE_CHUNK blocks, close. Callers that must not overwrite check first (writeback.ts does, and writes to a temp
	 * name). Missing folders are created by the firmware (smsysex.cpp:264-268).
	 */
	async writeFile(path: string, data: Uint8Array, { onProgress = () => {} }: { onProgress?: (p: Progress) => void } = {}): Promise<void> {
		const p = devicePath(path);
		const { fid } = await this.#open(p, 1);
		let closed = false;
		try {
			let next = 0;
			let done = 0;
			const total = data.length;
			const one = async (addr: number, n: number) => {
				const block = data.subarray(addr, addr + n);
				const { body } = await this.request("write", { fid, addr, size: n }, { data: block, path: p, match: (b) => b.fid === fid && b.addr === addr });
				if (body.err) throw new SysexFsError("write", p, { code: body.err });
				// A block that doesn't decode to `size` bytes is written as 0 bytes with err 0 (smsysex.cpp:635, pack.c:41)
				if (body.size !== n) throw new SysexFsError("write", p, { message: `short write at ${addr}: ${body.size} of ${n} bytes` });
				done += n;
				this.stats.bytesWritten += n;
				onProgress({ done, total });
			};
			const worker = async () => {
				while (next < total) {
					const addr = next;
					const n = Math.min(this.writeChunk, total - addr);
					next += n;
					await one(addr, n);
				}
			};
			onProgress({ done: 0, total });
			await Promise.all(Array.from({ length: Math.max(1, Math.min(this.writeWindow, Math.ceil(total / this.writeChunk))) }, worker));
			closed = true;
			await this.#close(fid, p);
		} finally {
			if (!closed) await this.#closeQuietly(fid);
		}
	}

	/** Rename (or move within the card). Fails with FR_EXIST if `to` exists: f_rename never replaces. */
	async rename(from: string, to: string): Promise<void> {
		const f = devicePath(from);
		const t = devicePath(to);
		const { body, tries } = await this.request("rename", { from: f, to: t }, { path: f });
		if (body.err === FR.NO_FILE && tries > 1 && (await this.stat(t)) && !(await this.stat(f))) return; // the lost try did it
		if (body.err) throw new SysexFsError("rename", `${f} -> ${t}`, { code: body.err });
	}

	async delete(path: string): Promise<void> {
		const p = devicePath(path);
		if (p === "/") throw new SysexFsError("delete", p, { message: "refusing to delete the card root" });
		const { body, tries } = await this.request("delete", { path: p }, { path: p });
		if (body.err === FR.NO_FILE && tries > 1) return; // the lost try did it
		if (body.err) throw new SysexFsError("delete", p, { code: body.err });
	}

	async mkdir(path: string): Promise<void> {
		const p = devicePath(path);
		const { body, tries } = await this.request("mkdir", { path: p }, { path: p, match: (b) => b.path === p });
		if (body.err === FR.EXIST && tries > 1) return;
		if (body.err) throw new SysexFsError("mkdir", p, { code: body.err });
	}
}
