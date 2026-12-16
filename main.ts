// Solana 1H Bars Sprint — entry for the bars-replay/v1 harness.
//
// A multi-book bounce strategy over 1h bars, tuned by iterated local
// search against a fill-model replica of this harness and scored on
// the dev window plus rolling 72-bar cold-start windows (the final
// phase's shape). The books, in the order they are evaluated:
//
//   * Core washout book. Sharp 24h/12h/6h drops with RSI under 40 are
//     bought deepest-first, up to 3 positions. Clip size grows with
//     washout depth past the trigger (up to ~1.6x) because the deepest
//     washouts bounced hardest at every horizon in the dev data, and
//     every clip is volatility-scaled by inverse ATR% so thin names
//     trade smaller and the book survives doubled fees. A scale-in
//     adds a second tranche when a held washout deepens ~2.6% below
//     blended cost. The core stop is wide (~4.4%) with a tight
//     trailing exit once a bounce is underway; harvest/resize cycling
//     (bank ~80% near +1.5%, re-add on a ~0.5% pullback) is present in
//     the code but switched off in the tuned parameter set.
//   * Dip book. Shallower 6h/12h dips at ~7% clips with a dip-scaled
//     take-profit, plus a cold-open trigger for symbols already down
//     hard in the first 12 bars of a window. Paused entirely while
//     the crash guard is active.
//   * Churn, range, momentum and trend books. Present for parity with
//     the research book; the tuned set keeps them off. The trend
//     rider is forward-window insurance for a confirmed-uptrend
//     regime the dev window never shows — it costs nothing on dev.
//
// Every book exits on its own take-profit, ATR-scaled trailing stop,
// hard stop, RSI blow-off and time stop. A market-wide crash guard
// (median 24-bar return under ~-9%, or 6+ symbols down 6%+) shrinks
// core clips to a quarter and pauses the dip book; entries stop
// entirely below a -8.3% median. No new entries open in the last 16
// bars of a 72-bar cycle, profitable positions are banked in the
// final 2 bars instead of riding the end-of-window flatten, and a
// pacing rule keeps projected fills above the harness minimum.
//
// Sizing is exact integer quote units at the wire: float dollar clips
// are floored to micro-USDC and capped by the harness weight room and
// by decision-time cash, so sell proceeds never fund same-reply buys.
// Orders allow 274 bps of slippage so volatile opens still fill while
// a genuine liquidity gap is refused and retried next bar. Only
// float64 + - * / and Math.sqrt are used; nothing reads the clock,
// the environment or a random source, so the two harness executions
// produce byte-identical action logs.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- tuned parameters -------------------------------------------------------
const P = {
  slipCapBps: 274,
  minClip: 50_000_000n,
  // core (washout)
  cR24: 0.042700420771722286, cR12: 0.031295835912836224, cR6: 0.020545894408111536,
  cRsiMax: 40, cSize: 0.25, cMaxPos: 3, cPerBar: 2,
  cTp: 0.03478136623759931, cDipTpK: 0.0018975640318351292,
  cTrailAct: 0.01475532288602972, cTrailAtr: 0.093463226067418,
  cStop: 0.04393834624028868, cStopAtr: 0.0995320310895519,
  cTime: 43, cTimeRet: 0.002, cRsiExit: 79.1073992140314,
  cResize: 0, cHarvest: 0.015237096143577097, cHarvestFrac: 0.8095168235017212,
  cResizeDd: 0.004941298855397836, cResizeMax: 4,
  cSi: 1, cSiDd: 0.02634600091139921, cSiSize: 0.25,
  cSi2: 0, cSi2Dd: 0.055866126977299944, cSi2Size: 0.25,
  cDmultK: 0.5641508721705977, cDmultMax: 1.6256445658757535,
  // dip tier
  dOn: 1, dR6: 0.02018239693901829, dR12: 0.025753936737857915, dRsiMax: 44.27292529196324,
  dSize: 0.07011210671194633, dMaxPos: 2, dTp: 0.01672040226075554, dDipTpK: 0.11471732464428158,
  dTrailAct: 0.00945313127843353, dTrailAtr: 0.09891457771220014,
  dStop: 0.014780016114900986, dStopAtr: 0.1, dTime: 20, dTimeRet: 0.002,
  dRsiExit: 69.750025232172, dMktMin: -0.0672131757174845,
  // churn sleeve
  hOn: 0, hR6: 0.016191345975111533, hR3: 0.002, hRsiMax: 43.59901197027912,
  hBounce: -0.006317964345277199, hSize: 0.07754325237292921, hMaxPos: 3, hPerBar: 2,
  hTp: 0.01812894883610045, hDipTpK: 0.16188050721033845,
  hTrailAct: 0.0029380650660936875, hTrailAtr: 0.09538813557787215,
  hStop: 0.0066320772537122544, hStopAtr: 0.1, hTime: 8, hRsiExit: 66.13080950693835,
  hMktMin: -0.06517378384082305, hCool: 1,
  // range sleeve (off in the tuned book; kept for parity with research)
  gOn: 0, gSize: 0.07567518060536241, gMaxPos: 2, gPosMax: 0.1829876052236748,
  gZMax: -1.3, gRsiMax: 42.299429636885826, gTpFrac: 0.5252196989397657,
  gTpMin: 0.015142562195228068, gTpMax: 0.026661480082107104,
  gStop: 0.014, gStopAtr: 0.1, gTrailAct: 0.002, gTrailAtr: 0.0942445671440692,
  gTime: 19, gTimeRet: 0.006373794013165089, gRsiExit: 59.825087023121704,
  gMktAbs: 0.05742785522877549, gWidthMin: 0.024431060451092283,
  gMktMin: -0.03726417292180114, gBounce: 0,
  // momentum rider
  mOn: 0, mR24: 0.031832972378992325, mR6Lo: -0.005458289644773279, mR6Hi: 0.023455455605750592,
  mRsiMax: 72.40498508632827, mMktMin: -0.012270545197713579,
  mSize: 0.12068124457321219, mMaxPos: 2, mTp: 0.06334520840654484,
  mTrailAct: 0.014771520319748108, mTrailAtr: 0.09676607930318824,
  mStop: 0.02645873447563942, mStopAtr: 0.1, mTime: 39,
  // trend rider (earlier-armed)
  tOn: 0, tMktMin: 0.02712928519077991, tSize: 0.09647827651621159, tMaxPos: 2,
  tPbLo: -0.01390108307839178, tPbHi: 0.001100532092624625, tRsiMax: 71.6368460519512,
  tTp: 0.049079453582330616, tTrailAct: 0.017526198463979414, tTrailAtr: 0.09002881769964521,
  tStop: 0.02306635234568864, tStopAtr: 0.1, tTime: 34,
  // cold-open dip trigger
  oOn: 1, oBars: 12, oR: 0.021618847336708418,
  // market / vol gates
  crashMed: -0.09007887194780859, crashBreadth: 6, crashSize: 0.25,
  atrMax: 0.028173440475515364, vrMax: 3.5,
  volLo: 0.8652643009667079, volHi: 1.3060084944095842, volRef: 0.003732448290624128,
  cooldown: 6, coolWin: 5, coolLoss: 5, minHist: 8,
  endgame: 16, endgameBank: 2, bankRet: 0.011219058838542666,
  maxGross: 0.8740871798501371, bounceMin: -0.01056533034453384,
  mktMin: -0.08253661005295908,
  rotOn: 0, rotDepth: -1.7654387851306084, rotR: -0.011797819362533673, rotAge: 5,
  paceQuality: 0, paceR24: -0.015001503449447664, paceRsi: 31.73212405769308,
  paceForceRel: 49, micro: 0.02,
  lateBars: 22, lateDepth: 1.0719132793473005, trailFloor: 0.0018487890451899947,
};

type Book = 'core' | 'dip' | 'churn' | 'range' | 'mom' | 'trend';

interface Series { close: number[]; high: number[]; low: number[] }
interface Features {
  px: number; ret1: number; ret3: number; ret6: number; ret12: number; ret24: number;
  retOpen: number; atrPct: number; rsi: number; zScore: number; uptrend: boolean;
  volRatio: number; rangeWidth: number; rangePos: number;
}

// ---- strategy state ---------------------------------------------------------
const barsBySym = new Map<string, Series>();
const peakPx = new Map<string, number>();
const lastExitRel = new Map<string, number>();
const coolNeed = new Map<string, number>();
const openedRel = new Map<string, number>();
const bookOf = new Map<string, Book>();
const scaleStage = new Map<string, number>();
const entryDip = new Map<string, number>();
const harvested = new Map<string, number>();
const harvestPx = new Map<string, number>();
const resizeCount = new Map<string, number>();
const lastHarvestRel = new Map<string, number>();
const rangeTp = new Map<string, number>();
let ordersIssued = 0;
let lastOrderRel = -99;

// ---- indicator helpers ------------------------------------------------------
function ingest(bar: Bar): void {
  let s = barsBySym.get(bar.symbol);
  if (s === undefined) {
    s = { close: [], high: [], low: [] };
    barsBySym.set(bar.symbol, s);
  }
  s.close.push(Number(bar.c));
  s.high.push(Number(bar.h));
  s.low.push(Number(bar.l));
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function ema(closes: number[], span: number): number | null {
  if (closes.length < span) return null;
  let acc = 0;
  for (let i = 0; i < span; i++) acc += closes[i];
  let value = acc / span;
  const weight = 2 / (span + 1);
  for (let i = span; i < closes.length; i++) value += weight * (closes[i] - value);
  return value;
}

function retStdev(segment: number[]): number {
  if (segment.length < 3) return 0;
  const rets: number[] = [];
  for (let i = 1; i < segment.length; i++) rets.push(segment[i] / segment[i - 1] - 1);
  let total = 0;
  for (const r of rets) total += r;
  const mean = total / rets.length;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / rets.length);
}

function featuresOf(s: Series): Features {
  const c = s.close;
  const n = c.length;
  const last = c[n - 1];
  const ret = (k: number): number => (n > 1 ? last / c[n - 1 - Math.min(k, n - 1)] - 1 : 0);
  const e8 = ema(c, 8);
  const e24 = ema(c, 24);
  const uptrend = e8 !== null && e24 !== null && e8 > e24 && last > e24;
  let trTotal = 0;
  let trCount = 0;
  for (let i = Math.max(1, n - 14); i < n; i++) {
    trTotal += Math.max(s.high[i] - s.low[i], Math.abs(s.high[i] - c[i - 1]), Math.abs(s.low[i] - c[i - 1]));
    trCount++;
  }
  const atrPct = trCount > 0 ? trTotal / trCount / last : 0.01;
  let gains = 0;
  let losses = 0;
  const moves = Math.min(14, n - 1);
  for (let i = n - moves; i < n; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = losses > 0 ? 100 - 100 / (1 + gains / losses) : gains > 0 ? 100 : 50;
  const w = Math.min(20, n);
  const seg = c.slice(n - w);
  let mean = 0;
  for (const x of seg) mean += x;
  mean /= w;
  let variance = 0;
  for (const x of seg) variance += (x - mean) * (x - mean);
  variance /= w;
  const sd = Math.sqrt(variance) || last * 0.01;
  const zScore = (last - mean) / sd;
  let volRatio = 1;
  if (n >= 8) {
    const recent = retStdev(c.slice(n - Math.min(7, n)));
    const longer = retStdev(c.slice(n - Math.min(25, n)));
    volRatio = longer > 0 ? recent / longer : 1;
  }
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = Math.max(0, n - 36); i < n; i++) {
    if (s.high[i] > hi) hi = s.high[i];
    if (s.low[i] < lo) lo = s.low[i];
  }
  const rangeWidth = last !== 0 ? (hi - lo) / last : 0;
  const rangePos = hi > lo ? (last - lo) / (hi - lo) : 0.5;
  return {
    px: last, ret1: ret(1), ret3: ret(3), ret6: ret(6), ret12: ret(12), ret24: ret(24),
    retOpen: last / c[0] - 1, atrPct, rsi, zScore, uptrend, volRatio, rangeWidth, rangePos,
  };
}

// ---- main loop --------------------------------------------------------------
await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) ingest(bar);
    const rel = state.seq - state.warmupBars;
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const n = barsBySym.get(symbols[0])?.close.length ?? 0;
    if (n < 3) return [];
    const equityUsd = Number(state.equity) / 1e6;
    const orderCap = state.hello.caps.max_orders_per_bar;
    const orders: (SellInput | BuyInput)[] = [];
    const sold = new Set<string>();
    let cashLeft = state.cash;
    const boughtBy = new Map<string, bigint>();

    const feats = new Map<string, Features>();
    for (const sym of symbols) feats.set(sym, featuresOf(barsBySym.get(sym)!));
    const med24 = median(symbols.map((s) => feats.get(s)!.ret24));
    const breadth = symbols.filter((s) => feats.get(s)!.ret24 < -0.06).length;
    const crash = med24 < P.crashMed || breadth >= P.crashBreadth;

    const heldQty = (sym: string): bigint => state.positions.get(sym)?.qty ?? 0n;
    const heldValue = (sym: string): bigint => state.value(sym, heldQty(sym));
    const posRet = (sym: string): number => {
      const held = state.positions.get(sym)!;
      return Number(state.value(sym, held.qty)) / Number(held.cost) - 1;
    };
    const isHeld = (sym: string): boolean => heldQty(sym) > 0n && !sold.has(sym);
    const heldNow = (): string[] => symbols.filter(isHeld);
    const curValUsd = (): number => heldNow().reduce((a, s) => a + Number(heldValue(s)) / 1e6, 0);
    const trailDist = (kAtr: number, f: Features): number => Math.max(kAtr * f.atrPct, P.trailFloor);
    const volScale = (sym: string): number =>
      Math.min(P.volHi, Math.max(P.volLo, P.volRef / Math.max(feats.get(sym)!.atrPct, 0.002)));
    const volOk = (sym: string): boolean => {
      const f = feats.get(sym)!;
      return f.atrPct <= P.atrMax && f.volRatio <= P.vrMax;
    };
    const coolOk = (sym: string, book?: Book): boolean => {
      let need = coolNeed.get(sym) ?? P.cooldown;
      if (book === 'churn') need = Math.min(need, P.hCool);
      return rel - (lastExitRel.get(sym) ?? -99) >= need;
    };

    const buy = (sym: string, amtUsd: number, book: Book, dip = 0, gtp = 0): boolean => {
      let amount = BigInt(Math.floor(amtUsd * 1e6));
      const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS
        - heldValue(sym) - (boughtBy.get(sym) ?? 0n);
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < P.minClip) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: P.slipCapBps });
      cashLeft -= amount;
      boughtBy.set(sym, (boughtBy.get(sym) ?? 0n) + amount);
      if (heldQty(sym) === 0n) {
        openedRel.set(sym, rel);
        scaleStage.set(sym, 0);
        entryDip.set(sym, dip);
        harvested.set(sym, 0);
        resizeCount.set(sym, 0);
        lastHarvestRel.set(sym, -99);
        rangeTp.set(sym, gtp);
      }
      bookOf.set(sym, book);
      peakPx.set(sym, Math.max(peakPx.get(sym) ?? feats.get(sym)!.px, feats.get(sym)!.px));
      ordersIssued++;
      lastOrderRel = rel;
      return true;
    };

    const sell = (sym: string): void => {
      const qty = heldQty(sym);
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: P.slipCapBps });
      sold.add(sym);
      lastExitRel.set(sym, rel);
      coolNeed.set(sym, posRet(sym) > 0 ? P.coolWin : P.coolLoss);
      peakPx.delete(sym); bookOf.delete(sym); openedRel.delete(sym); entryDip.delete(sym);
      harvested.delete(sym); harvestPx.delete(sym); resizeCount.delete(sym); scaleStage.delete(sym);
      lastHarvestRel.delete(sym); rangeTp.delete(sym);
      ordersIssued++;
      lastOrderRel = rel;
    };

    const sellFrac = (sym: string, frac: number): void => {
      const qty = heldQty(sym);
      if (qty <= 0n) return;
      const part = (qty * BigInt(Math.round(frac * 1000))) / 1000n;
      if (part <= 0n) return;
      orders.push({ side: 'sell', symbol: sym, qty: part, max_slippage_bps: P.slipCapBps });
      ordersIssued++;
      lastOrderRel = rel;
    };

    const rem = 72 - (rel % 72);
    const endgame = rem <= P.endgame;

    // ---- exits, evaluated per book ----
    for (const sym of symbols) {
      if (heldQty(sym) <= 0n) continue;
      const f = feats.get(sym)!;
      const r = posRet(sym);
      const pk = Math.max(peakPx.get(sym) ?? f.px, f.px);
      peakPx.set(sym, pk);
      const ddFromPeak = f.px / pk - 1;
      const age = rel - (openedRel.get(sym) ?? rel);
      const book = bookOf.get(sym) ?? 'core';
      const dip = entryDip.get(sym) ?? 0;
      let exit = false;
      if (book === 'core') {
        const tp = P.cTp + P.cDipTpK * dip;
        if (r < -Math.max(P.cStop, P.cStopAtr * f.atrPct)) exit = true;
        if (r >= tp) exit = true;
        if (!exit && P.cResize === 1 && (harvested.get(sym) ?? 0) === 0
          && r >= P.cHarvest + 0.3 * dip && rel - (lastHarvestRel.get(sym) ?? -99) >= 3) {
          sellFrac(sym, P.cHarvestFrac);
          harvested.set(sym, 1);
          harvestPx.set(sym, f.px);
          lastHarvestRel.set(sym, rel);
        }
        if (r > P.cTrailAct && ddFromPeak < -trailDist(P.cTrailAtr, f)) exit = true;
        if (f.rsi >= P.cRsiExit && r > 0.006) exit = true;
        if (age >= P.cTime && r < P.cTimeRet) exit = true;
      } else if (book === 'dip') {
        const tp = P.dTp + P.dDipTpK * dip;
        if (r < -Math.max(P.dStop, P.dStopAtr * f.atrPct)) exit = true;
        if (r >= tp) exit = true;
        if (r > P.dTrailAct && ddFromPeak < -trailDist(P.dTrailAtr, f)) exit = true;
        if (f.rsi >= P.dRsiExit && r > 0.004) exit = true;
        if (age >= P.dTime && r < P.dTimeRet) exit = true;
      } else if (book === 'churn') {
        const tp = P.hTp + P.hDipTpK * dip;
        if (r < -Math.max(P.hStop, P.hStopAtr * f.atrPct)) exit = true;
        if (r >= tp) exit = true;
        if (r > P.hTrailAct && ddFromPeak < -trailDist(P.hTrailAtr, f)) exit = true;
        if (f.rsi >= P.hRsiExit && r > 0.002) exit = true;
        if (age >= P.hTime && r < 0.001) exit = true;
      } else if (book === 'range') {
        const tp = rangeTp.get(sym) ?? P.gTpMin;
        if (r < -Math.max(P.gStop, P.gStopAtr * f.atrPct)) exit = true;
        if (r >= tp) exit = true;
        if (r > P.gTrailAct && ddFromPeak < -trailDist(P.gTrailAtr, f)) exit = true;
        if (f.rsi >= P.gRsiExit && r > 0.002) exit = true;
        if (age >= P.gTime && r < P.gTimeRet) exit = true;
      } else if (book === 'mom') {
        if (r < -Math.max(P.mStop, P.mStopAtr * f.atrPct)) exit = true;
        if (r >= P.mTp) exit = true;
        if (r > P.mTrailAct && ddFromPeak < -trailDist(P.mTrailAtr, f)) exit = true;
        if (!f.uptrend && f.ret6 < 0 && r < 0.004) exit = true;
        if (age >= P.mTime && r < 0.004) exit = true;
      } else {
        if (r < -Math.max(P.tStop, P.tStopAtr * f.atrPct)) exit = true;
        if (r >= P.tTp) exit = true;
        if (r > P.tTrailAct && ddFromPeak < -trailDist(P.tTrailAtr, f)) exit = true;
        if (!f.uptrend && f.ret6 < 0 && r < 0.004) exit = true;
        if (age >= P.tTime && r < 0.004) exit = true;
      }
      if (rem <= P.endgameBank && r > P.bankRet) exit = true;
      if (exit) sell(sym);
    }

    if (n < P.minHist) return orders.slice(0, orderCap);
    const grossCap = P.maxGross * equityUsd;

    // ---- resize re-adds: buy back the harvested fraction on a pullback ----
    if (P.cResize === 1 && !endgame) {
      for (const sym of heldNow()) {
        if (bookOf.get(sym) !== 'core') continue;
        if ((harvested.get(sym) ?? 0) !== 1) continue;
        if ((resizeCount.get(sym) ?? 0) >= P.cResizeMax) continue;
        if (rel - (lastHarvestRel.get(sym) ?? -99) < 3) continue;
        const f = feats.get(sym)!;
        if (f.px < (harvestPx.get(sym) ?? f.px) * (1 - P.cResizeDd) && posRet(sym) > 0.002) {
          if (buy(sym, P.cSize * P.cHarvestFrac * equityUsd * volScale(sym), 'core')) {
            resizeCount.set(sym, (resizeCount.get(sym) ?? 0) + 1);
            harvested.set(sym, 0);
            lastHarvestRel.set(sym, rel);
            peakPx.set(sym, f.px);
          }
        }
      }
    }

    // ---- scale-ins on deepening core washouts ----
    if (P.cSi === 1 && !endgame) {
      for (const sym of heldNow()) {
        if (bookOf.get(sym) !== 'core') continue;
        const stage = scaleStage.get(sym) ?? 0;
        const f = feats.get(sym)!;
        const r = posRet(sym);
        if (stage === 0 && r < -P.cSiDd && (f.ret24 < -P.cR24 || f.ret12 < -P.cR12)) {
          if (buy(sym, P.cSize * P.cSiSize * equityUsd, 'core')) scaleStage.set(sym, 1);
        } else if (P.cSi2 === 1 && stage === 1 && r < -P.cSi2Dd && f.ret24 < -P.cR24) {
          if (buy(sym, P.cSize * P.cSi2Size * equityUsd, 'core')) scaleStage.set(sym, 2);
        }
      }
    }

    // ---- rotation (off in the tuned book) ----
    if (P.rotOn === 1 && !endgame && med24 > P.mktMin) {
      const coreHeld = heldNow().filter((s) => bookOf.get(s) === 'core');
      if (coreHeld.length >= P.cMaxPos) {
        let bestDepth: number | null = null;
        for (const sym of symbols) {
          if (isHeld(sym)) continue;
          if (!coolOk(sym)) continue;
          const f = feats.get(sym)!;
          if ((f.ret24 < -P.cR24 || f.ret12 < -P.cR12 || f.ret6 < -P.cR6)
            && f.rsi < P.cRsiMax && f.ret1 > P.bounceMin && volOk(sym)) {
            const depth = Math.min(f.ret24 / P.cR24, f.ret12 / P.cR12, f.ret6 / P.cR6);
            if (bestDepth === null || depth < bestDepth) bestDepth = depth;
          }
        }
        if (bestDepth !== null && bestDepth < P.rotDepth) {
          const weakest = coreHeld.reduce((a, b) => (posRet(a) < posRet(b) ? a : b));
          if (posRet(weakest) < P.rotR && rel - (openedRel.get(weakest) ?? rel) >= P.rotAge) sell(weakest);
        }
      }
    }

    // ---- core washout entries, deepest first ----
    if (!endgame && med24 > P.mktMin && curValUsd() < grossCap) {
      const coreHeld = heldNow().filter((s) => bookOf.get(s) === 'core');
      if (coreHeld.length < P.cMaxPos) {
        const late = rem <= P.lateBars;
        const cands: { depth: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym)) return;
          if (!coolOk(sym)) return;
          const f = feats.get(sym)!;
          const core = f.ret24 < -P.cR24 || f.ret12 < -P.cR12 || f.ret6 < -P.cR6;
          if (core && f.rsi < P.cRsiMax && f.ret1 > P.bounceMin && volOk(sym)) {
            const depth = Math.min(f.ret24 / P.cR24, f.ret12 / P.cR12);
            if (late && depth > -P.lateDepth) return;
            cands.push({ depth, idx, sym });
          }
        });
        cands.sort((a, b) => a.depth - b.depth || a.idx - b.idx);
        for (const { sym } of cands.slice(0, P.cPerBar)) {
          const dip = Math.min(0.09, -feats.get(sym)!.ret24);
          const dmult = Math.min(P.cDmultMax, Math.max(1.0, 1 + P.cDmultK * Math.max(0, dip - P.cR24)));
          const mult = crash ? P.crashSize : 1.0;
          buy(sym, P.cSize * equityUsd * volScale(sym) * dmult * mult, 'core', dip);
        }
      }
    }

    // ---- dip-tier entries ----
    if (P.dOn === 1 && !endgame && !crash && med24 > Math.max(P.mktMin, P.dMktMin) && curValUsd() < grossCap) {
      const dipHeld = heldNow().filter((s) => bookOf.get(s) === 'dip');
      if (dipHeld.length < P.dMaxPos && heldNow().length < P.cMaxPos + P.dMaxPos + P.hMaxPos) {
        const cands: { depth: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym)) return;
          if (!coolOk(sym)) return;
          const f = feats.get(sym)!;
          const dipTrig = f.ret6 < -P.dR6 || f.ret12 < -P.dR12;
          const cold = P.oOn === 1 && rel < P.oBars && f.retOpen < -P.oR && f.ret3 < -0.012;
          if ((dipTrig || cold) && f.rsi < P.dRsiMax && f.ret1 > P.bounceMin && volOk(sym)) {
            cands.push({ depth: Math.min(f.ret6 / P.dR6, f.ret12 / P.dR12), idx, sym });
          }
        });
        cands.sort((a, b) => a.depth - b.depth || a.idx - b.idx);
        for (const { sym } of cands.slice(0, 1)) {
          buy(sym, P.dSize * equityUsd * volScale(sym), 'dip', Math.min(0.06, -feats.get(sym)!.ret6));
        }
      }
    }

    // ---- churn book: fast shallow-dip flips ----
    if (P.hOn === 1 && !endgame && med24 > P.hMktMin && curValUsd() < grossCap) {
      const churnHeld = heldNow().filter((s) => bookOf.get(s) === 'churn');
      if (churnHeld.length < P.hMaxPos) {
        const cands: { depth: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym)) return;
          if (!coolOk(sym, 'churn')) return;
          const f = feats.get(sym)!;
          const trig = f.ret6 < -P.hR6 || f.ret3 < -P.hR3;
          if (trig && f.rsi < P.hRsiMax && f.ret1 > P.hBounce && volOk(sym)) {
            cands.push({ depth: Math.min(f.ret6 / P.hR6, f.ret3 / P.hR3), idx, sym });
          }
        });
        cands.sort((a, b) => a.depth - b.depth || a.idx - b.idx);
        for (const { sym } of cands.slice(0, P.hPerBar)) {
          buy(sym, P.hSize * equityUsd * volScale(sym), 'churn', Math.min(0.05, -feats.get(sym)!.ret6));
        }
      }
    }

    // ---- range book (off) ----
    if (P.gOn === 1 && !endgame && !crash && Math.abs(med24) < P.gMktAbs && med24 > P.gMktMin && curValUsd() < grossCap) {
      const rangeHeld = heldNow().filter((s) => bookOf.get(s) === 'range');
      if (rangeHeld.length < P.gMaxPos && heldNow().length < P.cMaxPos + P.dMaxPos + P.gMaxPos + P.hMaxPos) {
        const cands: { rangePos: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym)) return;
          if (!coolOk(sym)) return;
          const f = feats.get(sym)!;
          const bounceOk = P.gBounce === 1 ? f.ret1 > 0 : f.ret1 > P.bounceMin;
          if (f.rangePos < P.gPosMax && f.zScore < P.gZMax && f.rsi < P.gRsiMax
            && f.rangeWidth > P.gWidthMin && bounceOk && volOk(sym)) {
            cands.push({ rangePos: f.rangePos, idx, sym });
          }
        });
        cands.sort((a, b) => a.rangePos - b.rangePos || a.idx - b.idx);
        for (const { sym } of cands.slice(0, 1)) {
          const f = feats.get(sym)!;
          const gtp = Math.min(P.gTpMax, Math.max(P.gTpMin, P.gTpFrac * f.rangeWidth * (1 - f.rangePos)));
          buy(sym, P.gSize * equityUsd * volScale(sym), 'range', 0, gtp);
        }
      }
    }

    // ---- momentum rider ----
    if (P.mOn === 1 && !endgame && med24 > P.mMktMin && curValUsd() < grossCap) {
      const momHeld = heldNow().filter((s) => bookOf.get(s) === 'mom');
      if (momHeld.length < P.mMaxPos) {
        const cands: { score: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym)) return;
          if (!coolOk(sym)) return;
          const f = feats.get(sym)!;
          if (f.uptrend && f.ret24 > P.mR24 && f.ret6 >= P.mR6Lo && f.ret6 <= P.mR6Hi
            && f.rsi < P.mRsiMax && volOk(sym)) {
            cands.push({ score: -f.ret24, idx, sym });
          }
        });
        cands.sort((a, b) => a.score - b.score || a.idx - b.idx);
        for (const { sym } of cands.slice(0, 1)) buy(sym, P.mSize * equityUsd * volScale(sym), 'mom');
      }
    }

    // ---- trend rider: pullbacks inside a confirmed uptrend ----
    if (P.tOn === 1 && !endgame && med24 > P.tMktMin && curValUsd() < grossCap) {
      const trendHeld = heldNow().filter((s) => bookOf.get(s) === 'trend');
      if (trendHeld.length < P.tMaxPos) {
        const cands: { score: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym)) return;
          if (!coolOk(sym)) return;
          const f = feats.get(sym)!;
          if (f.uptrend && f.ret24 > 0 && f.ret6 >= P.tPbLo && f.ret6 <= P.tPbHi && f.rsi < P.tRsiMax) {
            cands.push({ score: -f.ret24, idx, sym });
          }
        });
        cands.sort((a, b) => a.score - b.score || a.idx - b.idx);
        for (const { sym } of cands.slice(0, 1)) buy(sym, P.tSize * equityUsd * volScale(sym), 'trend');
      }
    }

    // ---- guardrail pacing ----
    const totalEst = ordersIssued + heldNow().length;
    const paceDue = (rel >= 24 && totalEst < 4) || (rel >= 36 && totalEst < 7) || (rel >= 48 && totalEst < 10);
    if (paceDue && rel - lastOrderRel >= 5 && !endgame) {
      const held = heldNow();
      const cands = symbols
        .map((sym, idx) => ({ sym, idx }))
        .filter(({ sym }) => !held.includes(sym))
        .sort((a, b) => feats.get(a.sym)!.ret24 - feats.get(b.sym)!.ret24 || a.idx - b.idx);
      let quality = true;
      if (P.paceQuality === 1 && cands.length > 0 && rel < P.paceForceRel) {
        quality = cands.some(({ sym }) => feats.get(sym)!.ret24 < P.paceR24 || feats.get(sym)!.rsi < P.paceRsi);
      }
      let acted = false;
      if (cands.length > 0 && quality && (held.length === 0 || totalEst < 6)) {
        acted = buy(cands[0].sym, P.micro * equityUsd, 'dip');
      }
      if (!acted && held.length > 0) {
        const best = held.reduce((a, b) => (posRet(a) > posRet(b) ? a : b));
        sell(best);
      }
    }

    return orders.slice(0, orderCap);
  },
});
