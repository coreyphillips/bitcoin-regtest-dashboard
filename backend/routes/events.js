// Live chain and mempool events over server-sent events.

const express = require('express');

const cfg = require('../lib/config');
const { EVENT_TYPES, subscribe, waitUntilConnected } = require('../lib/events');
const { openStream } = require('../lib/sse');
const { bitcoinRPC } = require('../lib/rpc');
const { HttpError, asyncHandler } = require('../lib/http');

const router = express.Router();
let openStreams = 0;

router.get('/events', asyncHandler(async (req, res) => {
  const wanted = String(req.query.types || '').split(',').map((t) => t.trim()).filter(Boolean);
  const unknown = wanted.filter((t) => !EVENT_TYPES.includes(t));
  if (unknown.length) {
    throw new HttpError(400, `Unknown event types: ${unknown.join(', ')}`, { details: { validTypes: EVENT_TYPES } });
  }
  if (openStreams >= cfg.MAX_EVENT_STREAMS) {
    throw new HttpError(503, 'Too many concurrent event streams', { details: { limit: cfg.MAX_EVENT_STREAMS } });
  }

  // resync says that events were missed, so it is always delivered.
  const types = new Set(wanted.length ? [...wanted, 'resync'] : EVENT_TYPES);
  let stream = null;
  const early = [];
  let released = false;

  openStreams++;
  const unsubscribe = subscribe((event) => {
    if (!types.has(event.type)) return;
    if (stream) stream.send(event.type, event); else early.push(event);
  });
  const release = () => {
    if (released) return;
    released = true;
    openStreams--;
    unsubscribe();
  };
  res.on('close', release);

  try {
    // Fail before opening the stream, so the client gets a real status code.
    if (!await waitUntilConnected(5000)) {
      throw new HttpError(503, `Cannot reach Bitcoin Core's event feed at ${cfg.ZMQ_SEQUENCE}`, {
        hint: 'bitcoind must run with -zmqpubsequence. Set BITCOIN_ZMQ_SEQUENCE when using an external node.'
      });
    }
    const chain = await bitcoinRPC('getblockchaininfo', [], false, { quiet: true });
    if (released) return; // client hung up while waiting

    const opened = openStream(req, res);
    opened.onClose(release);
    opened.send('ready', { height: chain.blocks, bestBlockHash: chain.bestblockhash, types: [...types] });
    for (const event of early) opened.send(event.type, event);
    stream = opened;
  } catch (e) {
    release();
    throw e;
  }
}));

module.exports = router;
