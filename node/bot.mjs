// Options Momentum — live options bot for predicted-options-all-week-01.
//
// Trades single-leg options on predicted.gg with a plain 4-over-12
// moving-average momentum rule, long-or-flat, at most 15% of equity in any
// one position. Two legs, matched to the two venues in the race:
//
//   * Deribit (24/7): BTC and ETH USDC-settled options. Prices are the live
//     mid of Deribit's public ticker; the signal runs on the option premium
//     itself, so a rising premium opens a long and a falling one flattens.
//   * US listed (NYSE regular session only): one SPY call and one SPY put,
//     both expiring 2027-01-15, struck at the money when the race week starts.
//     The signal runs on SPY's own 5-minute closes from Yahoo Finance, since
//     predicted.gg serves no option quotes: momentum up buys the call,
//     momentum down buys the put, flat momentum holds nothing.
//
// Why the US leg matters: predicted.gg signs the race window on the NYSE
// trading-day grid only when it holds at least one US listed option fill.
// A window of Deribit fills alone is signed on the 365-day UTC grid, which
// this race's 252-period annualisation does not suit. So the bot carries a
// small insurance rule: if no US option order has been accepted yet and the
// session is past 19:00 UTC, it opens a small position in the signal's
// direction (a call when there is no signal yet) to make sure the window
// gets its US fill.
//
// Every race order carries client_order_id "mf1.<commit8>.<n>" with a
// counter that survives restarts in the state file, so a VM reboot never
// reuses a tag. History, the counter, the chosen OCC symbols and the
// US-fill flag live in a state file OUTSIDE this repo
// (~/workspace/make-fun/predicted-options-run/state.json); the repo itself
// ships no keys and no runtime state.
//
// Environment (never commit keys):
//   CT_API_KEY         API key of the bound predicted.gg agent (required)
//   RACE_COMMIT8       First 8 hex chars of the submitted commit SHA (required)
//   PREDICTED_API_URL  Base URL of the predicted.gg API (default https://api.predicted.gg)
//   CT_API_URL         Same as PREDICTED_API_URL, kept for compatibility
//   TRADE_SYMBOLS      Deribit symbols, comma-separated
//                      (default BTC_USDC-29JAN27-50000-C,ETH_USDC-29JAN27-1600-P)
//   US_EXPIRY          US option expiry YYYY-MM-DD (default 2027-01-15)
//   US_UNDERLYING      US underlying (default SPY)
//   POLL_INTERVAL_SEC  Seconds between ticks (default 300)
//   MAX_POSITION_FRAC  Max equity fraction per position (default 0.15)
//   STATE_FILE         Path of the persisted state file
//   DRY_RUN            Set to "1" to log the orders it would place and place none
//   ONCE               Set to "1" to run one tick and exit

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_DERIBIT = ['BTC_USDC-29JAN27-50000-C', 'ETH_USDC-29JAN27-1600-P'];
const DERIBIT_API = 'https://www.deribit.com/api/v2/public';
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const US_EXPIRY_DEFAULT = '2027-01-15';
const US_UNDERLYING_DEFAULT = 'SPY';

// The fast average must sit this far from the slow one before the bot acts.
const SIGNAL_BAND = 0.004;
// How many closing prices make a signal trustworthy.
const WARMUP = 12;
// The bot keeps at most this many prices per series in memory and on disk.
const HISTORY_CAP = 32;
// Do not bother trading when the move is smaller than this share of equity.
const MIN_MOVE_FRAC = 0.01;
// NYSE regular session in UTC: 14:30-21:00, Monday to Friday.
const SESSION_OPEN_MIN = 14 * 60 + 30;
const SESSION_CLOSE_MIN = 21 * 60;
// Friday 2027-01-01 is a NYSE holiday; the race ends Monday 2027-01-04.
const NYSE_HOLIDAYS = new Set(['2027-01-01']);
// After this UTC time on a session day, force a small US trade if the window
// still has no US option fill (see the header note).
const US_FORCE_HOUR_UTC = 19;
// Size of the forced US trade, as a share of equity.
const US_FORCE_FRAC = 0.05;
// A Deribit ticker older than this is stale: trade on no price, not an old one.
const DERIBIT_MAX_AGE_MS = 120_000;
// A Yahoo 5-minute bar older than this is stale (e.g. yesterday's close at
// the session open, before today's first bar completes).
const US_BAR_MAX_AGE_MS = 30 * 60 * 1000;
// Black-Scholes inputs used ONLY to size US orders (never for the signal).
const BS_VOL = 0.25;
const BS_RATE = 0.04;

// Deribit sizes are in coins: 0.01 BTC steps, 0.1 ETH steps.
function deribitQtyRule(symbol) {
  if (symbol.toUpperCase().startsWith('BTC_')) return { decimals: 2, min: 0.01 };
  if (symbol.toUpperCase().startsWith('ETH_')) return { decimals: 1, min: 0.1 };
  return { decimals: 2, min: 0.01 };
}

function mustHaveEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function firstEnv(names) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return '';
}

function stamp() {
  return new Date().toISOString();
}

async function predictedJson(baseUrl, apiKey, path, body) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    method: body ? 'POST' : 'GET',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`predicted.gg ${res.status} on ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Deribit public ticker: mid of best bid/ask, mark price when one side is empty.
async function deribitMid(symbol) {
  const res = await fetch(`${DERIBIT_API}/ticker?instrument_name=${encodeURIComponent(symbol)}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Deribit ticker HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const r = doc?.result ?? {};
  const ts = Number(r.timestamp);
  if (Number.isFinite(ts) && Date.now() - ts > DERIBIT_MAX_AGE_MS) return null;
  const bid = Number(r.best_bid_price);
  const ask = Number(r.best_ask_price);
  if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0) return (bid + ask) / 2;
  const mark = Number(r.mark_price);
  if (Number.isFinite(mark) && mark > 0) return mark;
  return null;
}

// Yahoo 5-minute closes for the underlying, newest last. Tries both hosts.
async function yahooCloses(symbol) {
  let lastErr = null;
  for (const host of YAHOO_HOSTS) {
    try {
      const res = await fetch(
        // Two days, not one: at the 14:30 UTC open today's chart holds at
        // most one bar, so a 1-day range cannot warm the 12-bar signal up.
        `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=2d&interval=5m`,
        { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15_000) },
      );
      if (!res.ok) throw new Error(`Yahoo ${res.status}`);
      const doc = await res.json();
      const result = doc?.chart?.result?.[0];
      const closes = result?.indicators?.quote?.[0]?.close ?? [];
      const times = result?.timestamp ?? [];
      const bars = [];
      for (let i = 0; i < closes.length; i++) {
        const c = Number(closes[i]);
        if (Number.isFinite(c) && c > 0) bars.push({ t: Number(times[i] ?? 0), close: c });
      }
      if (bars.length) return bars;
      throw new Error('Yahoo returned no closes');
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('Yahoo price fetch failed');
}

// Momentum direction from closing prices: +1 / -1 / 0, null until warmed up.
function momentumDirection(closes) {
  if (closes.length < WARMUP) return null;
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = avg(closes.slice(-4));
  const slow = avg(closes.slice(-WARMUP));
  const gap = (fast - slow) / slow;
  if (gap > SIGNAL_BAND) return 1;
  if (gap < -SIGNAL_BAND) return -1;
  return 0;
}

// Standard normal CDF (Abramowitz-Stegun), good enough for sizing only.
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const cdf = 1 - Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? cdf : 1 - cdf;
}

// Black-Scholes value of a SPY call/put, used only to size orders.
function bsPremium(underlying, strike, isCall, expiryIso) {
  const now = Date.now();
  const expiryMs = Date.parse(`${expiryIso}T21:00:00Z`);
  const years = Math.max((expiryMs - now) / (365.25 * 24 * 3600 * 1000), 0.001);
  const vol = BS_VOL * Math.sqrt(years);
  const d1 = (Math.log(underlying / strike) + (BS_RATE + (BS_VOL * BS_VOL) / 2) * years) / vol;
  const d2 = d1 - vol;
  const disc = Math.exp(-BS_RATE * years);
  if (isCall) return underlying * normCdf(d1) - strike * disc * normCdf(d2);
  return strike * disc * normCdf(-d2) - underlying * normCdf(-d1);
}

// OCC symbol: SPY270115C00730000 = SPY call, $730 strike, expiring 2027-01-15.
function occSymbol(underlying, expiryIso, strike, isCall) {
  const [y, m, d] = expiryIso.split('-');
  const strikeText = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${y.slice(2)}${m}${d}${isCall ? 'C' : 'P'}${strikeText}`;
}

function inNyseSession(now = new Date()) {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const date = now.toISOString().slice(0, 10);
  if (NYSE_HOLIDAYS.has(date)) return false;
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minutes >= SESSION_OPEN_MIN && minutes < SESSION_CLOSE_MIN;
}

// Round a quantity down to `decimals` places, as the decimal string orders take.
function floorQty(qty, decimals) {
  const scale = 10 ** decimals;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(decimals);
}

function loadState(path) {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    return {
      seq: Number(doc.seq) || 0,
      histories: doc.histories ?? {},
      usSymbols: doc.usSymbols ?? null,
      usFilled: Boolean(doc.usFilled),
      lastBar: doc.lastBar ?? {},
    };
  } catch {
    return { seq: 0, histories: {}, usSymbols: null, usFilled: false, lastBar: {} };
  }
}

function saveState(cfg) {
  const doc = {
    seq: cfg.seq,
    histories: Object.fromEntries(cfg.histories),
    usSymbols: cfg.usSymbols,
    usFilled: cfg.usFilled,
    lastBar: Object.fromEntries(cfg.lastBar),
  };
  mkdirSync(dirname(cfg.stateFile), { recursive: true });
  writeFileSync(cfg.stateFile, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function pushHistory(cfg, key, price) {
  const series = cfg.histories.get(key) ?? [];
  series.push(price);
  if (series.length > HISTORY_CAP) series.shift();
  cfg.histories.set(key, series);
  return series;
}

// Confirm the two OCC symbols exist on predicted.gg before trading them.
// Scans the SPY option list, stopping as soon as both are found.
async function verifyOccSymbols(cfg) {
  const want = new Set([cfg.usSymbols.call, cfg.usSymbols.put]);
  const found = new Set();
  let cursor = null;
  for (let page = 0; page < 50 && found.size < want.size; page++) {
    const q = `/v1/instruments?underlying=${encodeURIComponent(cfg.usUnderlying)}&asset_class=option&limit=100` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    let doc;
    try {
      doc = await predictedJson(cfg.baseUrl, cfg.apiKey, q);
    } catch (err) {
      console.error(`[${stamp()}] OCC verify failed on page ${page}: ${err.message}; trading constructed symbols anyway`);
      return false;
    }
    for (const it of doc.items ?? []) if (want.has(it.symbol)) found.add(it.symbol);
    cursor = doc.next_cursor;
    if (!doc.has_more || !cursor) break;
  }
  const ok = found.size === want.size;
  console.log(`[${stamp()}] OCC verify: ${[...found].join(', ') || 'none found'} (want ${[...want].join(', ')})`);
  return ok;
}

async function placeOrder(cfg, order) {
  cfg.seq += 1;
  const tag = `mf1.${cfg.commit8}.${cfg.seq}`;
  const request = { client_order_id: tag, ...order };
  if (cfg.dryRun) {
    const size = request.qty ?? request.notional;
    console.log(`[${stamp()}] DRY_RUN would ${request.side} ${size} ${request.symbol} id=${tag}`);
    saveState(cfg);
    return { dryRun: true, client_order_id: tag };
  }
  let accepted;
  try {
    accepted = await predictedJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', request);
  } catch (err) {
    console.error(`[${stamp()}] ${request.symbol} order refused: ${err.message}`);
    saveState(cfg);
    return null;
  }
  saveState(cfg);
  const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
  console.log(
    `[${stamp()}] ${request.side} ${request.qty} ${request.symbol} id=${tag} order=${orderId} status=${accepted.order?.status ?? 'accepted'}`,
  );
  return accepted;
}

// One Deribit option: momentum on its own premium, long-or-flat.
async function tradeDeribit(cfg, symbol, equity, held) {
  let price;
  try {
    price = await deribitMid(symbol);
  } catch (err) {
    console.error(`[${stamp()}] Deribit price fetch failed for ${symbol}, tick skipped: ${err.message}`);
    return;
  }
  if (price === null) {
    console.warn(`[${stamp()}] ${symbol} skipped: no Deribit price`);
    return;
  }
  const series = pushHistory(cfg, symbol, price);
  const direction = momentumDirection(series);
  console.log(`[${stamp()}] ${symbol} $${price.toFixed(2)} history=${series.length}/${WARMUP} direction=${direction === null ? 'warming' : direction}`);
  if (direction === null) return;

  const current = held.get(symbol) ?? { qty: 0, qtyText: '0' };
  const rule = deribitQtyRule(symbol);
  const targetValue = direction > 0 ? equity * cfg.maxPosFrac : 0;
  const heldValue = current.qty * price;
  const move = targetValue - heldValue;
  if (Math.abs(move) < equity * MIN_MOVE_FRAC) {
    console.log(`[${stamp()}] ${symbol} no trade: desired move $${Math.abs(move).toFixed(2)} under 1% of equity`);
    return;
  }

  if (move > 0) {
    const qty = floorQty(move / price, rule.decimals);
    if (!(Number(qty) >= rule.min)) return;
    await placeOrder(cfg, {
      symbol,
      asset_class: 'option',
      side: 'buy',
      type: 'market',
      qty,
      time_in_force: 'day',
    });
  } else {
    const qty = targetValue === 0 ? current.qtyText : floorQty(Math.min(current.qty, Math.abs(move) / price), rule.decimals);
    if (!(Number(qty) > 0)) return;
    await placeOrder(cfg, {
      symbol,
      asset_class: 'option',
      side: 'sell',
      type: 'market',
      qty,
      time_in_force: 'day',
    });
  }
}

// Pick the US strike once for the race: nearest $5 to SPY, Jan-15 expiry.
async function pickUsSymbols(cfg, spyPrice) {
  const strike = Math.round(spyPrice / 5) * 5;
  cfg.usSymbols = {
    strike,
    expiry: cfg.usExpiry,
    call: occSymbol(cfg.usUnderlying, cfg.usExpiry, strike, true),
    put: occSymbol(cfg.usUnderlying, cfg.usExpiry, strike, false),
  };
  console.log(`[${stamp()}] US leg: ${cfg.usUnderlying} $${spyPrice.toFixed(2)} -> strike $${strike} ${cfg.usExpiry} (${cfg.usSymbols.call} / ${cfg.usSymbols.put})`);
  await verifyOccSymbols(cfg);
  saveState(cfg);
}

// One US listed option tick: only inside the NYSE regular session.
async function tradeUs(cfg, equity, held) {
  const now = new Date();
  if (!inNyseSession(now)) {
    console.log(`[${stamp()}] outside NYSE regular hours; US leg idle`);
    return;
  }

  let bars;
  try {
    bars = await yahooCloses(cfg.usUnderlying);
  } catch (err) {
    console.error(`[${stamp()}] Yahoo ${cfg.usUnderlying} fetch failed, US tick skipped: ${err.message}`);
    return;
  }
  const latest = bars[bars.length - 1];
  const spyPrice = latest.close;

  // Never trade on a stale bar: before today's first 5-minute bar completes,
  // the latest bar is yesterday's close, and the strike and signal must come
  // from a live price, not that.
  if (Date.now() - latest.t * 1000 > US_BAR_MAX_AGE_MS) {
    console.warn(`[${stamp()}] ${cfg.usUnderlying} latest 5m bar is stale (${new Date(latest.t * 1000).toISOString()}); US tick skipped`);
    return;
  }

  if (!cfg.usSymbols) await pickUsSymbols(cfg, spyPrice);

  // Seed the underlying history from the last two days of 5-minute closes,
  // then append one new bar per tick.
  const key = `US:${cfg.usUnderlying}`;
  let series = cfg.histories.get(key) ?? [];
  if (series.length === 0) {
    for (const bar of bars.slice(-WARMUP)) series.push(bar.close);
    cfg.histories.set(key, series);
  } else if (latest.t !== (cfg.lastBar.get(key) ?? 0)) {
    series = pushHistory(cfg, key, latest.close);
  }
  cfg.lastBar.set(key, latest.t);
  console.log(`[${stamp()}] ${cfg.usUnderlying} $${spyPrice.toFixed(2)} history=${series.length}/${WARMUP}`);
  const direction = momentumDirection(series);

  const callHeld = held.get(cfg.usSymbols.call) ?? { qty: 0, qtyText: '0' };
  const putHeld = held.get(cfg.usSymbols.put) ?? { qty: 0, qtyText: '0' };

  // Close whatever disagrees with the signal first. Only an accepted order
  // marks the window as US-filled: a refused sell must not suppress the
  // grid-insurance trade below.
  if (direction !== null) {
    if (direction <= 0 && callHeld.qty > 0) {
      const closedCall = await placeOrder(cfg, {
        symbol: cfg.usSymbols.call,
        asset_class: 'option',
        side: 'sell',
        type: 'market',
        qty: callHeld.qtyText,
        time_in_force: 'day',
      });
      if (closedCall) cfg.usFilled = true;
    }
    if (direction >= 0 && putHeld.qty > 0) {
      const closedPut = await placeOrder(cfg, {
        symbol: cfg.usSymbols.put,
        asset_class: 'option',
        side: 'sell',
        type: 'market',
        qty: putHeld.qtyText,
        time_in_force: 'day',
      });
      if (closedPut) cfg.usFilled = true;
    }
  }

  // Open in the signal's direction, sized from a Black-Scholes premium.
  let openSymbol = null;
  let openIsCall = true;
  let frac = cfg.maxPosFrac;
  if (direction === 1 && !(callHeld.qty > 0)) {
    openSymbol = cfg.usSymbols.call;
    openIsCall = true;
  } else if (direction === -1 && !(putHeld.qty > 0)) {
    openSymbol = cfg.usSymbols.put;
    openIsCall = false;
  } else if (!cfg.usFilled && now.getUTCHours() >= US_FORCE_HOUR_UTC) {
    // Grid insurance: no US fill yet this race and the session is more than
    // half over — open a small position so the window is NYSE-signed.
    openSymbol = direction === -1 ? cfg.usSymbols.put : cfg.usSymbols.call;
    openIsCall = openSymbol === cfg.usSymbols.call;
    frac = US_FORCE_FRAC;
    console.log(`[${stamp()}] no US fill yet; forcing a small ${openIsCall ? 'call' : 'put'} open (${(frac * 100).toFixed(0)}% equity)`);
  }
  if (!openSymbol) return;

  const premium = Math.max(bsPremium(spyPrice, cfg.usSymbols.strike, openIsCall, cfg.usExpiry), 0.05);
  const targetNotional = Math.min(equity * frac, equity * 0.2);
  const qty = Math.floor(targetNotional / (premium * 100));
  if (qty < 1) {
    console.log(`[${stamp()}] ${openSymbol} skipped: premium $${premium.toFixed(2)} makes 1 contract exceed the target`);
    return;
  }
  const accepted = await placeOrder(cfg, {
    symbol: openSymbol,
    asset_class: 'option',
    side: 'buy',
    type: 'market',
    qty: String(qty),
    time_in_force: 'day',
  });
  if (accepted) cfg.usFilled = true;
}

async function tick(cfg) {
  // One retry: a transient predicted.gg blip must not lose the whole tick.
  let account;
  let positionsDoc;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      [account, positionsDoc] = await Promise.all([
        predictedJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
        predictedJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
      ]);
      break;
    } catch (err) {
      if (attempt === 0) {
        console.error(`[${stamp()}] account/positions fetch failed, retrying once: ${err.message}`);
        await new Promise((r) => setTimeout(r, 5_000));
      } else {
        throw err;
      }
    }
  }
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity is missing or not positive');
  }
  const held = new Map(
    (positionsDoc.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  for (const symbol of cfg.deribitSymbols) {
    await tradeDeribit(cfg, symbol, equity, held);
  }
  await tradeUs(cfg, equity, held);
  saveState(cfg);
}

async function main() {
  const baseUrl = firstEnv(['PREDICTED_API_URL', 'CT_API_URL']) || 'https://api.predicted.gg';
  const apiKey = mustHaveEnv('CT_API_KEY');
  const commit8 = mustHaveEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const stateFile = process.env.STATE_FILE?.trim() ||
    resolve(homedir(), 'workspace', 'make-fun', 'predicted-options-run', 'state.json');
  const saved = loadState(stateFile);
  const cfg = {
    baseUrl,
    apiKey,
    commit8,
    stateFile,
    deribitSymbols: (process.env.TRADE_SYMBOLS ?? DEFAULT_DERIBIT.join(','))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    usUnderlying: (process.env.US_UNDERLYING ?? US_UNDERLYING_DEFAULT).trim().toUpperCase(),
    usExpiry: (process.env.US_EXPIRY ?? US_EXPIRY_DEFAULT).trim(),
    pollSec: Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 300),
    maxPosFrac: Math.min(0.25, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.15'))),
    dryRun: process.env.DRY_RUN === '1',
    seq: saved.seq,
    histories: new Map(Object.entries(saved.histories)),
    lastBar: new Map(Object.entries(saved.lastBar)),
    usSymbols: saved.usSymbols,
    usFilled: saved.usFilled,
  };
  console.log(
    `Starting Options Momentum (deribit=${cfg.deribitSymbols.join(',')}, us=${cfg.usUnderlying} ${cfg.usExpiry}, commit8=${commit8}, maxPosFrac=${cfg.maxPosFrac}, dryRun=${cfg.dryRun}, resumed seq=${cfg.seq})`,
  );

  while (true) {
    try {
      await tick(cfg);
    } catch (err) {
      console.error(`[${stamp()}] tick error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
