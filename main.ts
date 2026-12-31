// Options Momentum — sandbox entrypoint for predicted-options-all-week-01.
//
// This file is the only thing the grader runs (program/v1, Node 22, standard
// library only, no network, no environment secrets). Its whole job is to hand
// the bind receipt to the grader: copy PREDICTED.json from the repository root
// (/bot) to /output/PREDICTED.json, where the grader reads it.
//
// Before copying, the receipt is checked, not just moved blindly: the file
// must exist and must parse as JSON, and it must carry the three fields the
// bind step writes — handle, order and receipt. A missing or broken receipt
// means the bind never happened, so the run fails loudly here with the file
// named, instead of copying a bad receipt and failing somewhere harder to
// debug. Live trading never runs in this sandbox; it runs on our own machine
// with node/bot.mjs (Deribit option premiums plus SPY underlying momentum).

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const SOURCE = join(BOT_DIR, 'PREDICTED.json');
const DEST = join(OUTPUT_DIR, 'PREDICTED.json');

// The receipt must exist, parse as JSON, and hold the bind fields.
if (!existsSync(SOURCE)) {
  console.error(`PREDICTED.json is missing at ${SOURCE}: the bind receipt was never written, so there is nothing to hand to the grader.`);
  process.exit(1);
}
let receipt;
try {
  receipt = JSON.parse(readFileSync(SOURCE, 'utf8'));
} catch (err) {
  console.error(`PREDICTED.json at ${SOURCE} is not valid JSON: ${(err as Error).message}. Fix the bind receipt before submitting.`);
  process.exit(1);
}
for (const field of ['handle', 'order', 'receipt']) {
  if (receipt[field] === undefined) {
    console.error(`PREDICTED.json at ${SOURCE} has no "${field}": the bind receipt is incomplete. Re-run node/bind.mjs.`);
    process.exit(1);
  }
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(SOURCE, DEST);
  console.log(`PREDICTED.json copied to ${DEST}`);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
