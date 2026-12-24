// Turns Bitcoin Core's ZMQ "sequence" notifications into blocks, reorgs and
// mempool events. One upstream connection is shared by every subscriber, and it
// only exists while somebody is listening.

const { setTimeout: sleep } = require('timers/promises');

const cfg = require('./config');
const { bitcoinRPC } = require('./rpc');
const { ZmqSubscriber } = require('./zmq');

const EVENT_TYPES = ['block', 'block_disconnected', 'reorg', 'tx', 'tx_removed', 'resync'];
const RETRY_MS = 1000;
// Past this backlog, transactions are reported without a fee lookup so that the
// stream keeps up with the node.
const ENRICH_BACKLOG = 200;

const listeners = new Set();
let socket = null;
let retryTimer = null;
let connected = false;
let hadConnection = false;
let lastSequence = null;
let queue = [];
let draining = false;
let disconnected = []; // blocks removed since the last connected block

// Not recorded in /api/logs/rpc: these lookups would crowd out useful entries.
const rpc = (method, params) => bitcoinRPC(method, params, false, { quiet: true, record: false });

function emit(type, data) {
  const event = { type, time: new Date().toISOString(), ...data };
  for (const fn of listeners) fn(event);
}

async function handle({ hash, label }) {
  if (label === 'C') {
    const block = await rpc('getblock', [hash, 1]);
    if (disconnected.length) {
      const removed = disconnected;
      disconnected = [];
      emit('reorg', {
        depth: removed.length,
        forkHeight: block.height - 1,
        oldTip: removed[0],
        newBlock: { hash, height: block.height },
        disconnectedBlocks: removed
      });
    }
    emit('block', {
      hash,
      height: block.height,
      previousHash: block.previousblockhash,
      blockTime: block.time,
      medianTime: block.mediantime,
      txCount: block.nTx,
      txids: block.tx
    });
  } else if (label === 'D') {
    const header = await rpc('getblockheader', [hash]);
    disconnected.push({ hash, height: header.height });
    emit('block_disconnected', { hash, height: header.height });
  } else if (label === 'A') {
    let detail = {};
    if (queue.length < ENRICH_BACKLOG) {
      try {
        const entry = await rpc('getmempoolentry', [hash]);
        detail = {
          vsize: entry.vsize,
          feeSats: Math.round(entry.fees.base * 1e8),
          feeRate: Math.round((entry.fees.base * 1e8 / entry.vsize) * 100) / 100
        };
      } catch (e) { /* already mined or replaced */ }
    }
    emit('tx', { txid: hash, ...detail });
  } else if (label === 'R') {
    emit('tx_removed', { txid: hash });
  }
}

// Strictly in order: a reorg only makes sense as a sequence.
async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length) {
    const item = queue.shift();
    try {
      await handle(item);
    } catch (e) {
      console.error(`Event stream: could not process ${item.label} ${item.hash}: ${e.message}`);
      emit('resync', { reason: 'An event could not be processed' });
    }
  }
  draining = false;
}

function onMessage([topic, body, counter]) {
  if (!body || topic.toString() !== 'sequence' || body.length < 33) return;
  if (counter && counter.length === 4) {
    const n = counter.readUInt32LE(0);
    if (lastSequence !== null && n !== ((lastSequence + 1) >>> 0)) {
      emit('resync', { reason: 'Bitcoin Core dropped notifications' });
    }
    lastSequence = n;
  }
  queue.push({ hash: body.toString('hex', 0, 32), label: String.fromCharCode(body[32]) });
  drain();
}

function connect() {
  retryTimer = null;
  if (!listeners.size || socket) return;

  const sub = new ZmqSubscriber(cfg.ZMQ_SEQUENCE, 'sequence');
  socket = sub;
  sub.on('ready', () => {
    connected = true;
    if (hadConnection) emit('resync', { reason: 'Reconnected to Bitcoin Core' });
    hadConnection = true;
  });
  sub.on('message', onMessage);
  sub.on('close', () => {
    if (socket !== sub) return;
    socket = null;
    connected = false;
    lastSequence = null;
    disconnected = [];
    if (listeners.size) retryTimer = setTimeout(connect, RETRY_MS);
  });
}

function subscribe(fn) {
  listeners.add(fn);
  if (!socket && !retryTimer) connect();
  return () => {
    listeners.delete(fn);
    if (listeners.size) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    hadConnection = false;
    connected = false;
    lastSequence = null;
    queue = [];
    disconnected = [];
    const sub = socket;
    socket = null;
    if (sub) sub.close();
  };
}

async function waitUntilConnected(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!connected && Date.now() < deadline) await sleep(50);
  // The publisher applies a subscription slightly after the handshake.
  if (connected) await sleep(100);
  return connected;
}

module.exports = { EVENT_TYPES, subscribe, waitUntilConnected };
