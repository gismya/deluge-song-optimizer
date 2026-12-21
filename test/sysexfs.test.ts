// The SysEx file protocol client against a fake Deluge that follows smsysex.cpp.

import { test } from "node:test";
import assert from "node:assert/strict";
import { pack7, unpack7, encodeRequest, decodeMessage, SysexFramer, SysexFsError, FR, MAX_REQUEST, MAX_WRITE_CHUNK } from "../lib/sysex.ts";
import { SysexFs, SysexTimeoutError, WRITE_CHUNK } from "../lib/sysexfs.ts";
import { FakeDeluge } from "./fake_deluge.ts";
import { Rng, must } from "./helpers.ts";
import type { SysexFsOptions } from "../lib/sysexfs.ts";

const bytes = (n: number, seed = 1) => {
	const r = new Rng(seed);
	return Uint8Array.from({ length: n }, () => r.next(0, 255));
};
const client = (dev: FakeDeluge, opts: SysexFsOptions = {}) => new SysexFs(dev.transport(), { timeoutMs: 40, ...opts });

test("7-bit packing round trip, every length up to 30 and a big block", () => {
	for (let n = 0; n <= 30; n++) {
		const src = bytes(n, n + 1);
		const packed = pack7(src);
		assert.equal(packed.length, n + Math.ceil(n / 7), `length ${n}`);
		assert.ok(
			packed.every((b) => b < 0x80),
			"7-bit clean",
		);
		assert.deepEqual(unpack7(packed), src, `round trip ${n}`);
	}
	const big = bytes(5000, 9);
	assert.deepEqual(unpack7(pack7(big)), big);
	// the firmware's layout: high bits first, bit i = byte i (smsysex.cpp:580-597)
	assert.deepEqual([...pack7(Uint8Array.from([0x80, 0x01, 0xff]))], [0b101, 0x00, 0x01, 0x7f]);
});

test("request framing: header, command 04, message id, JSON, separator, packed data, F7", () => {
	const m = encodeRequest(9, { write: { fid: 3, addr: 0, size: 2 } }, Uint8Array.from([0x80, 0x7f]));
	assert.deepEqual([...m.subarray(0, 7)], [0xf0, 0x00, 0x21, 0x7b, 0x01, 0x04, 9]);
	const json = '{"write":{"fid":3,"addr":0,"size":2}}';
	assert.equal(String.fromCharCode(...m.subarray(7, 7 + json.length)), json);
	assert.deepEqual([...m.subarray(7 + json.length)], [0, 0b01, 0x00, 0x7f, 0xf7]);
	const plain = encodeRequest(1, { ping: {} });
	assert.equal(plain[plain.length - 1], 0xf7);
	assert.ok(!plain.includes(0, 7), "no separator without data");
	assert.throws(() => encodeRequest(1, { open: { path: "/SONGS/CAFÉ.XML", write: 0 } }), /non-ASCII/);
});

test("reply framing: the firmware's JSON with newlines, a separator and data; other messages are ignored", () => {
	const text = '{"^read": {\n"fid": 2,\n"addr": 0,\n"size": 3,\n"err": 0}}';
	const msg = Uint8Array.from([0xf0, 0x00, 0x21, 0x7b, 0x01, 0x05, 17, ...Array.from(text, (c) => c.charCodeAt(0)), 0, ...pack7(Uint8Array.from([1, 200, 3])), 0xf7]);
	const r = decodeMessage(msg);
	assert.ok(r);
	assert.equal(r.cmd, 5);
	assert.equal(r.msgId, 17);
	assert.deepEqual(r.json, { "^read": { fid: 2, addr: 0, size: 3, err: 0 } });
	assert.deepEqual([...must(r.data)], [1, 200, 3]);
	assert.equal(decodeMessage(Uint8Array.from([0xf0, 0x7e, 0x7f, 0x06, 0x02, 0xf7])), null, "identity reply");
	assert.equal(decodeMessage(Uint8Array.from([0xf0, 0x00, 0x21, 0x7b, 0x01, 0x7f, 0x00, 0xf7])), null, "pong");
});

test("framer: a byte stream with real-time bytes and noise -> whole SysEx messages", () => {
	const f = new SysexFramer();
	const a = encodeRequest(1, { ping: {} });
	const b = encodeRequest(2, { dir: { path: "/", offset: 0, lines: 25 } });
	const stream = [0x90, 60, 100, ...a.subarray(0, 5), 0xf8, ...a.subarray(5), 0xb0, 7, 1, ...b];
	const got = [...f.push(stream.slice(0, 9)), ...f.push(stream.slice(9))];
	assert.deepEqual(got, [a, b]);
});

test("every request fits the 1024-byte receive buffer, even a full write with big numbers", () => {
	const m = encodeRequest(127, { write: { fid: 4294967295, addr: 4294967295, size: 1024 } }, bytes(MAX_WRITE_CHUNK));
	assert.ok(m.length <= MAX_REQUEST, `${m.length} bytes`);
	const over = encodeRequest(1, { write: { fid: 1, addr: 0, size: 1024 } }, bytes(MAX_WRITE_CHUNK + 70));
	assert.ok(over.length > MAX_REQUEST, "a bigger block would not fit");
	const dev = new FakeDeluge();
	dev.receive(over);
	assert.equal(dev.receivedTooLong, 1, "and the fake drops it, as the firmware does");
});

test("session, ping, dir with paging past 25 entries", async () => {
	const files: Record<string, Uint8Array> = {};
	for (let i = 0; i < 60; i++) files[`SAMPLES/MANY/S${String(i).padStart(2, "0")}.WAV`] = bytes(10 + i, i);
	files["SAMPLES/MANY/SUB/X.WAV"] = bytes(5);
	const dev = new FakeDeluge(files);
	const fs = client(dev);
	const s = must(await fs.connect());
	assert.equal(s.sid, 1);
	assert.deepEqual(fs.ids, [9, 10, 11, 12, 13, 14, 15]);
	const list = await fs.dir("SAMPLES/MANY");
	assert.equal(list.length, 61);
	assert.equal(
		list
			.filter((e) => e.isDir)
			.map((e) => e.name)
			.join(),
		"SUB",
	);
	assert.equal(list.find((e) => e.name === "S42.WAV")?.size, 52);
	await assert.rejects(fs.dir("NOPE"), (e) => e instanceof SysexFsError && e.code === FR.NO_PATH);
	assert.equal((await fs.stat("samples/many/s07.wav"))?.name, "S07.WAV", "case-insensitive");
	assert.equal(await fs.stat("SAMPLES/MANY/NOPE.WAV"), null);
	assert.equal(await fs.stat("NOPE/X.WAV"), null);
	fs.close();
});

test("chunked read: whole file, a range, the first N bytes; progress counts up", async () => {
	const data = bytes(10_000, 3);
	const dev = new FakeDeluge({ "SAMPLES/A.WAV": data });
	const fs = client(dev);
	const seen: number[] = [];
	const all = await fs.readFile("SAMPLES/A.WAV", { onProgress: (p) => seen.push(p.done) });
	assert.deepEqual(all, data);
	assert.equal(seen.at(-1), 10_000);
	assert.ok(seen.every((v, i) => v >= (seen[i - 1] ?? 0)));
	assert.deepEqual(await fs.readFile("SAMPLES/A.WAV", { start: 2000, length: 3000 }), data.subarray(2000, 5000));
	let fileSize: number | null = null;
	const head = await fs.readFile("SAMPLES/A.WAV", { length: 100, onOpen: (o) => (fileSize = o.size) });
	assert.deepEqual(head, data.subarray(0, 100));
	assert.equal(fileSize, 10_000);
	assert.deepEqual(await fs.readFile("SAMPLES/A.WAV", { start: 9_990, length: 100 }), data.subarray(9_990));
	assert.equal((await fs.readFile("SAMPLES/A.WAV", { start: 20_000 })).length, 0);
	await assert.rejects(fs.readFile("SAMPLES/NOPE.WAV"), (e: SysexFsError) => e.code === FR.NO_FILE && /no such file/.test(e.message));
	// every handle was closed
	assert.ok(dev.slots.every((s) => !s.open));
	fs.close();
});

test("chunked write: blocks fit the buffer, the card holds the bytes, missing folders are made", async () => {
	const data = bytes(5_000, 4);
	const dev = new FakeDeluge();
	const fs = client(dev);
	await fs.writeFile("SAMPLES/NEW/DEEP/B.WAV", data);
	assert.deepEqual(dev.get("SAMPLES/NEW/DEEP/B.WAV"), data);
	assert.equal(dev.receivedTooLong, 0);
	const writes = dev.log.filter((l) => l.op === "write");
	assert.equal(writes.length, Math.ceil(5000 / WRITE_CHUNK));
	await fs.writeFile("EMPTY.BIN", new Uint8Array(0));
	assert.equal(dev.get("EMPTY.BIN")?.length, 0);
	assert.ok(dev.slots.every((s) => !s.open));
	fs.close();
});

test("the open-file limit: a fifth open closes the least recently used, and its handle then errors", async () => {
	const dev = new FakeDeluge({ "A.BIN": bytes(3000) });
	const fs = client(dev);
	await fs.connect();
	const fids: number[] = [];
	for (let i = 0; i < 5; i++) fids.push((await fs.request("open", { path: "/A.BIN", write: 0 })).body.fid);
	assert.deepEqual(fids, [1, 2, 3, 4, 5]);
	const r = await fs.request("read", { fid: 1, addr: 0, size: 10 });
	assert.equal(r.body.err, FR.NOT_ENABLED, "fid 1 was evicted and its slot reused: unknown handle");
	assert.equal(r.body.size, 0);
	const ok = await fs.request("read", { fid: 2, addr: 0, size: 10 });
	assert.equal(ok.body.err, 0);
	// a failed open still takes a slot and a fid; reading that fid at another address reports err 9 with junk bytes
	const bad = (await fs.request("open", { path: "/NOPE.BIN", write: 0 })).body;
	assert.equal(bad.err, FR.NO_FILE);
	const junk = await fs.request("read", { fid: 6, addr: 100, size: 10 });
	assert.equal(junk.body.err, FR.INVALID_OBJECT);
	assert.equal(junk.data?.length, 10, "the firmware sends bytes even with an error");
	fs.close();
});

test("readFile reports an evicted handle as an error, not as data", async () => {
	const dev = new FakeDeluge({ "A.BIN": bytes(4000) });
	const fs = client(dev, { readWindow: 1 });
	await fs.connect();
	// another client opens 4 files in the middle of our read
	let n = 0;
	dev.fault = ({ op }) => {
		if (op === "read" && ++n === 2) for (let i = 0; i < 4; i++) dev.op_open(1, { path: "/A.BIN", write: 0 });
		return null;
	};
	await assert.rejects(fs.readFile("A.BIN"), (e: SysexFsError) => e.code === FR.NOT_ENABLED && /at most 4 open/.test(e.message));
	fs.close();
});

test("a lost reply is retried; a lost read reply too; the data comes out right", async () => {
	const data = bytes(6000, 5);
	const dev = new FakeDeluge({ "A.BIN": data });
	const fs = client(dev);
	await fs.connect();
	dev.fault = ({ op, n }) => (op === "read" && n % 3 === 0 ? "dropReply" : op === "dir" && n % 2 ? "dropRequest" : null);
	assert.deepEqual(await fs.readFile("A.BIN"), data);
	assert.equal((await fs.dir("/")).length, 1);
	assert.ok(fs.stats.retries >= 2, `${fs.stats.retries} retries`);
	fs.close();
});

test("a lost open reply: the leaked handle is closed before writing, so it can't clobber the file", async () => {
	const data = bytes(3000, 6);
	const dev = new FakeDeluge();
	const fs = client(dev);
	await fs.connect();
	let dropped = false;
	dev.fault = ({ op }) => (op === "open" && !dropped ? ((dropped = true), "dropReply") : null);
	await fs.writeFile("B.BIN", data);
	// fill the slots so any handle still open gets closed (and synced) now
	for (let i = 0; i < 4; i++) await fs.request("open", { path: "/B.BIN", write: 0 });
	assert.deepEqual(dev.get("B.BIN"), data);
	fs.close();
});

test("a lost write reply is retried at the same address; a lost rename reply still counts as done", async () => {
	const data = bytes(4000, 7);
	const dev = new FakeDeluge();
	const fs = client(dev);
	await fs.connect();
	let k = 0;
	let renames = 0;
	dev.fault = ({ op }) => ((op === "write" && ++k === 2) || (op === "rename" && ++renames === 1) ? "dropReply" : null);
	await fs.writeFile("T.TMP", data);
	assert.deepEqual(dev.get("T.TMP"), data);
	await fs.rename("T.TMP", "FINAL.BIN");
	assert.deepEqual(dev.get("FINAL.BIN"), data);
	assert.equal(dev.get("T.TMP"), null);
	fs.close();
});

test("no reply at all: a clear timeout error after the retries", async () => {
	const dev = new FakeDeluge({ "A.BIN": bytes(10) });
	const fs = client(dev, { retries: 2 });
	await fs.connect();
	dev.fault = () => "dropRequest";
	await assert.rejects(fs.readFile("A.BIN"), (e) => e instanceof SysexTimeoutError && /no reply from the Deluge after 3 tries/.test(e.message));
	fs.close();
});

test("a firmware without sessions: falls back to the default ids", async () => {
	const dev = new FakeDeluge({ "A.BIN": bytes(10) });
	dev.op_session = () => {};
	const fs = client(dev);
	assert.equal(await fs.connect(), null);
	assert.deepEqual(fs.ids, [1, 2, 3, 4, 5, 6, 7]);
	assert.equal((await fs.readFile("A.BIN")).length, 10);
	fs.close();
});

test("rename never replaces; delete, mkdir and their errors", async () => {
	const dev = new FakeDeluge({ "A.BIN": bytes(10, 1), "B.BIN": bytes(10, 2), "D/X.BIN": bytes(1) });
	const fs = client(dev);
	await assert.rejects(fs.rename("A.BIN", "b.bin"), (e: SysexFsError) => e.code === FR.EXIST);
	assert.deepEqual(dev.get("B.BIN"), bytes(10, 2));
	await assert.rejects(fs.delete("D"), (e: SysexFsError) => e.code === FR.DENIED);
	await assert.rejects(fs.delete("NOPE"), (e: SysexFsError) => e.code === FR.NO_FILE);
	await assert.rejects(fs.delete("/"), /card root/);
	await fs.mkdir("NEWDIR");
	await assert.rejects(fs.mkdir("NEWDIR"), (e: SysexFsError) => e.code === FR.EXIST);
	await fs.delete("D/X.BIN");
	await fs.delete("D");
	assert.deepEqual(Object.keys(dev.snapshot()).sort(), ["A.BIN", "B.BIN"]);
	fs.close();
});

test("many requests in flight with lost replies: ids are never shared, nothing hangs", { timeout: 10_000 }, async () => {
	const data = bytes(40_000, 8);
	const dev = new FakeDeluge({ "A.BIN": data });
	const fs = client(dev, { session: false, readWindow: 4, retries: 20, timeoutMs: 15 });
	await fs.connect();
	let shared = 0;
	const set = fs.pending.set.bind(fs.pending);
	fs.pending.set = (id, v) => (fs.pending.get(id) && v && shared++, set(id, v));
	// many lost replies: their ids sit in quarantine, so often only one id is free when several readers want one
	dev.fault = ({ op, n }) => (op === "read" && n % 3 === 0 ? "dropReply" : null);
	// replies come in bursts (several in one socket read), as over USB
	const deliver = dev.listeners;
	let burst: Uint8Array[] = [];
	dev.listeners = new Set([(m) => burst.push(m)]);
	const flush = setInterval(() => {
		const b = burst;
		burst = [];
		for (const m of b) deliver.forEach((cb) => cb(m));
	}, 3);
	try {
		assert.deepEqual(await fs.readFile("A.BIN"), data);
	} finally {
		clearInterval(flush);
	}
	assert.equal(shared, 0, "no request took an id another one was waiting on");
	fs.close();
});

test("a truncated reply (the Deluge's USB send ring dropped part of it) is retried, not taken as data", async () => {
	const data = bytes(3000, 9);
	const dev = new FakeDeluge({ "A.BIN": data });
	const fs = new SysexFs(
		{
			send: (b) => dev.receive(Uint8Array.from(b)),
			onMessage: (cb) => {
				let n = 0;
				// cut the second read reply short: header and JSON intact, most of the data gone
				return dev.transport().onMessage((m) => cb(m.length > 1000 && ++n === 2 ? Uint8Array.from([...m.subarray(0, 300), 0xf7]) : m));
			},
		},
		{ timeoutMs: 40 },
	);
	assert.deepEqual(await fs.readFile("A.BIN"), data);
	assert.ok(fs.stats.retries >= 1);
	fs.close();
});

test("three requests started together with two free ids: each gets its own id and a reply", { timeout: 5000 }, async () => {
	const dev = new FakeDeluge();
	const fs = client(dev, { session: false });
	await fs.connect();
	for (const id of [3, 4, 5, 6, 7]) fs.quarantine.set(id, performance.now() + 60_000);
	const sent: number[] = [];
	const send = dev.transport().send;
	fs.t.send = (m) => (sent.push(must(m[6])), send(m));
	const replies = await Promise.all([fs.request("ping", {}), fs.request("ping", {}), fs.request("ping", {})]);
	assert.equal(replies.length, 3);
	assert.equal(fs.stats.retries, 0, "no request waited for a reply that went to another");
	assert.deepEqual(sent.slice(0, 2).sort(), [1, 2]);
	fs.close();
});

test("FR: the FatFS result codes by name; a name that isn't one is a type error, not undefined at run time", () => {
	const noFile: 4 = FR.NO_FILE;
	assert.equal(noFile, 4);
	assert.equal(FR.NO_PATH, 5);
	// @ts-expect-error: a typo
	assert.equal(FR.NO_FIEL, undefined);
});
