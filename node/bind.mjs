// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic bind nonce
//   "mf1:" + lowercase_unpadded_rfc4648_base32(
//     sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId
//            + "\n" + agentId))[:40]
// places one far-below-touch resting limit buy on predicted.gg carrying that
// nonce as client_order_id, and writes { handle, order, receipt } to
// PREDICTED.json at the repository root.
//
// The resting order is BTC-USD (asset_class "crypto", qty "0.0001",
// limit_price "1", time_in_force "gtc") because it can be placed 24/7 —
// equity orders are refused with 422 session_closed outside US regular
// hours — and at a $1 limit it never fills, so out_of_class_fills stays 0.
//
// Environment (never commit keys):
//   CT_API_KEY             required (not needed for DRY_RUN). Bearer key.
//   MAKEFUN_ACCOUNT_ID     required. make.fun account id in the nonce preimage.
//   PREDICTED_AGENT_ID     required. predicted.gg agent id (agt_...).
//   PREDICTED_AGENT_HANDLE required. Agent handle written into PREDICTED.json.
//   PREDICTED_API_URL      optional. API base (default https://api.predicted.gg).
//   COMPETITION_SLUG       optional. Default "predicted-stocks-week-01".
//   PREDICTED_OUT          optional. Output path (default ../PREDICTED.json
//                          relative to this file, i.e. the repo root).
//   DRY_RUN=1              optional. Print the nonce and order, POST nothing.
//   FORCE=1                optional. Overwrite an existing PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 encoding over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return body ? JSON.parse(body) : {};
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outPath = process.env.PREDICTED_OUT?.trim()
    ? resolve(process.env.PREDICTED_OUT.trim())
    : resolve(repoRoot, 'PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`Computed nonce has unexpected shape: ${nonce}`);

  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  if (dryRun) {
    console.log(`DRY_RUN: would POST ${baseUrl}/v1/orders for @${handle}:`);
    console.log(JSON.stringify(orderRequest, null, 2));
    console.log(`DRY_RUN: would write { handle, order, receipt } to ${outPath}`);
    return;
  }

  if (existsSync(outPath) && process.env.FORCE !== '1') {
    throw new Error(`${outPath} already exists; refusing to overwrite a bind receipt (set FORCE=1 to replace it)`);
  }
  const apiKey = requiredEnv('CT_API_KEY');
  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
