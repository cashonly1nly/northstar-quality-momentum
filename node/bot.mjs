// northstar-quality-momentum — live US equities bot for predicted-stocks-week-01.
// Node 22+ standard library only; runs on the entrant's own machine, never in
// the make.fun sandbox (which only copies PREDICTED.json via ../main.ts).
//
// Strategy (built for MPPM(gamma=10), where variance is penalised steeply):
// low-volatility quality momentum over SPY, QQQ, IWM, AAPL, MSFT, AMZN,
// GOOGL, META, NVDA, AVGO. A name qualifies when its price is above its
// 20-day SMA and 20-day momentum is positive; qualifiers are ranked by
// momentum / volatility and sized at ~4% of equity each, scaled down when
// 20-day volatility is high, with gross exposure capped at 35% of equity.
// Entry is staged across the Dec 28-30, 2026 sessions (see planOrders):
// session 1 buys ~55% of target, session 2 tops up to target and rotates
// out names that stopped qualifying, session 3 trims the weakest held name
// and tops up the strongest. A minimum basket of five names (filled with
// the best near-qualifiers at reduced size when fewer than five qualify)
// plus the three staged sessions produce at least ten tagged fills without
// concentrating risk. Drawdown brakes: below $97,000 equity no new buys and
// targets halve; below $94,000 everything is flattened.
//
// Every order carries client_order_id "mf1.<commit8>.<n>", where <n> comes
// from a persistent counter in the state file that is incremented and saved
// BEFORE the order is sent, so ids are never reused across restarts (gaps
// after failures are fine). The state file also records which staged phase
// ran on which America/New_York date and which symbol actions were already
// attempted, so a restart never re-buys the same phase.
//
// Environment (never commit keys):
//   CT_API_KEY         required. Bearer key for the bound predicted.gg agent.
//   RACE_COMMIT8       required. First 8 hex chars of the submitted commit SHA.
//   PREDICTED_API_URL  optional. API base (default https://api.predicted.gg).
//   STATE_FILE         optional. State JSON path (default ./bot-state.json).
//   ONCE=1             optional. Run one cycle and exit (default: poll loop).
//   DRY_RUN=1          optional. Print intended orders, POST nothing, and do
//                      not consume order ids or mark phases as done.
//   POLL_INTERVAL_SEC  optional. Seconds between cycles (default 300).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const UNIVERSE = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'META', 'NVDA', 'AVGO'];
export const TRADE_START_DATE = '2026-12-28'; // first staged session (ET)
export const TRADE_END_DATE = '2026-12-30'; // never trade after this ET date
export const MIN_TRADE_USD = 700;
export const MAX_GROSS_FRAC = 0.35;
export const MIN_BASKET = 5;
export const MAX_BASKET = 8;
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests; no I/O, no secrets)
// ---------------------------------------------------------------------------

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Analyse one symbol's daily closes.
 * closes: chronological daily closes (last entry may be today's partial bar).
 * price: latest price (defaults to the last close).
 * Returns null when there is not enough history for a 20-day window.
 */
export function analyzeSeries(closes, price) {
  const clean = (closes ?? []).filter((c) => Number.isFinite(c) && c > 0);
  if (clean.length < 21) return null;
  const px = Number.isFinite(price) && price > 0 ? price : clean[clean.length - 1];
  const sma20 = mean(clean.slice(-20));
  // 20-session momentum: latest price vs the close 20 sessions ago.
  const momentum = px / clean[clean.length - 21] - 1;
  // 20-day realised volatility: stdev of the last 20 daily log returns,
  // annualised with 252 trading days.
  const returns = [];
  for (let i = clean.length - 20; i < clean.length; i += 1) {
    returns.push(Math.log(clean[i] / clean[i - 1]));
  }
  const mu = mean(returns);
  const variance = mean(returns.map((r) => (r - mu) ** 2));
  const vol = Math.sqrt(variance) * Math.sqrt(252);
  const aboveSma = px > sma20;
  const qualifies = aboveSma && momentum > 0;
  // Risk-adjusted momentum; floor vol so a near-flat series cannot explode.
  const score = momentum / Math.max(vol, 0.05);
  return { price: px, sma20, momentum, vol, aboveSma, qualifies, score };
}

/** Volatility scale: full size at <=20% annualised vol, down to 0.5x when hot. */
export function volScale(vol) {
  if (!Number.isFinite(vol) || vol <= 0.2) return 1;
  return Math.max(0.5, 0.2 / vol);
}

/**
 * Pick the basket from analysed symbols.
 * entries: [{ symbol, price, sma20, momentum, vol, aboveSma, qualifies, score }]
 * Qualifiers (above SMA, positive momentum) are taken first, ranked by
 * score, up to MAX_BASKET. If fewer than MIN_BASKET qualify, the best
 * remaining names fill the basket at reduced tier so the staged sessions
 * still clear the >=10 fill gate: "partial" (one condition met) and
 * "filler" (neither met, only used to reach the minimum basket).
 */
export function selectBasket(entries) {
  const ranked = [...entries].sort((a, b) => b.score - a.score);
  const basket = [];
  for (const e of ranked) {
    if (e.qualifies && basket.length < MAX_BASKET) basket.push({ ...e, tier: 'qualifier' });
  }
  if (basket.length < MIN_BASKET) {
    const chosen = new Set(basket.map((b) => b.symbol));
    for (const e of ranked) {
      if (basket.length >= MIN_BASKET) break;
      if (chosen.has(e.symbol)) continue;
      const tier = e.aboveSma || e.momentum > 0 ? 'partial' : 'filler';
      basket.push({ ...e, tier });
      chosen.add(e.symbol);
    }
  }
  return basket;
}

const TIER_FRAC = { qualifier: 0.04, partial: 0.025, filler: 0.018 };

/**
 * Target notional per basket name. ~4% of equity for qualifiers (less for
 * partial/filler), scaled down by volatility, floored so both staged
 * tranches clear the $700 minimum trade, then scaled pro-rata if the
 * basket would exceed the 35% gross cap.
 */
export function computeTargets(basket, equity) {
  const floorUsd = Math.min(1800, equity * 0.02);
  const targets = new Map();
  for (const b of basket) {
    const raw = equity * (TIER_FRAC[b.tier] ?? TIER_FRAC.filler) * volScale(b.vol);
    targets.set(b.symbol, Math.max(raw, floorUsd));
  }
  const gross = [...targets.values()].reduce((a, b) => a + b, 0);
  const cap = equity * MAX_GROSS_FRAC;
  if (gross > cap && gross > 0) {
    const k = cap / gross;
    for (const [sym, v] of targets) targets.set(sym, v * k);
  }
  return targets;
}

/** America/New_York wall-clock parts for a Date, via Intl (DST-safe). */
export function etParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday, // Mon..Sun
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** Trade only Mon-Fri 09:35-15:55 ET, within the Dec 28-30, 2026 window. */
export function isTradingWindow(date = new Date()) {
  const et = etParts(date);
  if (et.weekday === 'Sat' || et.weekday === 'Sun') return false;
  if (et.date < TRADE_START_DATE || et.date > TRADE_END_DATE) return false;
  return et.minutes >= 9 * 60 + 35 && et.minutes <= 15 * 60 + 55;
}

/** Staged phase for an ET date: Dec 28 -> 1, Dec 29 -> 2, Dec 30 -> 3. */
export function phaseForDate(etDate) {
  if (etDate <= '2026-12-28') return 1;
  if (etDate === '2026-12-29') return 2;
  return 3;
}

/**
 * Plan one staged session's orders. Pure: takes a snapshot, returns intents.
 *   phase     1 | 2 | 3
 *   equity    account equity in USD
 *   basket    selectBasket() output (each entry has symbol, price, score, tier)
 *   targets   Map symbol -> target notional (computeTargets output)
 *   positions Map symbol -> { qty, markPrice } for everything currently held
 *   acted     Set of symbols already attempted this phase/date (idempotency)
 * Intents: [{ symbol, side, notional? , qty?, price, reason }]
 * Buys are by notional, sells by qty, matching the predicted.gg wire format.
 */
export function planOrders({ phase, equity, basket, targets, positions, acted = new Set(), analysedSymbols = null }) {
  const intents = [];
  const basketBySymbol = new Map(basket.map((b) => [b.symbol, b]));
  const heldValue = (sym) => {
    const pos = positions.get(sym);
    if (!pos || !(pos.qty > 0)) return 0;
    const px = basketBySymbol.get(sym)?.price ?? pos.markPrice;
    return Number.isFinite(px) && px > 0 ? pos.qty * px : 0;
  };

  // Drawdown brakes override staging.
  if (equity < 94000) {
    for (const [sym, pos] of positions) {
      if (pos.qty > 0 && !acted.has(sym)) {
        intents.push({ symbol: sym, side: 'sell', qty: pos.qty, price: pos.markPrice ?? null, reason: 'flatten: equity below 94000' });
      }
    }
    return intents;
  }
  const noBuys = equity < 97000;
  const targetScale = noBuys ? 0.5 : 1;

  const heldBasket = basket.filter((b) => heldValue(b.symbol) > 0);
  // A fresh start on the last session behaves like a full entry, otherwise
  // there would be nothing to trim and too few fills.
  const effectivePhase = phase === 3 && heldBasket.length === 0 ? 2 : phase;

  let weakest = null;
  let strongest = null;
  if (effectivePhase === 3 && heldBasket.length > 0) {
    const byScore = [...heldBasket].sort((a, b) => a.score - b.score);
    weakest = byScore[0].symbol;
    strongest = [...basket].sort((a, b) => b.score - a.score)[0].symbol;
    if (strongest === weakest && basket.length > 1) {
      strongest = [...basket].sort((a, b) => b.score - a.score)[1].symbol;
    }
  }

  // Desired holding value per basket name for this phase.
  const desired = new Map();
  for (const b of basket) {
    const target = (targets.get(b.symbol) ?? 0) * targetScale;
    const current = heldValue(b.symbol);
    let want;
    if (effectivePhase === 1) {
      want = 0.55 * target;
    } else if (effectivePhase === 2) {
      want = target;
    } else if (b.symbol === weakest) {
      const trim = Math.min(current, Math.max(0.25 * current, MIN_TRADE_USD + 50));
      want = Math.max(0, current - trim);
    } else if (b.symbol === strongest) {
      want = Math.max(1.25 * target, current + MIN_TRADE_USD + 100);
    } else {
      want = target;
    }
    desired.set(b.symbol, want);
  }

  // Rotate out held names that were analysed but no longer make the basket.
  // A held name whose price fetch failed is left alone, never sold blind.
  for (const [sym, pos] of positions) {
    if (basketBySymbol.has(sym) || !(pos.qty > 0) || acted.has(sym)) continue;
    if (analysedSymbols && !analysedSymbols.has(sym)) continue;
    const value = heldValue(sym);
    if (value >= MIN_TRADE_USD) {
      intents.push({ symbol: sym, side: 'sell', qty: pos.qty, price: pos.markPrice ?? null, reason: 'rotate out: not in basket' });
    }
  }

  // Basket deltas. Sells first so buys can reuse the gross budget.
  const sells = [];
  const buys = [];
  for (const b of basket) {
    if (acted.has(b.symbol)) continue;
    const current = heldValue(b.symbol);
    const delta = desired.get(b.symbol) - current;
    if (delta <= -MIN_TRADE_USD) {
      const pos = positions.get(b.symbol);
      const sellQty = Math.min(pos.qty, Math.abs(delta) / b.price);
      if (sellQty > 0) {
        const reason = b.symbol === weakest && effectivePhase === 3
          ? 'trim weakest held name'
          : noBuys ? 'halve target: equity below 97000' : 'trim to target';
        sells.push({ symbol: b.symbol, side: 'sell', qty: sellQty, price: b.price, reason });
      }
    } else if (delta >= MIN_TRADE_USD && !noBuys) {
      const reason = effectivePhase === 1
        ? 'staged entry 55% of target'
        : b.symbol === strongest && effectivePhase === 3
          ? 'top up strongest name'
          : 'top up to target';
      buys.push({ symbol: b.symbol, side: 'buy', notional: delta, price: b.price, reason });
    }
  }

  // Enforce the gross cap on the projected book (current holdings, minus
  // planned sells at reference price, plus planned buys).
  let projected = 0;
  for (const sym of positions.keys()) projected += heldValue(sym);
  for (const s of sells) projected -= s.qty * (s.price ?? 0);
  for (const s of intents) projected -= s.qty * (s.price ?? 0); // rotate-out sells
  const grossCap = equity * MAX_GROSS_FRAC;
  const cappedBuys = [];
  for (const buy of buys) {
    const room = grossCap - projected;
    if (room < MIN_TRADE_USD) break;
    const notional = Math.min(buy.notional, room);
    if (notional >= MIN_TRADE_USD) {
      cappedBuys.push({ ...buy, notional });
      projected += notional;
    }
  }
  return [...intents, ...sells, ...cappedBuys];
}

// ---------------------------------------------------------------------------
// State file: persistent order counter + phase/action records
// ---------------------------------------------------------------------------

export function loadState(stateFile) {
  if (existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      return {
        counter: Number.isInteger(parsed.counter) && parsed.counter >= 0 ? parsed.counter : 0,
        phases: parsed.phases && typeof parsed.phases === 'object' ? parsed.phases : {},
        actions: Array.isArray(parsed.actions) ? parsed.actions : [],
      };
    } catch (err) {
      throw new Error(`State file ${stateFile} is unreadable (${err.message}); refusing to trade with a reset counter`);
    }
  }
  return { counter: 0, phases: {}, actions: [] };
}

export function saveState(stateFile, state) {
  mkdirSync(dirname(resolve(stateFile)), { recursive: true });
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, stateFile);
}

/** Next tagged client_order_id; caller must save state BEFORE sending. */
export function nextClientOrderId(state, commit8) {
  state.counter += 1;
  return `mf1.${commit8}.${state.counter}`;
}

// ---------------------------------------------------------------------------
// predicted.gg API + Yahoo Finance prices
// ---------------------------------------------------------------------------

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
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
    err.status = res.status; // a definite HTTP refusal, safe to retry later
    throw err;
  }
  return body ? JSON.parse(body) : {};
}

/**
 * Daily closes + latest price from Yahoo Finance's chart API.
 * Throws on any failure; the caller falls back to the position mark price.
 */
export async function fetchYahooSeries(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=6mo`;
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; northstar-quality-momentum/1.0)' },
  });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo returned no chart result for ${symbol}`);
  const closes = (result.indicators?.quote?.[0]?.close ?? []).filter((c) => Number.isFinite(c) && c > 0);
  const price = Number(result.meta?.regularMarketPrice);
  if (closes.length < 21) throw new Error(`Yahoo returned only ${closes.length} closes for ${symbol}`);
  return { closes, price: Number.isFinite(price) && price > 0 ? price : closes[closes.length - 1] };
}

function parsePositions(doc) {
  const items = Array.isArray(doc) ? doc : doc?.items ?? doc?.positions ?? [];
  const positions = new Map();
  for (const p of items) {
    const symbol = String(p.symbol ?? '');
    const qty = Number(p.qty ?? 0);
    if (!symbol || !Number.isFinite(qty)) continue;
    const mark = Number(p.mark_price ?? p.markPrice);
    positions.set(symbol, { qty, markPrice: Number.isFinite(mark) && mark > 0 ? mark : null });
  }
  return positions;
}

// ---------------------------------------------------------------------------
// One trading cycle
// ---------------------------------------------------------------------------

async function cycle(cfg, state) {
  const now = new Date();
  const et = etParts(now);
  if (et.date > TRADE_END_DATE) {
    console.log(`[${now.toISOString()}] ET date ${et.date} is after ${TRADE_END_DATE}; race window over, exiting.`);
    return false; // stop polling
  }
  if (!isTradingWindow(now)) {
    console.log(`[${now.toISOString()}] outside trading window (ET ${et.date} ${et.weekday}, minute ${et.minutes}); waiting.`);
    return true;
  }
  const phase = phaseForDate(et.date);
  const phaseKey = `${et.date}:phase${phase}`;
  const phaseDone = Boolean(state.phases[phaseKey]);

  const [account, positionsDoc] = await Promise.all([
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? account.portfolio_value ?? account.total_equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const positions = parsePositions(positionsDoc);
  console.log(`[${now.toISOString()}] ET ${et.date} phase ${phase} equity $${equity.toFixed(2)} positions ${[...positions.keys()].join(',') || 'none'}${cfg.dryRun ? ' DRY_RUN' : ''}`);

  // Drawdown brakes run even if today's phase already completed.
  const hasPositions = [...positions.values()].some((p) => p.qty > 0);
  const flattening = equity < 94000 && hasPositions;
  const drawdownMode = equity < 97000 && hasPositions;
  if (phaseDone && !drawdownMode) {
    console.log(`Phase ${phase} for ${et.date} already recorded; nothing to do (idempotent restart).`);
    return true;
  }

  // External prices per symbol; one symbol failing never blocks the rest.
  const analysed = [];
  for (const symbol of UNIVERSE) {
    try {
      const { closes, price } = await fetchYahooSeries(symbol);
      const a = analyzeSeries(closes, price);
      if (a) analysed.push({ symbol, ...a });
      else console.warn(`  ${symbol}: insufficient history, skipped`);
    } catch (err) {
      const mark = positions.get(symbol)?.markPrice;
      console.warn(`  ${symbol}: price fetch failed (${err.message})${mark ? `; holding at mark $${mark}, not rebalanced` : '; skipped'}`);
    }
  }
  if (analysed.length < MIN_BASKET && !flattening) {
    console.warn(`Only ${analysed.length} symbols priced; not recording phase ${phase}, will retry next cycle.`);
    return true;
  }

  const basket = selectBasket(analysed);
  const targets = computeTargets(basket, equity);
  for (const b of basket) {
    console.log(`  ${b.symbol} ${b.tier} px $${b.price.toFixed(2)} mom ${(b.momentum * 100).toFixed(2)}% vol ${(b.vol * 100).toFixed(1)}% score ${b.score.toFixed(3)} target $${(targets.get(b.symbol) ?? 0).toFixed(0)}`);
  }

  // Drawdown actions use their own namespace so a name bought earlier today
  // can still be halved/flattened, while repeated drawdown cycles stay
  // idempotent within the day.
  const actionPrefix = equity < 97000 ? `dd:${et.date}` : phaseKey;
  const acted = new Set(
    state.actions.filter((a) => a.startsWith(`${actionPrefix}:`)).map((a) => a.slice(actionPrefix.length + 1)),
  );
  const intents = planOrders({
    phase,
    equity,
    basket,
    targets,
    positions,
    acted,
    analysedSymbols: new Set(analysed.map((a) => a.symbol)),
  });
  if (intents.length === 0) {
    console.log('No orders planned this cycle.');
    if (!cfg.dryRun && !flattening && !phaseDone) {
      state.phases[phaseKey] = { phase, date: et.date, completedAt: now.toISOString(), orders: 0 };
      saveState(cfg.stateFile, state);
    }
    return true;
  }

  let sent = 0;
  let definiteFailures = 0;
  // Dry runs preview ids from a scratch counter so real ids are not consumed.
  const previewState = { counter: state.counter };
  for (const intent of intents) {
    const clientOrderId = cfg.dryRun
      ? nextClientOrderId(previewState, cfg.commit8)
      : nextClientOrderId(state, cfg.commit8);
    const orderRequest = {
      client_order_id: clientOrderId,
      symbol: intent.symbol,
      asset_class: ASSET_CLASS,
      side: intent.side,
      type: 'market',
      time_in_force: TIME_IN_FORCE,
      ...(intent.side === 'buy'
        ? { notional: intent.notional.toFixed(2) }
        : { qty: intent.qty.toFixed(6) }),
    };
    const size = intent.side === 'buy' ? `$${orderRequest.notional}` : `${orderRequest.qty} sh`;
    if (cfg.dryRun) {
      console.log(`  DRY_RUN would ${intent.side} ${size} ${intent.symbol} id=${clientOrderId} (${intent.reason})`);
      sent += 1;
      continue;
    }
    // Persist the consumed counter and the attempted action BEFORE sending:
    // a crash after this point can waste an id but can never reuse one or
    // repeat this phase's action for this symbol.
    const actionKey = `${actionPrefix}:${intent.symbol}`;
    if (!state.actions.includes(actionKey)) state.actions.push(actionKey);
    saveState(cfg.stateFile, state);
    try {
      const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const status = accepted.order?.status ?? 'accepted';
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      console.log(`  ${intent.side} ${size} ${intent.symbol} id=${clientOrderId} order=${orderId} status=${status} (${intent.reason})`);
      sent += 1;
    } catch (err) {
      console.error(`  order failed ${intent.side} ${size} ${intent.symbol} id=${clientOrderId}: ${err.message}`);
      if (err.status) {
        // Definite HTTP refusal: the order was not accepted, so allow a
        // retry on a later cycle. Network errors stay marked (ambiguous).
        definiteFailures += 1;
        state.actions = state.actions.filter((a) => a !== actionKey);
        saveState(cfg.stateFile, state);
      }
    }
  }

  if (!cfg.dryRun) {
    if ((sent > 0 || definiteFailures === 0) && !phaseDone) {
      state.phases[phaseKey] = { phase, date: et.date, completedAt: new Date().toISOString(), orders: sent };
      saveState(cfg.stateFile, state);
      console.log(`Phase ${phase} for ${et.date} recorded (${sent} orders sent).`);
    } else {
      console.warn(`All ${definiteFailures} orders were refused; phase ${phase} not recorded, will retry next cycle.`);
    }
  }
  return true;
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!commit8 || !COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8,
    stateFile: process.env.STATE_FILE?.trim() || './bot-state.json',
    dryRun: process.env.DRY_RUN === '1',
    once: process.env.ONCE === '1',
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '300') || 300),
  };
  const state = loadState(cfg.stateFile);
  console.log(`northstar-quality-momentum starting (commit8=${commit8}, counter=${state.counter}, dryRun=${cfg.dryRun}, once=${cfg.once}, poll=${cfg.pollSec}s, state=${cfg.stateFile})`);

  for (;;) {
    let keepGoing = true;
    try {
      keepGoing = await cycle(cfg, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (cfg.once || !keepGoing) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
