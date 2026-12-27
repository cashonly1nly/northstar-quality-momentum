// Sandbox entrypoint for predicted-stocks-week-01 (Node 22+, standard library only).
// Runs offline with no secrets: copies PREDICTED.json from the bot directory
// (MAKEFUN_BOT_DIR, default /bot) to the output directory
// (MAKEFUN_OUTPUT_DIR, default /output). Live trading happens outside the
// sandbox via node/bot.mjs on the entrant's own machine.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SOURCE: string = join(BOT_DIR, 'PREDICTED.json');
const DEST: string = join(OUTPUT_DIR, 'PREDICTED.json');

// Validate the bind receipt before copying so a malformed PREDICTED.json
// fails loudly in the sandbox instead of silently producing a bad entry.
if (!existsSync(SOURCE)) {
  console.error(`PREDICTED.json not found at ${SOURCE}`);
  process.exit(1);
}
let payload: { handle?: unknown; order?: unknown; receipt?: unknown };
try {
  payload = JSON.parse(readFileSync(SOURCE, 'utf8')) as typeof payload;
} catch (err) {
  console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  process.exit(1);
}
if (typeof payload.handle !== 'string' || payload.handle.length === 0) {
  console.error('PREDICTED.json is missing a non-empty "handle"');
  process.exit(1);
}
if (!payload.order || typeof payload.order !== 'object') {
  console.error('PREDICTED.json is missing the bind "order" object');
  process.exit(1);
}
if (!payload.receipt || typeof payload.receipt !== 'object') {
  console.error('PREDICTED.json is missing the bind "receipt" object');
  process.exit(1);
}

try {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  copyFileSync(SOURCE, DEST);
} catch (err) {
  console.error(`Failed to copy PREDICTED.json to ${DEST}: ${(err as Error).message}`);
  process.exit(1);
}
// Verify the copy landed intact; a truncated output would fail intake later
// with a much less obvious error than failing here.
try {
  const sourceBytes = statSync(SOURCE).size;
  const destBytes = statSync(DEST).size;
  if (sourceBytes !== destBytes) {
    console.error(`Copied PREDICTED.json size mismatch: source ${sourceBytes} bytes, output ${destBytes} bytes`);
    process.exit(1);
  }
  JSON.parse(readFileSync(DEST, 'utf8')) as unknown;
} catch (err) {
  console.error(`Copied PREDICTED.json at ${DEST} did not verify: ${(err as Error).message}`);
  process.exit(1);
}
console.log(`Copied PREDICTED.json for @${payload.handle} from ${BOT_DIR} to ${OUTPUT_DIR}`);
