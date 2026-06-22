// Движок Pump/Dump радара — фаза 1 (только BingX, минутный таймфрейм).
// Идея: раз в минуту берём ОДИН общий снимок рынка (ticker по всем парам),
// сами накапливаем по каждой монете минутный ряд (изменение цены + прирост объёма),
// и считаем аномалию относительно СОБСТВЕННОЙ нормы монеты (× и σ).
// По топ-монетам норму быстро прогреваем через klines, чтобы не ждать накопления.

const HOST = "https://open-api.bingx.com";

const SCAN_MS = 60000;     // шаг скана = 1 минута
const WINDOW = 120;        // храним до 120 минутных точек на монету
const MIN_SAMPLES = 15;    // столько точек нужно, чтобы норма стала осмысленной
const SEED_TOP = 60;       // прогреваем klines топ-N по объёму
const SEED_CONC = 4;       // параллельных запросов при прогреве
const SENS = { low: 5, mid: 3, high: 2 }; // порог × к собственной норме

const series = new Map();  // symbol -> { p, qv, ts, ret:[], vol:[], seeded }
const latest = new Map();  // symbol -> рассчитанный объект аномалии
let meta = { lastScan: 0, tracked: 0, ready: 0, sampleTarget: MIN_SAMPLES, seeding: false, started: Date.now() };
let timer = null;

const num = (v) => { const x = parseFloat(v); return isNaN(x) ? 0 : x; };
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const stdev = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) * (x - m)))); };

async function fetchJSON(url) { const r = await fetch(url); return r.json(); }

async function fetchTickers() {
  const j = await fetchJSON(`${HOST}/openApi/swap/v2/quote/ticker`);
  const arr = Array.isArray(j && j.data) ? j.data : [];
  return arr.map((d) => ({
    symbol: d.symbol,
    price: num(d.lastPrice),
    chg24: num(d.priceChangePercent),
    vol24: num(d.quoteVolume),
    high: num(d.highPrice),
    low: num(d.lowPrice),
  })).filter((d) => typeof d.symbol === "string" && d.symbol.endsWith("-USDT") && d.price > 0);
}

function pushSample(s, ret, vol) {
  s.ret.push(ret); s.vol.push(vol);
  if (s.ret.length > WINDOW) s.ret.shift();
  if (s.vol.length > WINDOW) s.vol.shift();
}

function computeOne(t, s) {
  const samples = s.ret.length;
  const ready = samples >= MIN_SAMPLES;
  const sigma = stdev(s.ret);
  const typAbs = mean(s.ret.map(Math.abs));
  const avgVol = mean(s.vol);
  const curRet = s.ret.length ? s.ret[s.ret.length - 1] : 0;
  const curVol = s.vol.length ? s.vol[s.vol.length - 1] : 0;
  const moveX = typAbs > 0 ? Math.abs(curRet) / typAbs : 0;
  const moveSigma = sigma > 0 ? Math.abs(curRet) / sigma : 0;
  const volX = avgVol > 0 ? curVol / avgVol : 0;
  const anomalyX = Math.max(moveX, volX);
  const score = Math.round(100 * (0.6 * Math.min(1, moveX / 8) + 0.4 * Math.min(1, volX / 8)));
  let kind = curRet >= 0 ? "pump" : "dump";
  if (Math.abs(curRet * 100) < 0.15 && volX >= 3) kind = "vol";
  return {
    symbol: t.symbol, price: t.price, chg24: t.chg24, vol24: t.vol24,
    ret1m: +(curRet * 100).toFixed(3),
    moveX: +moveX.toFixed(2), moveSigma: +moveSigma.toFixed(2), volX: +volX.toFixed(2),
    anomalyX: +anomalyX.toFixed(2), score, kind, samples, ready,
  };
}

async function scanTick() {
  let tickers;
  try { tickers = await fetchTickers(); } catch (e) { return; }
  const now = Date.now();
  for (const t of tickers) {
    let s = series.get(t.symbol);
    if (!s) { series.set(t.symbol, { p: t.price, qv: t.vol24, ts: now, ret: [], vol: [], seeded: false }); continue; }
    const ret = s.p > 0 ? (t.price / s.p - 1) : 0;
    const vol1m = Math.max(0, t.vol24 - s.qv); // прирост объёма за минуту (приближённо, из 24ч-объёма)
    pushSample(s, ret, vol1m);
    s.p = t.price; s.qv = t.vol24; s.ts = now;
    latest.set(t.symbol, computeOne(t, s));
  }
  let ready = 0; latest.forEach((v) => { if (v.ready) ready++; });
  meta.lastScan = now; meta.tracked = series.size; meta.ready = ready;
}

async function seedFromKlines(symbol) {
  try {
    const j = await fetchJSON(`${HOST}/openApi/swap/v2/quote/klines?symbol=${symbol}&interval=1m&limit=${WINDOW}`);
    const arr = Array.isArray(j && j.data) ? j.data : [];
    const c = arr.map((k) => ({ close: num(k.close != null ? k.close : k[4]), vol: num(k.volume != null ? k.volume : k[5]) })).filter((x) => x.close > 0);
    if (c.length < 5) return;
    const ret = [], vol = [];
    for (let i = 1; i < c.length; i++) {
      ret.push(c[i - 1].close > 0 ? (c[i].close / c[i - 1].close - 1) : 0);
      vol.push(c[i].vol * c[i].close); // приводим к ~USDT, чтобы биться с живым приростом quoteVolume
    }
    const s = series.get(symbol) || { p: 0, qv: 0, ts: Date.now(), ret: [], vol: [], seeded: false };
    s.ret = ret.slice(-WINDOW); s.vol = vol.slice(-WINDOW); s.seeded = true;
    if (!s.p) s.p = c[c.length - 1].close;
    series.set(symbol, s);
  } catch (e) { /* пропускаем монету при ошибке */ }
}

async function seedTopByVolume() {
  meta.seeding = true;
  try {
    const tickers = await fetchTickers();
    const now = Date.now();
    tickers.forEach((t) => { if (!series.has(t.symbol)) series.set(t.symbol, { p: t.price, qv: t.vol24, ts: now, ret: [], vol: [], seeded: false }); });
    const top = tickers.sort((a, b) => b.vol24 - a.vol24).slice(0, SEED_TOP).map((t) => t.symbol);
    let i = 0;
    const worker = async () => { while (i < top.length) { const sym = top[i++]; await seedFromKlines(sym); await new Promise((r) => setTimeout(r, 200)); } };
    await Promise.all(Array.from({ length: SEED_CONC }, worker));
  } catch (e) { /* прогрев не критичен — норма доберётся живым поллингом */ }
  meta.seeding = false;
}

async function start() {
  if (timer) return;
  await seedTopByVolume();
  timer = setInterval(scanTick, SCAN_MS);
}

function getRadar(opts) {
  opts = opts || {};
  const sens = opts.sens || "mid";
  const minVol = Number(opts.minVol || 0);
  const type = opts.type || "all";
  const limit = Math.min(100, Number(opts.limit || 50));
  const thr = SENS[sens] != null ? SENS[sens] : SENS.mid;
  let rows = [...latest.values()].filter((v) => v.ready && v.vol24 >= minVol && v.anomalyX >= thr);
  if (type === "pump") rows = rows.filter((v) => v.kind === "pump" || (v.kind === "vol" && v.ret1m >= 0));
  else if (type === "dump") rows = rows.filter((v) => v.kind === "dump" || (v.kind === "vol" && v.ret1m < 0));
  rows.sort((a, b) => b.score - a.score);
  rows = rows.slice(0, limit);
  return {
    status: "ok",
    warmingUp: meta.ready < 5,
    meta: { warmingUp: meta.ready < 5, tracked: meta.tracked, ready: meta.ready, sampleTarget: MIN_SAMPLES, lastScan: meta.lastScan, seeding: meta.seeding },
    params: { sens, thr, minVol, type, limit },
    rows,
  };
}

module.exports = { start, getRadar };
