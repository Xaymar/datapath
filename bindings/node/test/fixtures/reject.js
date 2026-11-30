/*
Low Latency IPC Library for high-speed traffic
Copyright (C) 2019 - 2026 Narta Xaymar Dirks <info@xaymar.com>

SPDX-License-Identifier: BSD-3-Clause
*/

'use strict';
// A 'message' listener returns a promise that rejects. The message must count
// toward the queue while the promise is pending, stop counting once it rejects,
// and the rejection must still surface exactly once, as it would with emit().
const { once } = require('node:events');
const dp = require('../..');

let rejections = 0;
process.on('unhandledRejection', (e) => {
	if (e.message === 'handler failed') rejections++;
});

(async () => {
	const name = `dp-node-reject-${process.pid}`;
	let peer;
	const accepted = new Promise((resolve) => {
		dp.host(name, (sock) => {
			peer = sock;
			resolve();
		}).unref();
	});
	const client = await dp.connect(name);
	await accepted;
	let reject;
	peer.once('message', () => new Promise((_, r) => (reject = r)));
	const second = once(peer, 'message');
	client.send('one');
	client.send('two');
	await second;
	const held = peer.receiveQueueBytes;
	reject(new Error('handler failed'));
	await new Promise((r) => setTimeout(r, 50));
	console.log(`held ${held} released ${peer.receiveQueueBytes} rejections ${rejections}`);
	client.close();
	peer.close();
	process.exitCode = held > 0 ? 0 : 1;
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
