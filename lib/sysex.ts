// The Deluge's SysEx file protocol (src/deluge/storage/smsysex.cpp) as bytes: the message framing and 7-bit packing,
// the requests and replies with their JSON, the firmware's limits and its FatFS result codes. The client that talks it
// (ids, timeouts, retries, windows, chunking) is sysexfs.ts; test/fake_deluge.ts is the firmware's side, written
// separately.
//
// The wire format, from the firmware (paths under src/deluge/):
//   request  F0 00 21 7B 01 04 <msgId> <JSON> [00 <7-bit packed data>] F7    (io/midi/midi_engine.cpp:868)
//   reply    F0 00 21 7B 01 05 <msgId> <JSON> [00 <7-bit packed data>] F7    (storage/smsysex.cpp:123-128)
// The session reply is the one exception: command 04 and msgId 0 (smsysex.cpp:116-121, 745).
// A request, F0 to F7, must fit the 1024-byte receive buffer, or the firmware drops it without a reply
// (io/midi/midi_device.h:161, midi_engine.cpp:741-745). A read returns at most 1024 bytes (smsysex.cpp:31, 524).
// The firmware handles one queued request at a time, in order (smsysex.cpp:781-854).

import type { DirLine } from "./types.ts";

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

export const HEADER = [0xf0, 0x00, 0x21, 0x7b, 0x01];
export const CMD_JSON = 0x04;
export const CMD_JSON_REPLY = 0x05;
export const MAX_REQUEST = 1024;
export const READ_CHUNK = 1024;
// The biggest write whose request fits MAX_REQUEST with any fid and addr is 833 bytes (7 + 58 JSON + 1 + 952 packed
// + 1).
export const MAX_WRITE_CHUNK = 833;
export const DIR_LINES = 25; // MAX_DIR_LINES, smsysex.cpp:21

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
