/*
Low Latency IPC Library for high-speed traffic
Copyright (C) 2019 - 2026 Narta Xaymar Dirks <info@xaymar.com>

SPDX-License-Identifier: BSD-3-Clause
*/

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const dp = require('..');

let serial = 0;
const unique = () => `dp-node-test-${process.pid}-${serial++}`;

// Host an echo server and connect one client to it.
async function echoPair(options = {}) {
	const name = unique();
	const server = dp.host(name, options.host, (sock) => {
		sock.on('message', (data) => sock.send(data));
	});
	const client = await dp.connect(name, options.connect);
	return { name, server, client };
}

function nextMessage(sock) {
	return once(sock, 'message').then(([data]) => data);
}

test('echo round trip with every data type', async () => {
	const { server, client } = await echoPair();
	try {
		const inputs = [
			['string', 'hello, datapath', Buffer.from('hello, datapath')],
			['Buffer', Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3])],
			['Uint8Array', new Uint8Array([4, 5]), Buffer.from([4, 5])],
			['subarray', Buffer.from([9, 8, 7, 6]).subarray(1, 3), Buffer.from([8, 7])],
			['ArrayBuffer', new Uint8Array([10, 11]).buffer, Buffer.from([10, 11])],
			['DataView', new DataView(new Uint8Array([12, 13, 14]).buffer, 1), Buffer.from([13, 14])],
			['empty', Buffer.alloc(0), Buffer.alloc(0)],
		];
		for (const [label, input, expected] of inputs) {
			const reply = nextMessage(client);
			assert.equal(client.send(input), true, label);
			assert.deepEqual(await reply, expected, label);
		}
		const reply = nextMessage(client);
		assert.equal(client.sendv(['ab', Buffer.from('cd'), new Uint8Array([0x65])]), true);
		assert.equal((await reply).toString(), 'abcde');
	} finally {
		client.close();
		server.close();
	}
});

test('many messages arrive complete and in order', async () => {
	const { server, client } = await echoPair();
	const count = 20000;
	let next = 0;
	const done = new Promise((resolve, reject) => {
		client.on('message', (data) => {
			const n = data.readUInt32LE(0);
			if (n !== next) reject(new Error(`expected ${next}, got ${n}`));
			if (++next === count) resolve();
		});
	});
	const buf = Buffer.alloc(16);
	for (let i = 0; i < count; i++) {
		buf.writeUInt32LE(i, 0);
		while (!client.send(buf)) await new Promise((r) => setImmediate(r));
	}
	await done;
	client.close();
	server.close();
});

test('8 MiB message intact', async () => {
	const { server, client } = await echoPair();
	const big = Buffer.alloc(8 << 20);
	for (let i = 0; i < big.length; i += 4) big.writeUInt32LE(i, i);
	const reply = nextMessage(client);
	assert.equal(client.send(big), true);
	assert.ok(big.equals(await reply));
	client.close();
	server.close();
});

for (const [hostShm, connectShm] of [[true, true], [false, true], [true, false]]) {
	test(`sharedMemory host=${hostShm} connect=${connectShm} echoes intact`, async () => {
		const { server, client } = await echoPair({
			host: { sharedMemory: hostShm, sharedMemorySize: 1 << 16 },
			connect: { sharedMemory: connectShm },
		});
		try {
			const data = Buffer.alloc(200000); // larger than the 64 KiB ring
			for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
			const reply = nextMessage(client);
			assert.equal(client.send(data), true);
			assert.ok(data.equals(await reply));
		} finally {
			client.close();
			server.close();
		}
	});
}

test('connect to a missing server rejects with NotFound', async () => {
	await assert.rejects(dp.connect(unique()), (err) => {
		assert.ok(err instanceof dp.DatapathError);
		assert.equal(err.code, 'NotFound');
		assert.equal(err.errno, dp.codes.NotFound);
		return true;
	});
});

test('hosting the same path twice throws AddressInUse', () => {
	const name = unique();
	const server = dp.host(name, () => {});
	try {
		assert.throws(() => dp.host(name), { name: 'DatapathError', code: 'AddressInUse' });
	} finally {
		server.close();
	}
});

test('send above the negotiated limit throws TooLarge', async () => {
	const { server, client } = await echoPair({ host: { maxMessageSize: 1024 } });
	assert.equal(client.maxMessageSize, 1024);
	assert.throws(() => client.send(Buffer.alloc(2048)), { code: 'TooLarge' });
	client.close();
	server.close();
});

test('peer close is reported once on both ends', async () => {
	const name = unique();
	let serverSide;
	const accepted = new Promise((resolve) => {
		dp.host(name, (sock) => {
			serverSide = sock;
			sock.on('message', () => {});
			resolve();
		}).unref();
	});
	const client = await dp.connect(name);
	client.on('message', () => {});
	await accepted;
	const serverClosed = once(serverSide, 'close');
	const clientClosed = once(client, 'close');
	client.close();
	const [[reason], [clientReason]] = await Promise.all([serverClosed, clientClosed]);
	assert.equal(typeof reason, 'string');
	assert.equal(clientReason, 'Closed');
	assert.equal(client.connected, false);
	assert.throws(() => client.send('x'), { code: 'Closed' });
});

test('server close emits close and refuses new clients', async () => {
	const name = unique();
	const server = dp.host(name, () => {});
	const closed = once(server, 'close');
	server.close();
	await closed;
	assert.equal(server.listening, false);
	await assert.rejects(dp.connect(name, { connectTimeout: 200 }), { name: 'DatapathError' });
});

test('handshakeTimeout is accepted and spares finished handshakes', async () => {
	const { server, client } = await echoPair({ host: { handshakeTimeout: 50 } });
	await new Promise((resolve) => setTimeout(resolve, 200));
	const reply = nextMessage(client);
	client.send('still here');
	assert.equal((await reply).toString(), 'still here');
	client.close();
	server.close();
});

test('custom context', async () => {
	const context = new dp.Context({ ioThreads: 2, spin: 0 });
	const { server, client } = await echoPair({ host: { context }, connect: { context } });
	const reply = nextMessage(client);
	client.send('ctx');
	assert.equal((await reply).toString(), 'ctx');
	client.close();
	server.close();
	await assert.rejects(dp.connect('x', { context: {} }), TypeError);
});

test('bad arguments throw TypeError', async () => {
	const { server, client } = await echoPair();
	assert.throws(() => client.send(42), TypeError);
	assert.throws(() => client.sendv('nope'), TypeError);
	assert.throws(() => dp.host(5), TypeError);
	await assert.rejects(dp.connect(5), TypeError);
	client.close();
	server.close();
});

// These run in a child process because they decide whether the process exits.
function runFixture(name) {
	return spawnSync(process.execPath, [path.join(__dirname, 'fixtures', name)], {
		encoding: 'utf8',
		timeout: 20000,
	});
}

test('unref() lets the process exit with open connections', () => {
	const r = runFixture('unref.js');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /ready/);
});

test('a throwing listener does not lose later messages', () => {
	const r = runFixture('throwing-listener.js');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /received 3/);
});

test('worker threads can use and tear down sockets', () => {
	const r = runFixture('worker.js');
	assert.equal(r.status, 0, `signal ${r.signal}\n${r.stderr}`);
	assert.match(r.stdout, /worker done/);
});

test('a flooding client is held at the high-water mark and gets backpressure', () => {
	const r = runFixture('flood.js');
	assert.equal(r.status, 0, r.stderr);
	const blocked = /blocked (\d+)/.exec(r.stdout);
	const sent = /sent (\d+)/.exec(r.stdout);
	const got = /received (\d+) maxQueued (\d+) misordered (\w+)/.exec(r.stdout);
	assert.ok(blocked && sent && got, r.stdout);
	assert.match(r.stdout, /drain/);
	assert.equal(got[1], sent[1]);
	assert.equal(got[3], 'false');
	// At most the high-water mark plus the message that crossed it (and one more
	// that was being delivered as the pause took effect).
	assert.ok(Number(got[2]) <= 64 * 1024 + 2 * (4096 + 64), `queued ${got[2]}`);
});

// Host a server that sends `messages` to each client right after it connects.
function talker(messages, options) {
	const name = unique();
	const server = dp.host(name, options, (sock) => {
		for (const m of messages) sock.send(m);
		sock.on('message', () => {});
	});
	return { name, server };
}

function collect(sock, n) {
	const got = [];
	return new Promise((resolve) => {
		sock.on('message', (d) => {
			got.push(d.toString());
			if (got.length === n) resolve(got);
		});
	});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('close() while listener promises are pending still emits close', async () => {
	const { name, server } = talker(['x', 'y']);
	const client = await dp.connect(name);
	try {
		let got = 0;
		client.on('message', () => {
			got++;
			return new Promise(() => {}); // never settles
		});
		while (got < 2) await sleep(5);
		const closed = once(client, 'close');
		client.close();
		const [reason, hadError] = await closed;
		assert.equal(reason, 'Closed');
		assert.equal(hadError, false);
	} finally {
		server.close();
	}
});

test("send() returns false while the peer's listener promises are pending, then 'drain' fires", async () => {
	const name = unique();
	let peer;
	let server;
	const held = [];
	let seen = 0;
	const accepted = new Promise((resolve) => {
		server = dp.host(name, { highWaterMark: 16 * 1024 }, (sock) => {
			peer = sock;
			sock.on('message', () => {
				seen++;
				return new Promise((r) => held.push(r));
			});
			resolve();
		});
	});
	const client = await dp.connect(name, { maxQueuedBytes: 256 * 1024 });
	await accepted;
	try {
		const buf = Buffer.alloc(4096);
		let sent = 0;
		const deadline = Date.now() + 10000;
		while (client.send(buf)) {
			sent++;
			assert.ok(sent < 1 << 18, 'never blocked');
			// Let the peer's JavaScript take messages, as a real event loop would.
			if (sent % 16 === 0) await sleep(1);
			assert.ok(Date.now() < deadline, 'never blocked');
		}
		const drained = once(client, 'drain');
		let settling = true;
		(async () => {
			while (settling) {
				held.splice(0).forEach((r) => r());
				await sleep(2);
			}
		})();
		await drained;
		assert.equal(client.send(buf), true);
		while (seen < sent + 1) await sleep(5);
		settling = false;
		assert.equal(seen, sent + 1);
	} finally {
		client.close();
		peer.close();
		server.close();
	}
});

test('highWaterMark is validated', async () => {
	await assert.rejects(dp.connect(unique(), { highWaterMark: 0 }), RangeError);
	assert.throws(() => dp.host(unique(), { highWaterMark: 'big' }), RangeError);
});

// Send `count` messages of `size` bytes, waiting for 'drain' whenever the queue is full.
async function sendAll(sock, count, size) {
	const buf = Buffer.alloc(size);
	for (let i = 0; i < count; ) {
		buf.writeUInt32LE(i, 0);
		if (sock.send(buf)) i++;
		else await once(sock, 'drain');
	}
}

test('a promise returned by a listener holds its message against highWaterMark', async () => {
	const SIZE = 4096;
	const HWM = 32 * 1024;
	const COUNT = 64;
	const name = unique();
	const held = [];
	const got = [];
	let peer;
	const accepted = new Promise((resolve) => {
		dp.host(name, { highWaterMark: HWM }, (sock) => {
			peer = sock;
			sock.on('message', (d) => {
				got.push(d.readUInt32LE(0));
				return new Promise((r) => held.push(r));
			});
			resolve();
		}).unref();
	});
	const client = await dp.connect(name, { maxQueuedBytes: 64 * 1024 });
	try {
		await accepted;
		const sending = sendAll(client, COUNT, SIZE);
		await sleep(200);
		// Nothing settled yet: delivery stops near the mark instead of running through all.
		assert.ok(got.length < COUNT, `all ${got.length} delivered while held`);
		assert.ok(got.length * SIZE <= 2 * HWM, `${got.length} delivered past the mark`);
		assert.ok(peer.receiveQueueBytes >= HWM, `queue ${peer.receiveQueueBytes} below the mark`);
		// Settle as we go: everything arrives, in order.
		while (got.length < COUNT) {
			held.splice(0).forEach((r) => r());
			await sleep(5);
		}
		held.splice(0).forEach((r) => r());
		await sending;
		assert.deepEqual(got, [...Array(COUNT).keys()]);
		await sleep(20);
		assert.equal(peer.receiveQueueBytes, 0);
	} finally {
		client.close();
		peer?.close();
	}
});

test('a rejected listener promise releases its message and is still reported', () => {
	// In a child process: node:test fails any test that sees an unhandled rejection.
	const r = spawnSync(process.execPath, [path.join(__dirname, 'fixtures', 'reject.js')], {
		encoding: 'utf8',
		timeout: 60000,
	});
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /held \d+ released 0 rejections 1/);
});

test('synchronous listeners hold nothing', async () => {
	const { server, client } = await echoPair();
	try {
		client.on('message', () => 42);
		client.send('ping');
		await nextMessage(client);
		assert.equal(client.receiveQueueBytes, 0);
	} finally {
		client.close();
		server.close();
	}
});
