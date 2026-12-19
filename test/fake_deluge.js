// A fake Deluge for the SysEx file protocol: an in-memory FAT-like card and the message handling of
// src/deluge/storage/smsysex.cpp, written from that file (line numbers below), independently of lib/sysexfs.js.
// Byte-level: it takes request messages and sends reply messages, so the client's framing and packing are tested too.

const FR = { OK: 0, NO_FILE: 4, NO_PATH: 5, INVALID_NAME: 6, DENIED: 7, EXIST: 8, INVALID_OBJECT: 9, NOT_ENABLED: 12 };
const MAX_OPEN_FILES = 4; // smsysex.cpp:35
const BLOCK = 1024; // blockBufferMax, smsysex.cpp:31
const RX_BUFFER = 1024; // incomingSysexBuffer, io/midi/midi_device.h:161
const MAX_DIR_LINES = 25;

function unpack(src, dstMax) {
	// util/pack.c unpack_7bit_to_8bit: returns 0 bytes if the result wouldn't fit dstMax
	let packets = Math.ceil(src.length / 8);
	let missing = 8 * packets - src.length;
	if (missing === 7) {
		packets--;
		missing = 0;
	}
	const outLen = 7 * packets - missing;
	if (outLen > dstMax) return new Uint8Array(0);
	const out = new Uint8Array(outLen);
	for (let i = 0; i < packets; i++) {
		const hi = src[8 * i];
		for (let j = 0; j < 7 && 8 * i + 1 + j < src.length; j++) out[7 * i + j] = src[8 * i + 1 + j] | (hi & (1 << j) ? 0x80 : 0);
	}
	return out;
}

function pack(src) {
	const out = [];
	for (let i = 0; i < src.length; i += 7) {
		let hi = 0;
		const n = Math.min(7, src.length - i);
		for (let j = 0; j < n; j++) if (src[i + j] & 0x80) hi |= 1 << j;
		out.push(hi);
		for (let j = 0; j < n; j++) out.push(src[i + j] & 0x7f);
	}
	return out;
}

const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));

class Node {
	constructor(name, isDir) {
		this.name = name;
		this.isDir = isDir;
		this.children = isDir ? new Map() : null; // lower-case name -> Node, in creation order (FAT directory order)
		this.data = isDir ? null : new Uint8Array(0);
	}
}

export class FakeDeluge {
	/** files: {"SONGS/X.XML": Uint8Array, ...}; folders are made as needed. */
	constructor(files = {}) {
		this.root = new Node("", true);
		for (const [p, d] of Object.entries(files)) this.put(p, d);
		this.slots = Array.from({ length: MAX_OPEN_FILES }, () => ({ fileID: 0, lru: 0, open: false, write: 0, pos: 0 }));
		this.fidCounter = 1;
		this.lruCounter = 1;
		this.sessions = new Array(16).fill(0);
		this.sessionCounter = 1;
		this.dirState = { name: "", counter: 0, list: null, i: 0 };
		this.listeners = new Set();
		this.fault = () => null; // (request {op, args, n}) -> "dropRequest" | "dropReply" | null
		this.n = 0;
		this.log = []; // [{op, args, err}]
		this.receivedTooLong = 0;
	}

	// ---- the card ----
	#walk(path, { create = false } = {}) {
		const segs = path.split("/").filter(Boolean);
		let node = this.root;
		for (const s of segs) {
			if (!node.isDir) return null;
			let next = node.children.get(s.toLowerCase());
			if (!next) {
				if (!create) return null;
				next = new Node(s, true);
				node.children.set(s.toLowerCase(), next);
			}
			node = next;
		}
		return node;
	}
	#split(path) {
		const p = path.replace(/^\/+/, "");
		const i = p.lastIndexOf("/");
		return [i < 0 ? "" : p.slice(0, i), p.slice(i + 1)];
	}
	put(path, data) {
		const [dir, name] = this.#split(path);
		const parent = this.#walk(dir, { create: true });
		const node = new Node(name, false);
		node.data = Uint8Array.from(data);
		parent.children.set(name.toLowerCase(), node);
	}
	get(path) {
		const n = this.#walk(path);
		return n && !n.isDir ? n.data : null;
	}
	/** {path: bytes} of every file, with the card's own case. */
	snapshot() {
		const out = {};
		const go = (node, prefix) => {
			for (const c of node.children.values()) {
				const p = prefix ? `${prefix}/${c.name}` : c.name;
				if (c.isDir) go(c, p);
				else out[p] = c.data.slice();
			}
		};
		go(this.root, "");
		return out;
	}

	// ---- the transport (what the client is given) ----
	transport() {
		return {
			send: (bytes) => this.receive(Uint8Array.from(bytes)),
			onMessage: (cb) => {
				this.listeners.add(cb);
				return () => this.listeners.delete(cb);
			},
		};
	}

	#reply(msgId, obj, data = null, cmd = 0x05) {
		// JsonSerializer output: {"^op": {...}} (storage/JSONSerializer.cpp)
		const bytes = [0xf0, 0x00, 0x21, 0x7b, 0x01, cmd, msgId, ...ascii(JSON.stringify(obj))];
		if (data) bytes.push(0, ...pack(data));
		bytes.push(0xf7);
		const msg = Uint8Array.from(bytes);
		if (this.pendingFault === "dropReply") return;
		setTimeout(() => this.listeners.forEach((cb) => cb(msg)), 0);
	}

	receive(msg) {
		if (msg.length > RX_BUFFER) {
			this.receivedTooLong++; // midi_engine.cpp:741-745: the buffer overflows and the message is dropped
			return;
		}
		if (msg[0] !== 0xf0 || msg[1] !== 0x00 || msg[2] !== 0x21 || msg[3] !== 0x7b || msg[4] !== 0x01 || msg[5] !== 0x04) return;
		const msgId = msg[6];
		let end = 7;
		while (end < msg.length - 1 && msg[end] !== 0) end++;
		const json = JSON.parse(String.fromCharCode(...msg.subarray(7, end)));
		const op = Object.keys(json)[0];
		const args = json[op];
		const payload = end < msg.length - 1 ? msg.subarray(end + 1, msg.length - 1) : new Uint8Array(0);
		this.pendingFault = this.fault({ op, args, n: this.n++ });
		if (this.pendingFault === "dropRequest") return;
		const sessionNum = (msgId & 0x78) >> 3;
		this.sessions[sessionNum] = this.sessionCounter++;
		const handler = this[`op_${op}`];
		if (handler) handler.call(this, msgId, args, payload);
	}

	#note(op, args, err) {
		this.log.push({ op, args, err });
	}

	// ---- handlers ----
	op_session(msgId, args) {
		let sid = 0;
		let min = this.sessionCounter;
		for (let i = 1; i <= 15; i++) {
			if (this.sessions[i] === 0) {
				sid = i;
				break;
			}
			if (this.sessions[i] < min) {
				min = this.sessions[i];
				sid = i;
			}
		}
		this.sessions[sid] = this.sessionCounter++;
		this.#reply(0, { "^session": { sid, tag: args.tag ?? "", midBase: sid << 3, midMin: (sid << 3) + 1, midMax: (sid << 3) + 7 } }, null, 0x04);
	}

	op_ping(msgId) {
		this.#reply(msgId, { "^ping": {} });
	}

	#entryForFID(fid) {
		return this.slots.find((s) => s.fileID === fid) ?? null; // smsysex.cpp:87-94, open or not
	}
	#closeSlot(s) {
		if (!s.open) return FR.INVALID_OBJECT;
		// f_close syncs a modified file: its directory entry gets this handle's size and data, whatever else happened
		if (s.modified) s.node.data = s.buf.slice(0, s.size);
		s.open = false;
		s.write = 0;
		return FR.OK;
	}
	#findEmptySlot() {
		const free = this.slots.find((s) => !s.open);
		if (free) return free;
		const oldest = this.slots.reduce((a, b) => (b.lru < a.lru ? b : a));
		this.#closeSlot(oldest); // smsysex.cpp:110-113: the least recently used file is closed silently
		return oldest;
	}

	op_open(msgId, args) {
		const path = args.path ?? "";
		const write = Number(args.write ?? 0);
		const s = this.#findEmptySlot();
		s.fileID = this.fidCounter++;
		s.lru = this.lruCounter++;
		let err = this.#fopen(s, path, write);
		if (write && err === FR.NO_PATH) {
			const [dir] = this.#split(path);
			this.#walk(dir, { create: true }); // createPathDirectories, smsysex.cpp:264-268
			err = this.#fopen(s, path, write);
		}
		this.#note("open", args, err);
		this.#reply(msgId, { "^open": { fid: err ? 0 : s.fileID, size: err ? 0 : s.size, err } });
	}
	#fopen(s, path, write) {
		const [dir, name] = this.#split(path);
		const parent = this.#walk(dir);
		if (!parent || !parent.isDir) return FR.NO_PATH;
		if (!name) return FR.INVALID_NAME;
		let node = parent.children.get(name.toLowerCase());
		if (node?.isDir) return FR.NO_FILE;
		if (write === 1) {
			if (!node) {
				node = new Node(name, false);
				parent.children.set(name.toLowerCase(), node);
			}
			node.data = new Uint8Array(0); // FA_CREATE_ALWAYS truncates
			Object.assign(s, { node, buf: new Uint8Array(0), size: 0, modified: true });
		} else {
			if (!node) return FR.NO_FILE;
			Object.assign(s, { node, buf: node.data.slice(), size: node.data.length, modified: false });
		}
		Object.assign(s, { open: true, write, pos: 0 });
		return FR.OK;
	}

	op_close(msgId, args) {
		const fid = Number(args.fid ?? 0);
		const s = this.#entryForFID(fid);
		const err = s ? this.#closeSlot(s) : FR.INVALID_OBJECT;
		this.#note("close", args, err);
		this.#reply(msgId, { "^close": { fid, err } });
	}

	op_read(msgId, args) {
		const fid = Number(args.fid ?? 0);
		const addr = Number(args.addr ?? 0);
		let size = Math.min(Number(args.size ?? BLOCK), BLOCK);
		const s = this.#entryForFID(fid);
		let err = FR.OK;
		let data;
		if (!s) {
			err = FR.NOT_ENABLED;
			size = 0;
			data = new Uint8Array(0);
		} else if (!s.open) {
			// f_lseek on a closed FIL fails and the firmware then encodes `size` bytes from memory address `addr`
			// (smsysex.cpp:540-565); f_read on it reads nothing
			err = FR.INVALID_OBJECT;
			if (s.pos === addr) size = 0;
			data = new Uint8Array(size).fill(0xee);
		} else if (s.write && s.write !== 3) {
			err = FR.DENIED; // FA_WRITE without FA_READ
			size = 0;
			data = new Uint8Array(0);
		} else {
			s.lru = this.lruCounter++;
			data = s.buf.slice(Math.min(addr, s.size), Math.min(addr + size, s.size));
			size = data.length;
			s.pos = addr + size;
		}
		this.#note("read", args, err);
		this.#reply(msgId, { "^read": { fid, addr, size, err } }, data);
	}

	op_write(msgId, args, payload) {
		const fid = Number(args.fid ?? 0);
		const addr = Number(args.addr ?? 0);
		let size = Math.min(Number(args.size ?? BLOCK), BLOCK);
		const block = unpack(payload, size); // decodeDataFromReader(reader, buf, size), smsysex.cpp:635
		const s = this.#entryForFID(fid);
		let err = FR.OK;
		if (!s) err = FR.NOT_ENABLED;
		else if (!s.open) err = FR.INVALID_OBJECT;
		else if (!s.write) {
			err = FR.DENIED;
			size = 0;
		} else {
			s.lru = this.lruCounter++;
			const end = addr + block.length;
			if (end > s.buf.length) {
				const grown = new Uint8Array(Math.max(end, s.buf.length * 2));
				grown.set(s.buf);
				s.buf = grown;
			}
			s.buf.set(block, addr);
			s.size = Math.max(s.size, end);
			s.modified = true;
			s.pos = end;
			size = block.length;
		}
		this.#note("write", args, err);
		this.#reply(msgId, { "^write": { fid, addr, size, err } });
	}

	op_dir(msgId, args) {
		const path = args.path ?? "/";
		const offset = Number(args.offset ?? 0);
		const lines = Math.min(Number(args.lines ?? 20), MAX_DIR_LINES);
		let err = FR.OK;
		const st = this.dirState;
		if (offset === 0 || st.name !== path || offset !== st.counter) {
			const node = this.#walk(path);
			if (!node || !node.isDir) {
				err = FR.NO_PATH;
				st.list = null;
			} else {
				st.list = [...node.children.values()];
				st.i = 0;
				st.counter = 0;
				st.name = path;
				while (st.i < offset && st.i < st.list.length) {
					st.i++;
					st.counter++;
				}
			}
		}
		const list = [];
		while (st.list && list.length < lines && st.i < st.list.length) {
			const c = st.list[st.i++];
			list.push({ name: c.name, size: c.isDir ? 0 : c.data.length, date: 22817, time: 0, attr: c.isDir ? 0x10 : 0x20 });
			st.counter++;
		}
		this.#note("dir", args, err);
		this.#reply(msgId, { "^dir": { list, err } });
	}

	op_delete(msgId, args) {
		const path = args.path ?? "";
		if (!path) return; // smsysex.cpp:325: an empty path gets no reply at all
		const [dir, name] = this.#split(path);
		const parent = this.#walk(dir);
		let err = FR.OK;
		const node = parent?.children?.get(name.toLowerCase());
		if (!parent || !parent.isDir) err = FR.NO_PATH;
		else if (!node) err = FR.NO_FILE;
		else if (node.isDir && node.children.size) err = FR.DENIED;
		else parent.children.delete(name.toLowerCase());
		this.#note("delete", args, err);
		this.#reply(msgId, { "^delete": { err } });
	}

	op_mkdir(msgId, args) {
		const path = args.path ?? "";
		if (!path) return;
		const [dir, name] = this.#split(path);
		const parent = this.#walk(dir);
		let err = FR.OK;
		if (!parent || !parent.isDir) err = FR.NO_PATH;
		else if (parent.children.has(name.toLowerCase())) err = FR.EXIST;
		else parent.children.set(name.toLowerCase(), new Node(name, true));
		this.#note("mkdir", args, err);
		this.#reply(msgId, { "^mkdir": { path, err } });
	}

	op_rename(msgId, args) {
		const from = args.from ?? "";
		const to = args.to ?? "";
		if (!from || !to) return;
		const [fd, fn] = this.#split(from);
		const [td, tn] = this.#split(to);
		const fp = this.#walk(fd);
		const tp = this.#walk(td);
		const node = fp?.children?.get(fn.toLowerCase());
		let err = FR.OK;
		if (!fp || !node) err = fp ? FR.NO_FILE : FR.NO_PATH;
		else if (!tp || !tp.isDir) err = FR.NO_PATH;
		else if (tp.children.has(tn.toLowerCase())) err = FR.EXIST; // f_rename never replaces
		else {
			fp.children.delete(fn.toLowerCase());
			node.name = tn;
			tp.children.set(tn.toLowerCase(), node);
		}
		this.#note("rename", args, err);
		this.#reply(msgId, { "^rename": { from, to, err } });
	}
}
