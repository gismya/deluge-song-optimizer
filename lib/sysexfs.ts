// A client for the Deluge's SysEx file protocol (src/deluge/storage/smsysex.cpp), over an injected transport:
// {send(Uint8Array), onMessage(callback) -> unsubscribe}. No DOM, no Web MIDI: the page wraps Web MIDI ports, the tests
// wrap a fake card, the emulator check wraps a socket. The messages and their bytes are sysex.ts's; this is the
// session, the message ids, the timeouts and retries, the requests in flight and the chunking.

import { CMD_JSON, CMD_JSON_REPLY, DIR_LINES, FR, MAX_REQUEST, MAX_WRITE_CHUNK, READ_CHUNK, SysexFsError, codeOf, decodeMessage, encodeRequest } from "./sysex.ts";
import type { Op, Replies, RequestJson, Requests, SessionInfo, Transport } from "./sysex.ts";
import type { CardFs, DirEntry, Progress, ReadOptions } from "./types.ts";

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

// Writes go in blocks under MAX_WRITE_CHUNK: on the desk Deluge a USB write of 757 bytes wrote one byte short (749
// wrote whole; the cause isn't known, scripts/generative/deluge_files.py USB_BLOCKS). 512 stays well clear; writeFile
// checks every reply's size anyway.
export const WRITE_CHUNK = 512;
// Over the DIN port (delugemu's UDP bridge): one request at a time, small enough for its buffers (as
// scripts/generative/deluge_files.py DIN_BLOCKS).
export const DIN_OPTIONS = { readChunk: 512, writeChunk: 320, dirLines: 5, readWindow: 1, writeWindow: 1 };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export class SysexTimeoutError extends SysexFsError {
	constructor(op: string, path: string | null, tries: number) {
		super(op, path, { message: `no reply from the Deluge after ${tries} tr${tries === 1 ? "y" : "ies"}` });
		this.name = "SysexTimeoutError";
	}
}

// ---- the client ----

const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** "/SONGS/X.XML" from "SONGS/X.XML", "/SONGS/X.XML" or "SONGS\\X.XML". */
export const devicePath = (p: string): string => `/${String(p).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")}`;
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
		let entries: DirEntry[];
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
