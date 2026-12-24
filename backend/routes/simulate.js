// Endpoints that put the regtest network into a state a wallet has to cope
// with: a later clock, a congested mempool, or a transaction package.

const express = require('express');

const { bitcoinRPC } = require('../lib/rpc');
const { resolveMiningAddress } = require('../lib/mining');
const { ensureWalletLoaded } = require('../lib/wallet');
const { assertRegtest, ensureSpendable, withBootstrapLock } = require('./driver');
const cfg = require('../lib/config');
const { HttpError, asyncHandler } = require('../lib/http');

const router = express.Router();
const SATS = 100000000;

// ---------------------------------------------------------------------------
// Time travel
// ---------------------------------------------------------------------------

const MAX_NODE_TIME = 4102444800; // 2100-01-01, comfortably inside uint32 block times
const MAX_FUTURE_BLOCK_SECONDS = 2 * 60 * 60; // consensus limit on block timestamps
const MEDIAN_BLOCKS = 6; // a majority of the 11 blocks behind median time past

const realTime = () => Math.floor(Date.now() / 1000);

// bitcoind has no RPC for reading its clock. The block template does expose it:
// curtime is the timestamp the next block would get.
async function readClock() {
  const [template, chain] = await Promise.all([
    bitcoinRPC('getblocktemplate', [{ rules: ['segwit'] }], false, { quiet: true }),
    bitcoinRPC('getblockchaininfo', [], false, { quiet: true })
  ]);
  const now = realTime();
  const offset = template.curtime - now;
  return {
    nodeTime: template.curtime,
    nodeTimeIso: new Date(template.curtime * 1000).toISOString(),
    medianTime: chain.mediantime,
    medianTimeIso: new Date(chain.mediantime * 1000).toISOString(),
    realTime: now,
    offsetSeconds: offset,
    height: chain.blocks,
    canReset: chain.mediantime <= now + MAX_FUTURE_BLOCK_SECONDS
  };
}

router.get('/time', asyncHandler(async (req, res) => {
  await assertRegtest('Time travel');
  res.json(await readClock());
}));

router.post('/time', asyncHandler(async (req, res) => {
  await assertRegtest('Time travel');
  const body = req.body || {};
  const hasAdvance = body.advanceSeconds !== undefined;
  if (hasAdvance === (body.to !== undefined)) {
    throw new HttpError(400, 'Pass exactly one of advanceSeconds or to');
  }
  const value = Number(hasAdvance ? body.advanceSeconds : body.to);
  if (!Number.isInteger(value) || value < 1) {
    throw new HttpError(400, `${hasAdvance ? 'advanceSeconds' : 'to'} must be a positive whole number of seconds`);
  }
  const mine = body.mine === undefined ? 0 : Number(body.mine);
  if (!Number.isInteger(mine) || mine < 0 || mine > 100) throw new HttpError(400, 'mine must be between 0 and 100');

  const before = await readClock();
  const target = hasAdvance ? before.nodeTime + value : value;
  if (target < before.nodeTime) {
    throw new HttpError(400, 'The clock can only move forward', {
      hint: 'POST /api/time/reset returns to the real time.',
      details: { nodeTime: before.nodeTime, requested: target }
    });
  }
  if (target > MAX_NODE_TIME) {
    throw new HttpError(400, 'The clock cannot move past the year 2100', { details: { maximum: MAX_NODE_TIME } });
  }

  await bitcoinRPC('setmocktime', [target]);
  let minedBlocks = [];
  if (mine > 0) {
    minedBlocks = await bitcoinRPC('generatetoaddress', [mine, await resolveMiningAddress(null)], false, { timeoutMs: 120000 });
  }

  const after = await readClock();
  res.json({
    success: true,
    ...after,
    movedSeconds: target - before.nodeTime,
    minedBlocks,
    note: after.medianTime >= target
      ? 'The clock is frozen at this moment until you move or reset it.'
      : `The clock is frozen at this moment until you move or reset it. Timelocks compare against medianTime, which has not caught up yet: mine ${MEDIAN_BLOCKS} blocks, or pass mine: ${MEDIAN_BLOCKS}.`
  });
}));

router.post('/time/reset', asyncHandler(async (req, res) => {
  await assertRegtest('Time travel');
  const before = await readClock();
  // Blocks must be later than the median time but at most 2 hours ahead of the
  // clock. Past that point the real clock cannot produce a valid block.
  if (!before.canReset) {
    throw new HttpError(409, 'The chain is too far ahead of the real time, so no block could be mined after a reset', {
      hint: 'Disconnect the blocks mined in the future first, with POST /api/chain/reorg or POST /api/chain/reset.',
      details: before
    });
  }
  await bitcoinRPC('setmocktime', [0]);
  res.json({ success: true, ...await readClock() });
}));

// ---------------------------------------------------------------------------
// Fee pressure
// ---------------------------------------------------------------------------

// Approximate vsizes for one block of filler, largest first. A few near the
// standard limit do most of the work, and the tail closes the remaining gap so
// a cheap transaction cannot slip into it. Adds up to slightly over a block.
const FILLER = [
  [99000, 9], [50000, 1], [25000, 2],
  [6000, 2], [3000, 2], [1500, 2], [800, 2], [400, 2], [200, 3],
  [0, 10] // smallest possible, about 94 vB: less than any ordinary payment
];
// Each step up in size pays this much more, so miners take the large ones first
// and fill the gaps with the small ones. It has to outweigh rounding to whole
// satoshis, or the smallest would be mined first and leave the gaps open.
const FILLER_RATE_STEP = 0.006;
// Below this the smallest filler could not be funded without a dust output.
const MIN_PRESSURE_RATE = 5;

// One P2WPKH input and one OP_RETURN output. There is no change: the whole
// input goes to fees, so nothing in the wallet ends up depending on filler.
function fillerVsize(dataLength) {
  const push = dataLength < 76 ? 1 : dataLength < 256 ? 2 : dataLength < 65536 ? 3 : 5;
  const script = 1 + push + dataLength;
  const base = 4 + 1 + 41 + 1 + 8 + (script < 253 ? 1 : script < 65536 ? 3 : 5) + script + 4;
  return Math.ceil((base * 4 + 110) / 4);
}

let pressureRunning = false;

router.post('/mempool/pressure', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const feeRate = Number(body.feeRate);
  const blocks = body.blocks === undefined ? 1 : Number(body.blocks);
  if (body.feeRate === undefined || !Number.isFinite(feeRate) || feeRate < MIN_PRESSURE_RATE || feeRate > 1000) {
    throw new HttpError(400, `feeRate must be between ${MIN_PRESSURE_RATE} and 1000 sat/vB`);
  }
  if (!Number.isInteger(blocks) || blocks < 1 || blocks > cfg.PRESSURE_MAX_BLOCKS) {
    throw new HttpError(400, `blocks must be between 1 and ${cfg.PRESSURE_MAX_BLOCKS}`);
  }
  await assertRegtest('Fee pressure');
  if (pressureRunning) throw new HttpError(409, 'Fee pressure is already being applied');
  pressureRunning = true;
  try {
    res.json(await applyPressure(feeRate, blocks));
  } finally {
    pressureRunning = false;
  }
}));

async function applyPressure(feeRate, blocks) {
  const started = Date.now();
  await ensureWalletLoaded();

  const plan = [];
  for (let b = 0; b < blocks; b++) {
    FILLER.forEach(([size, count], i) => {
      const dataLength = Math.max(4, size - 120);
      const rate = feeRate * (1 + FILLER_RATE_STEP * (FILLER.length - 1 - i));
      const sats = Math.ceil(fillerVsize(dataLength) * rate);
      for (let n = 0; n < count; n++) plan.push({ dataLength, sats });
    });
  }
  const totalBtc = plan.reduce((sum, p) => sum + p.sats, 0) / SATS;
  const bootstrap = await withBootstrapLock(() => ensureSpendable(totalBtc, cfg.FAUCET_MAX_BOOTSTRAP_BLOCKS));

  for (const p of plan) p.address = await bitcoinRPC('getnewaddress', ['fee-pressure', 'bech32'], true, { quiet: true, record: false });

  // Fund every filler from one confirmed transaction, so that each is
  // independent of the others and of anything already in the mempool.
  const funding = await bitcoinRPC('send', [
    plan.map((p) => ({ [p.address]: (p.sats / SATS).toFixed(8) })), null, 'unset', feeRate, { minconf: 1 }
  ], true, { timeoutMs: 120000 });
  // Contains only the funding transaction, so other pending ones stay pending.
  const fundingBlock = await bitcoinRPC('generateblock', [await resolveMiningAddress(null), [funding.txid]], false, { timeoutMs: 60000 });

  const tx = await bitcoinRPC('getrawtransaction', [funding.txid, true], false, { quiet: true });
  const outputs = new Map(tx.vout.map((o) => [o.scriptPubKey.address, o.n]));

  for (const p of plan) {
    const raw = await bitcoinRPC('createrawtransaction', [
      [{ txid: funding.txid, vout: outputs.get(p.address) }], [{ data: '00'.repeat(p.dataLength) }]
    ], false, { quiet: true, record: false });
    const signed = await bitcoinRPC('signrawtransactionwithwallet', [raw], true, { quiet: true, record: false });
    await bitcoinRPC('sendrawtransaction', [signed.hex, 0], false, { quiet: true, record: false });
  }

  const mempool = await bitcoinRPC('getmempoolinfo', [], false, { quiet: true });
  return {
    success: true,
    feeRate,
    blocks,
    transactions: plan.length,
    feesBtc: totalBtc,
    fundingTxid: funding.txid,
    fundingBlock: fundingBlock.hash,
    bootstrap,
    mempool: { size: mempool.size, bytes: mempool.bytes },
    note: `Transactions paying less than ${feeRate} sat/vB now wait behind about ${blocks} full block(s). Mine ${blocks + 1} blocks to clear the mempool.`,
    elapsedMs: Date.now() - started
  };
}

// ---------------------------------------------------------------------------
// Package submission
// ---------------------------------------------------------------------------

router.post('/transaction/submitpackage', asyncHandler(async (req, res) => {
  const { rawtxs, maxFeeRate, maxBurnAmount } = req.body || {};
  if (!Array.isArray(rawtxs) || rawtxs.length < 1 || rawtxs.length > 25 || !rawtxs.every((h) => typeof h === 'string' && h)) {
    throw new HttpError(400, 'rawtxs must be an array of 1 to 25 raw transaction hex strings, parents first and the child last');
  }
  const params = [rawtxs];
  if (maxFeeRate !== undefined || maxBurnAmount !== undefined) params.push(maxFeeRate === undefined ? null : maxFeeRate);
  if (maxBurnAmount !== undefined) params.push(maxBurnAmount);

  const result = await bitcoinRPC('submitpackage', params);
  // The RPC succeeds even when the package is refused, which is easy to miss.
  res.json({ success: result.package_msg === 'success', ...result });
}));

module.exports = router;
