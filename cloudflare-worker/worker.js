// TradingView Webhook -> Telegram Bridge + Macro/Options/Derivatives + Sheets Journal ($0/mes CF Workers)
// Secrets requeridos: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
// Secrets opcionales: TV_WEBHOOK_SECRET, SHEETS_WEBHOOK_URL, SHEETS_WEBHOOK_SECRET

const MAX_BODY_BYTES = 16_384;
const DEDUP_TTL_MS = 60_000;
const DEDUP_MAX_ENTRIES = 256;
const TG_TIMEOUT_MS = 8_000;
const FEED_CACHE_MAX = 64;
const SIGNAL_TTL_MS = 180_000;
const QUEUE_KEY = "pending_signals";
const QUEUE_MAX_ITEMS = 10;
const RESERVED_PATHS = new Set(["", "webhook", "health", "ping", "favicon.ico"]);
const CFD_RE = /^(XAU|XAG|GOLD|SILVER|US100|NAS100|USTEC|NDX|NQ|SPX|US500|ES|US30|DJ30|DE40|GER40|UK100|BTC|ETH)/;
const FX_RE = /^(EUR|GBP|USD|AUD|NZD|CAD|CHF|JPY){2}$/;
const UA_BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const NASDAQ_HEADERS = { "User-Agent": UA_BROWSER, Accept: "application/json", Origin: "https://www.nasdaq.com", Referer: "https://www.nasdaq.com/" };
const CBOE_HEADERS = { "User-Agent": UA_BROWSER, Accept: "application/json", Referer: "https://www.cboe.com/", Origin: "https://www.cboe.com" };
const YAHOO_HEADERS = { "User-Agent": "Mozilla/5.0" };

const recentSignals = new Map();
const feedCache = new Map();
let memQueue = [];

function escapeHtml(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a ?? "")), bb = enc.encode(String(b ?? ""));
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < Math.max(ba.length, bb.length); i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

function extractProvidedSecret(request, url, parsedJson = null) {
  const qSecret = url.searchParams.get("secret") || url.searchParams.get("token");
  if (qSecret) return qSecret;
  const hSecret = request.headers.get("x-webhook-secret");
  if (hSecret) return hSecret;
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  if (parsedJson && typeof parsedJson === "object" && parsedJson.secret) return String(parsedJson.secret);
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length === 1 && !RESERVED_PATHS.has(parts[0].toLowerCase())) return decodeURIComponent(parts[0]);
  if (parts.length === 2 && parts[0].toLowerCase() === "webhook") return decodeURIComponent(parts[1]);
  return "";
}

function isAuthorized(request, url, env, parsedJson = null) {
  if (!env?.TV_WEBHOOK_SECRET) return true;
  const provided = extractProvidedSecret(request, url, parsedJson);
  return Boolean(provided) && timingSafeEqualStr(provided, env.TV_WEBHOOK_SECRET);
}

function countDecimals(val) {
  if (!Number.isFinite(val)) return 0;
  const s = String(val), dot = s.indexOf(".");
  return dot >= 0 ? Math.min(6, s.length - dot - 1) : 0;
}

function parseNum(v) {
  if (v == null || v === "" || v === "--") return NaN;
  const n = Number(String(v).replace(/[$,%\s]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

function fmtUsdCompact(n) {
  if (!Number.isFinite(n) || n <= 0) return "N/A";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  return `$${Math.round(n)}`;
}

function fmtSignedPct(n, d = 2) {
  return Number.isFinite(n) ? `${n >= 0 ? "+" : ""}${n.toFixed(d)}%` : "N/A";
}

function formatBogotaDate(ms = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(new Date(ms));
  const g = (t) => parts.find((p) => p.type === t)?.value || "00";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

function nyDateStr(offsetDays = 0, nowMs = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(nowMs + offsetDays * 86_400_000));
}

export function resolveSymbolMeta(rawTicker, data = {}) {
  const clean = String(rawTicker || "N/A").toUpperCase().replace(/^.*:/, "").replace(/\.(A|M|CASH|PERP|P)$/i, "");
  const isFx = FX_RE.test(clean), isCfd = CFD_RE.test(clean) || isFx;
  let digits = 2;
  if (Number.isInteger(data.digits) && data.digits >= 0 && data.digits <= 6) digits = data.digits;
  else if (/^(US100|NAS100|USTEC|NDX|NQ|US30|DJ30|DE40|GER40|UK100)/.test(clean)) digits = 1;
  else if (/^(XAU|GOLD|SPX|US500|ES)/.test(clean)) digits = 2;
  else if (/^XAG/.test(clean) || (isFx && clean.endsWith("JPY"))) digits = 3;
  else if (isFx) digits = 5;
  else {
    const inf = Math.max(countDecimals(Number(data.entry)), countDecimals(Number(data.sl)));
    digits = inf > 2 ? Math.min(4, inf) : 2;
  }
  return { ticker: clean, isCfd, digits };
}

export function calcPropSizing(ticker, riskPts, badge = "", env = null) {
  if (!Number.isFinite(riskPts) || riskPts <= 0) return null;
  const balance = Number(env?.ACCOUNT_BALANCE_USD) > 0 ? Number(env.ACCOUNT_BALANCE_USD) : 10000;
  const riskNormalPct = Number(env?.RISK_PCT_NORMAL) > 0 ? Number(env.RISK_PCT_NORMAL) : 1.0;
  const riskLowPct = Number(env?.RISK_PCT_LOW) > 0 ? Number(env.RISK_PCT_LOW) : 0.5;
  const t = String(ticker || "").toUpperCase();
  const isFx = FX_RE.test(t);
  let cs = 1, unit = "lotes";
  if (/^(XAU|GOLD)/.test(t)) { cs = Number(env?.XAU_CONTRACT_SIZE) > 0 ? Number(env.XAU_CONTRACT_SIZE) : 100; unit = "lotes"; }
  else if (/^(BTC|ETH)/.test(t)) { cs = Number(env?.BTC_CONTRACT_SIZE) > 0 ? Number(env.BTC_CONTRACT_SIZE) : 1; unit = "lotes"; }
  else if (isFx) { cs = 100000; unit = "lotes"; }
  else if (!CFD_RE.test(t)) { cs = Number(env?.STOCK_CONTRACT_SIZE) > 0 ? Number(env.STOCK_CONTRACT_SIZE) : 1; unit = "uds"; }

  const sizeForPct = (pct) => {
    const targetUsd = balance * (pct / 100);
    const raw = targetUsd / (riskPts * cs);
    if (raw + 1e-12 < 0.01) return { pct, tooWide: true, minLotRiskUsd: 0.01 * riskPts * cs, total: 0, tp1Lot: 0, tp2Lot: 0, actualUsd: 0, actualPct: 0 };
    const total = Math.floor((raw + 1e-12) * 100) / 100;
    const totalCents = Math.round(total * 100);
    const tp1Cents = Math.ceil(totalCents / 2);
    const tp2Cents = totalCents - tp1Cents;
    const actualUsd = total * riskPts * cs;
    return {
      pct, tooWide: false, total,
      tp1Lot: tp1Cents / 100, tp2Lot: tp2Cents / 100,
      actualUsd, actualPct: (actualUsd / balance) * 100,
    };
  };

  const isCaution = /RIESGO NOTICIA|CONTRA-MACRO|SATURADO|CERCA DE WALL/.test(String(badge || ""));
  const priPct = isCaution ? riskLowPct : riskNormalPct;
  const altPct = isCaution ? riskNormalPct : riskLowPct;
  const primary = sizeForPct(priPct);
  const alt = sizeForPct(altPct);
  const balLabel = balance % 1000 === 0 ? `$${balance / 1000}k` : `$${Math.round(balance)}`;

  let htmlLine;
  if (primary.tooWide) {
    htmlLine = `💼 <b>Lote (${balLabel}):</b> ⚠️ SL ancho (mín 0.01 = $${Math.round(primary.minLotRiskUsd)})`;
  } else {
    const splitTxt = primary.tp2Lot <= 0 ? "sin split" : primary.tp1Lot === primary.tp2Lot ? `2× ${primary.tp1Lot.toFixed(2)}` : `${primary.tp1Lot.toFixed(2)} + ${primary.tp2Lot.toFixed(2)}`;
    htmlLine = `💼 <b>Lote (${balLabel}):</b> <code>${primary.total.toFixed(2)}</code> (${splitTxt} · $${Math.round(primary.actualUsd)})`;
  }
  return { balance, contractSize: cs, unit, isCaution, primary, alt, htmlLine };
}

async function fetchJsonCached(url, ttlSec = 120, headers = {}, timeoutMs = 3500) {
  const now = Date.now();
  const mem = feedCache.get(url);
  if (mem && mem.exp > now) return mem.data;

  const hasCfCache = typeof caches !== "undefined" && caches?.default;
  const cacheReq = hasCfCache ? new Request(`https://feed-cache.internal/${encodeURIComponent(url)}`) : null;
  if (hasCfCache) {
    try {
      const hit = await caches.default.match(cacheReq);
      if (hit) {
        const data = await hit.json();
        feedCache.set(url, { exp: now + ttlSec * 1000, data });
        return data;
      }
    } catch { /* fallback to network */ }
  }

  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const data = await r.json();
    if (feedCache.size >= FEED_CACHE_MAX) feedCache.delete(feedCache.keys().next().value);
    feedCache.set(url, { exp: now + ttlSec * 1000, data });
    if (hasCfCache) {
      try {
        await caches.default.put(cacheReq, new Response(JSON.stringify(data), {
          headers: { "Cache-Control": `max-age=${ttlSec}`, "Content-Type": "application/json" },
        }));
      } catch { /* ignore cache write errors */ }
    }
    return data;
  } catch {
    return null;
  }
}

// Solución #1: Calendario Macro (ForexFactory High USD -> fallback Myfxbook RSS) + Earnings NVDA
export function parseMyfxbookRss(xml, nowMs = Date.now()) {
  if (typeof xml !== "string" || !xml.includes("<item>")) return null;
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  let danger = null, upcoming = null;
  for (const item of items) {
    if (!/United States|USD/i.test(item) || !/High/i.test(item)) continue;
    const tMatch = item.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
    const dMatch = item.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    if (!tMatch || !dMatch) continue;
    const t = Date.parse(dMatch[1].trim());
    if (!Number.isFinite(t)) continue;
    const title = tMatch[1].replace(/<[^>]+>/g, "").trim();
    const diffMin = Math.round((t - nowMs) / 60_000);
    if (diffMin >= -15 && diffMin <= 45) {
      if (!danger || Math.abs(diffMin) < Math.abs(danger.diffMin)) danger = { title, diffMin };
    } else if (diffMin > 45 && diffMin <= 240) {
      if (!upcoming || diffMin < upcoming.diffMin) upcoming = { title, diffMin };
    }
  }
  return { danger, upcoming };
}

export async function fetchUsdRedNews(nowMs = Date.now()) {
  const events = await fetchJsonCached("https://nfs.faireconomy.media/ff_calendar_thisweek.json", 1800, { "User-Agent": UA_BROWSER });
  if (Array.isArray(events)) {
    let danger = null, upcoming = null;
    for (const ev of events) {
      if (ev?.country !== "USD" || ev?.impact !== "High" || !ev?.date) continue;
      const t = Date.parse(ev.date);
      if (!Number.isFinite(t)) continue;
      const diffMin = Math.round((t - nowMs) / 60_000);
      if (diffMin >= -15 && diffMin <= 45) {
        if (!danger || Math.abs(diffMin) < Math.abs(danger.diffMin)) danger = { title: ev.title, diffMin };
      } else if (diffMin > 45 && diffMin <= 240) {
        if (!upcoming || diffMin < upcoming.diffMin) upcoming = { title: ev.title, diffMin };
      }
    }
    return { danger, upcoming };
  }
  const cacheKey = "rss:myfxbook";
  const mem = feedCache.get(cacheKey);
  if (mem && mem.exp > nowMs) return parseMyfxbookRss(mem.data, nowMs);
  try {
    const r = await fetch("https://www.myfxbook.com/rss/forex-economic-calendar-events", { headers: { "User-Agent": UA_BROWSER }, signal: AbortSignal.timeout(3500) });
    if (!r.ok) return null;
    const xml = await r.text();
    if (feedCache.size >= FEED_CACHE_MAX) feedCache.delete(feedCache.keys().next().value);
    feedCache.set(cacheKey, { exp: nowMs + 1800 * 1000, data: xml });
    return parseMyfxbookRss(xml, nowMs);
  } catch {
    return null;
  }
}

export async function fetchNvdaEarnings(nowMs = Date.now()) {
  const checks = [{ when: "HOY", date: nyDateStr(0, nowMs) }, { when: "MAÑANA", date: nyDateStr(1, nowMs) }];
  const results = await Promise.all(checks.map((c) =>
    fetchJsonCached(`https://api.nasdaq.com/api/calendar/earnings?date=${c.date}`, 21600, NASDAQ_HEADERS).then((j) => ({ c, j }))
  ));
  for (const { c, j } of results) {
    const rows = j?.data?.rows;
    if (!Array.isArray(rows)) continue;
    const hit = rows.find((r) => String(r?.symbol || "").toUpperCase() === "NVDA");
    if (hit) return { when: c.when, time: String(hit.time || "").replace("time-", ""), date: c.date };
  }
  return null;
}

// Solución #2: Derivados Cripto en vivo (Bybit v5 -> fallback automático OKX v5)
export async function fetchCryptoDerivatives(baseSym = "BTC") {
  const [bbTick, bbLs] = await Promise.all([
    fetchJsonCached(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${baseSym}USDT`, 120, { "User-Agent": UA_BROWSER }),
    fetchJsonCached(`https://api.bybit.com/v5/market/account-ratio?category=linear&symbol=${baseSym}USDT&period=15min&limit=1`, 120, { "User-Agent": UA_BROWSER }),
  ]);
  const bt = bbTick?.retCode === 0 ? bbTick?.result?.list?.[0] : null;
  if (bt && Number.isFinite(Number(bt.fundingRate))) {
    const ls = bbLs?.retCode === 0 ? bbLs?.result?.list?.[0] : null;
    const buyPct = ls ? Number(ls.buyRatio) * 100 : NaN;
    return {
      source: "Bybit", lastPrice: Number(bt.lastPrice),
      fundingPct: Number(bt.fundingRate) * 100, oiUsd: Number(bt.openInterestValue),
      buyPct, sellPct: Number.isFinite(buyPct) ? 100 - buyPct : NaN,
    };
  }
  const [okFr, okOi, okLs] = await Promise.all([
    fetchJsonCached(`https://www.okx.com/api/v5/public/funding-rate?instId=${baseSym}-USDT-SWAP`, 120, { "User-Agent": UA_BROWSER }),
    fetchJsonCached(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${baseSym}-USDT-SWAP`, 120, { "User-Agent": UA_BROWSER }),
    fetchJsonCached(`https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${baseSym}&period=5m`, 120, { "User-Agent": UA_BROWSER }),
  ]);
  const fr = okFr?.data?.[0], oi = okOi?.data?.[0], lsRow = okLs?.data?.[0];
  if (fr && Number.isFinite(Number(fr.fundingRate))) {
    const ratio = lsRow ? Number(lsRow[1]) : NaN;
    const buyPct = Number.isFinite(ratio) && ratio >= 0 ? (ratio / (1 + ratio)) * 100 : NaN;
    return {
      source: "OKX", lastPrice: NaN,
      fundingPct: Number(fr.fundingRate) * 100, oiUsd: oi ? Number(oi.oiUsd) : NaN,
      buyPct, sellPct: Number.isFinite(buyPct) ? 100 - buyPct : NaN,
    };
  }
  return null;
}

// Solución #3: Macro en vivo para Oro (DXY, US10Y, VIX vía Yahoo Finance v8)
async function fetchYahooMetric(encodedSym) {
  const j = await fetchJsonCached(`https://query1.finance.yahoo.com/v8/finance/chart/${encodedSym}?interval=15m&range=2d`, 120, YAHOO_HEADERS);
  const res = j?.chart?.result?.[0];
  const meta = res?.meta;
  if (!meta || !Number.isFinite(meta.regularMarketPrice)) return null;
  const price = meta.regularMarketPrice;
  const prev = meta.chartPreviousClose ?? meta.previousClose;
  const chgPct = Number.isFinite(prev) && prev > 0 ? ((price - prev) / prev) * 100 : NaN;
  const closes = (res?.indicators?.quote?.[0]?.close || []).filter((v) => Number.isFinite(v));
  const chg1hPct = closes.length >= 5 ? ((closes[closes.length - 1] - closes[closes.length - 5]) / closes[closes.length - 5]) * 100 : NaN;
  return { price, chgPct, chg1hPct };
}

export async function fetchGoldMacro() {
  const [dxy, us10y, vix] = await Promise.all([
    fetchYahooMetric("DX-Y.NYB"), fetchYahooMetric("%5ETNX"), fetchYahooMetric("%5EVIX"),
  ]);
  if (!dxy && !us10y && !vix) return null;
  return { dxy, us10y, vix };
}

// Solución #4: Cadena de Opciones real Nasdaq/OCC ATM (NVDA & GLD -> XAUUSD, <0.5ms CPU)
export function parseOptionsSnapshot(json, optTicker, refPrice = null, convertToXau = false) {
  const data = json?.data;
  const rows = data?.table?.rows;
  if (!Array.isArray(rows) || !rows.length) return null;
  const mSpot = String(data?.lastTrade || "").match(/\$([\d,]+\.?\d*)/);
  const spot = mSpot ? parseNum(mSpot[1]) : NaN;
  if (!Number.isFinite(spot) || spot <= 0) return null;

  const byStrike = new Map();
  let totalCallOi = 0, totalPutOi = 0;
  for (const r of rows) {
    const k = parseNum(r?.strike);
    if (!Number.isFinite(k) || k <= 0) continue;
    const cOi = parseNum(r.c_Openinterest) || 0, pOi = parseNum(r.p_Openinterest) || 0;
    const cVol = parseNum(r.c_Volume) || 0, pVol = parseNum(r.p_Volume) || 0;
    const cur = byStrike.get(k) || { cOi: 0, pOi: 0, cVol: 0, pVol: 0 };
    cur.cOi += cOi; cur.pOi += pOi; cur.cVol += cVol; cur.pVol += pVol;
    byStrike.set(k, cur);
    totalCallOi += cOi; totalPutOi += pOi;
  }
  if (!byStrike.size) return null;

  let callWall = null, callWallOi = -1, putWall = null, putWallOi = -1;
  let wGex = 0;
  const sigma = 0.03 * spot;
  const strikes = Array.from(byStrike.keys()).sort((a, b) => a - b);
  for (const k of strikes) {
    const s = byStrike.get(k);
    if (k >= spot * 0.995 && s.cOi > callWallOi) { callWall = k; callWallOi = s.cOi; }
    if (k <= spot * 1.005 && s.pOi > putWallOi) { putWall = k; putWallOi = s.pOi; }
    const z = (k - spot) / sigma;
    wGex += (s.cOi - s.pOi) * Math.exp(-0.5 * z * z);
  }
  let maxPain = null, minPayout = Infinity;
  for (const testK of strikes) {
    let payout = 0;
    for (const k of strikes) {
      const s = byStrike.get(k);
      if (testK > k) payout += (testK - k) * s.cOi;
      if (testK < k) payout += (k - testK) * s.pOi;
    }
    if (payout < minPayout) { minPayout = payout; maxPain = testK; }
  }
  const shouldConvert = convertToXau && optTicker === "GLD" && Number.isFinite(refPrice) && refPrice > 0;
  const ratio = shouldConvert ? refPrice / spot : 1;
  const scale = (v) => (v == null ? null : v * ratio);
  return {
    optTicker, spot, convertedFrom: shouldConvert ? "GLD" : null, ratio,
    callWall: scale(callWall), callWallOi, putWall: scale(putWall), putWallOi,
    maxPain: scale(maxPain), pcrOi: totalPutOi / Math.max(totalCallOi, 1),
    gexRegime: wGex >= 0 ? "GEX+ (Frena)" : "GEX- (Acelera)",
  };
}

export function parseCboeStreamText(optTicker, spot, buf) {
  if (!Number.isFinite(spot) || spot <= 0 || typeof buf !== "string" || !buf.length) return null;
  const re = new RegExp(`"option"\\s*:\\s*"${optTicker}(\\d{6})([CP])(\\d{8})"[^}]*?"open_interest"\\s*:\\s*([\\d.]+)[^}]*?"gamma"\\s*:\\s*([-\\d.]+)`, "g");
  let m, firstExp = null, count = 0, callOi = 0, putOi = 0, netGex = 0;
  let maxC = { k: null, oi: -1 }, maxP = { k: null, oi: -1 };
  while ((m = re.exec(buf)) !== null) {
    const exp = m[1], cp = m[2], k = Number(m[3]) / 1000, oi = Number(m[4]), gam = Number(m[5]);
    if (!firstExp) firstExp = exp;
    if (exp > firstExp && count > 40) break;
    count++;
    if (cp === "C") { callOi += oi; if (k >= spot * 0.99 && oi > maxC.oi) maxC = { k, oi }; }
    else { putOi += oi; if (k <= spot * 1.01 && oi > maxP.oi) maxP = { k, oi }; }
    netGex += (cp === "C" ? 1 : -1) * gam * oi * 100 * spot;
  }
  if (!count) return null;
  return {
    optTicker, spot, callWall: maxC.k, callWallOi: maxC.oi,
    putWall: maxP.k, putWallOi: maxP.oi, maxPain: null,
    pcrOi: putOi / Math.max(callOi, 1),
    gexRegime: netGex >= 0 ? "GEX+ (Frena)" : "GEX- (Acelera)",
  };
}

async function fetchCboeOptionsStream(optTicker, refPrice = null, convertToXau = false) {
  const cacheKey = `cboe:${optTicker}`;
  const now = Date.now();
  let raw = feedCache.get(cacheKey);
  if (raw && raw.exp > now) raw = raw.data;
  else {
    try {
      const [rq, r] = await Promise.all([
        fetch(`https://cdn.cboe.com/api/global/delayed_quotes/quotes/${optTicker}.json`, { headers: CBOE_HEADERS, signal: AbortSignal.timeout(3500) }),
        fetch(`https://cdn.cboe.com/api/global/delayed_quotes/options/${optTicker}.json`, { headers: CBOE_HEADERS, signal: AbortSignal.timeout(3500) }),
      ]);
      if (!rq.ok || !r.ok || !r.body) return null;
      const spot = (await rq.json())?.data?.current_price;
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (buf.length < 950_000) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
      }
      await reader.cancel().catch(() => {});
      raw = parseCboeStreamText(optTicker, spot, buf);
      if (!raw) return null;
      if (feedCache.size >= FEED_CACHE_MAX) feedCache.delete(feedCache.keys().next().value);
      feedCache.set(cacheKey, { exp: now + 300 * 1000, data: raw });
    } catch {
      return null;
    }
  }
  const shouldConvert = convertToXau && optTicker === "GLD" && Number.isFinite(refPrice) && refPrice > 0;
  const ratio = shouldConvert ? refPrice / raw.spot : 1;
  const scale = (v) => (v == null ? null : v * ratio);
  return { ...raw, convertedFrom: shouldConvert ? "GLD" : null, ratio, callWall: scale(raw.callWall), putWall: scale(raw.putWall) };
}

export async function fetchOptionsChain(optTicker, assetClass, refPrice = null, convertToXau = false) {
  const cboe = await fetchCboeOptionsStream(optTicker, refPrice, convertToXau);
  if (cboe) return cboe;
  const url = `https://api.nasdaq.com/api/quote/${optTicker}/option-chain?assetclass=${assetClass}&limit=100&money=at`;
  const j = await fetchJsonCached(url, 300, NASDAQ_HEADERS);
  return j ? parseOptionsSnapshot(j, optTicker, refPrice, convertToXau) : null;
}

export async function fetchEnrichment(ticker, entryPrice = null, nowMs = Date.now()) {
  const isXau = /^(XAU|GOLD)/.test(ticker), isGld = ticker === "GLD";
  const isNvda = ticker === "NVDA", isBtc = /^BTC/.test(ticker), isEth = /^ETH/.test(ticker);
  const [news, earnings, goldMacro, crypto, options] = await Promise.all([
    fetchUsdRedNews(nowMs),
    isNvda ? fetchNvdaEarnings(nowMs) : Promise.resolve(null),
    (isXau || isGld) ? fetchGoldMacro() : Promise.resolve(null),
    (isBtc || isEth) ? fetchCryptoDerivatives(isBtc ? "BTC" : "ETH") : Promise.resolve(null),
    isNvda ? fetchOptionsChain("NVDA", "stocks", entryPrice, false)
      : (isXau || isGld) ? fetchOptionsChain("GLD", "etf", entryPrice, isXau) : Promise.resolve(null),
  ]);
  return { news, earnings, goldMacro, crypto, options };
}

export function evaluateConfluence(ticker, side, entry, ctx = {}, digits = 2) {
  const isBuy = String(side || "BUY").toUpperCase() === "BUY";
  const notes = [];
  let badge = "⚪ NEUTRO", riskHint = "0.75%–1.0%", newsLine = "", macroLine = "", optionsLine = "";
  let newsSummary = "", macroSummary = "", optDerivSummary = "";

  const danger = ctx?.news?.danger, upcoming = ctx?.news?.upcoming, earn = ctx?.earnings;
  if (danger) {
    const when = danger.diffMin >= 0 ? `en ${danger.diffMin} min` : `hace ${Math.abs(danger.diffMin)} min`;
    newsLine = `🚨 <b>NOTICIA ROJA USD ${when}:</b> ${escapeHtml(danger.title)}`;
    newsSummary = `ROJA ${when}: ${danger.title}`;
    badge = "🚨 RIESGO NOTICIA"; riskHint = "0.5% o pasar";
  } else if (earn) {
    const tTag = earn.time ? ` (${earn.time})` : "";
    newsLine = `🚨 <b>EARNINGS NVDA ${earn.when}${escapeHtml(tTag)}</b>`;
    newsSummary = `EARNINGS ${earn.when}`;
    badge = "🚨 RIESGO NOTICIA"; riskHint = "0.5% o pasar";
  } else if (upcoming) {
    newsLine = `⚠️ Próxima USD (${upcoming.diffMin}m): ${escapeHtml(upcoming.title)}`;
    newsSummary = `Prox ${upcoming.diffMin}m: ${upcoming.title}`;
  }

  const gm = ctx?.goldMacro;
  if (gm) {
    const fullParts = [], compactParts = [];
    if (gm.dxy) { fullParts.push(`DXY ${gm.dxy.price.toFixed(2)} (${fmtSignedPct(gm.dxy.chgPct)})`); compactParts.push(`DXY ${fmtSignedPct(gm.dxy.chgPct)}`); }
    if (gm.us10y) { fullParts.push(`US10Y ${gm.us10y.price.toFixed(2)}% (${fmtSignedPct(gm.us10y.chgPct)})`); compactParts.push(`US10Y ${fmtSignedPct(gm.us10y.chgPct)}`); }
    if (gm.vix) { fullParts.push(`VIX ${gm.vix.price.toFixed(1)} (${fmtSignedPct(gm.vix.chgPct)})`); compactParts.push(`VIX ${gm.vix.price.toFixed(1)}`); }
    macroSummary = fullParts.join(" | ");
    const dxyDir = gm.dxy ? gm.dxy.chgPct : 0, yldDir = gm.us10y ? gm.us10y.chgPct : 0, vixChg = gm.vix ? gm.vix.chgPct : 0;
    const dxyFav = isBuy ? dxyDir < -0.05 : dxyDir > 0.05;
    const yldFav = isBuy ? yldDir < -0.2 : yldDir > 0.2;
    const bothAgainst = (isBuy ? (dxyDir > 0.1 && yldDir > 0.3) : (dxyDir < -0.1 && yldDir < -0.3));
    if (badge !== "🚨 RIESGO NOTICIA") {
      if (dxyFav && yldFav) { badge = "🟢 A+ MACRO"; riskHint = "1.0%"; }
      else if (vixChg >= 8) { badge = "🟡 MODO REFUGIO (VIX)"; riskHint = "0.75%"; }
      else if (bothAgainst) { badge = "🟠 CONTRA-MACRO"; riskHint = "0.5% o pasar"; }
    }
    macroLine = `🧭 ${escapeHtml(compactParts.join(" · "))}`;
  }

  const cr = ctx?.crypto;
  if (cr) {
    const fr = cr.fundingPct, bp = cr.buyPct;
    const crowdedAgainst = (isBuy && (fr >= 0.03 || bp >= 72)) || (!isBuy && (fr <= -0.02 || bp <= 35));
    const squeezeAligned = (isBuy && (fr <= -0.015 || bp <= 40)) || (!isBuy && (fr >= 0.03 || bp >= 70));
    if (badge !== "🚨 RIESGO NOTICIA") {
      if (crowdedAgainst) { badge = "🟠 SATURADO"; riskHint = "0.5%"; notes.push("Lado saturado"); }
      else if (squeezeAligned) { badge = "🟢 A+ SQUEEZE"; riskHint = "1.0%"; notes.push("Alineado a squeeze"); }
      else { badge = "⚪ DERIVADOS SANOS"; riskHint = "1.0%"; }
    }
    const lsTxt = Number.isFinite(bp) ? ` · L/S ${bp.toFixed(0)}/${(100 - bp).toFixed(0)}` : "";
    optDerivSummary = `${cr.source} FR ${fmtSignedPct(fr, 4)} · OI ${fmtUsdCompact(cr.oiUsd)}${lsTxt}`;
    macroLine = `🧭 ${escapeHtml(cr.source)} FR ${fmtSignedPct(fr, 3)} · OI ${fmtUsdCompact(cr.oiUsd)}${lsTxt}`;
  }

  let wallWarning = false;
  const op = ctx?.options;
  if (op) {
    const cw = op.callWall != null ? op.callWall.toFixed(digits) : "N/A";
    const pw = op.putWall != null ? op.putWall.toFixed(digits) : "N/A";
    const mp = op.maxPain != null ? op.maxPain.toFixed(digits) : "N/A";
    const srcTag = op.convertedFrom ? `${op.convertedFrom}→${ticker}` : op.optTicker;
    const refPx = Number.isFinite(entry) && entry > 0 ? entry : op.spot * (op.ratio || 1);
    const nearCw = op.callWall != null && Math.abs(refPx - op.callWall) / refPx <= 0.0035;
    const nearPw = op.putWall != null && Math.abs(refPx - op.putWall) / refPx <= 0.0035;
    wallWarning = (isBuy && nearCw) || (!isBuy && nearPw);
    if (wallWarning) notes.push(`⚠️ Cerca de ${isBuy ? "Call" : "Put"} Wall real`);
    if (badge === "⚪ NEUTRO" && !gm && !cr) { badge = notes.length ? "🟡 CERCA DE WALL" : "🟢 OPCIONES OK"; riskHint = notes.length ? "0.5%–0.75%" : "1.0%"; }
    const shortGex = String(op.gexRegime || "").startsWith("GEX+") ? "GEX+" : "GEX-";
    optDerivSummary = `${srcTag} CW ${cw}/PW ${pw} · MP ${mp} · PCR ${op.pcrOi.toFixed(2)} · ${op.gexRegime}`;
    optionsLine = `🧱 ${escapeHtml(srcTag)}: PW <code>${pw}</code> · CW <code>${cw}</code> · ${shortGex}${wallWarning ? " · ⚠️ Wall" : ""}`;
  }
  return { badge, riskHint, notes, wallWarning, newsLine, macroLine, optionsLine, newsSummary, macroSummary, optDerivSummary };
}

export function formatTradingViewWebhook(rawBody, preParsed = null, enrichment = null, env = null) {
  let data = preParsed;
  if (data === null) { try { data = JSON.parse(rawBody); } catch { data = null; } }
  const isSignal = data && typeof data === "object" &&
    (data.engine === "ORDERFLOW_SNIPER" || ((data.ticker || data.symbol) && data.side && data.entry != null));

  if (isSignal) {
    const { ticker, isCfd, digits } = resolveSymbolMeta(data.ticker || data.symbol, data);
    const side = String(data.side || "BUY").toUpperCase();
    const reason = String(data.reason || "Signal");
    const setupTag = reason.split("|")[0].trim() || "Signal";
    const entry = Number(data.entry), sl = Number(data.sl), tp1 = Number(data.tp1), tp2 = Number(data.tp2);
    const risk = Math.abs(entry - sl);
    const f = (v) => (Number.isFinite(v) ? v.toFixed(digits) : "N/A");
    const slDiffTxt = Number.isFinite(risk) && risk > 0 ? `${sl >= entry ? "+" : "-"}${risk.toFixed(digits)} pts` : "";
    const mBe = reason.match(/BE\s+([\d.]+)/i);
    const bePx = mBe ? Number(mBe[1]) : (Number.isFinite(risk) && risk > 0 ? (side === "BUY" ? entry + 1.1 * risk : entry - 1.1 * risk) : NaN);
    const isRunnerTag = /Runner/i.test(reason);
    const tp1RR = Number.isFinite(risk) && risk > 0 && Number.isFinite(tp1) ? `${(Math.abs(tp1 - entry) / risk).toFixed(1)}R` : "TP1";
    const tp2RR = Number.isFinite(risk) && risk > 0 && Number.isFinite(tp2) ? `${(Math.abs(tp2 - entry) / risk).toFixed(1)}R` : "TP2";
    const tp2Label = isRunnerTag ? "Runner" : tp2RR;
    const icon = side === "BUY" ? "🟢" : "🔴";
    const optTag = isCfd ? "" : ` (${escapeHtml(data.option || (side === "BUY" ? "CALL" : "PUT"))})`;
    const tfTag = String(data.tf || data.interval || "TradingView");
    const tfLabel = /^\d+$/.test(tfTag) ? `${tfTag}m` : tfTag;
    const evalRes = enrichment ? evaluateConfluence(ticker, side, entry, enrichment, digits) : null;
    const sizing = Number.isFinite(risk) && risk > 0 ? calcPropSizing(ticker, risk, evalRes?.badge, env) : null;

    const verbose = env?.VERBOSE_TELEGRAM === "1";

    // Bloque 1: Header + Score (avisos de noticia/wall solo si aplican)
    const b1 = [];
    if (evalRes?.newsLine) b1.push(evalRes.newsLine);
    b1.push(`${icon} <b>${escapeHtml(side)}${optTag} ${escapeHtml(ticker)}</b> · ${escapeHtml(tfLabel)} · ${escapeHtml(setupTag)}`);
    if (evalRes) b1.push(`${evalRes.badge} · Riesgo <b>${evalRes.riskHint}</b>${evalRes.wallWarning ? " · ⚠️ Wall" : ""}`);

    // Bloque 2: Ejecución MT5 (precios copiables al toque)
    const b2 = [
      `📍 Entrada: <code>${f(entry)}</code>`,
      `🛑 SL: <code>${f(sl)}</code>${slDiffTxt ? ` (${slDiffTxt})` : ""}`,
    ];
    if (Number.isFinite(bePx)) b2.push(`⚖️ BE: <code>${f(bePx)}</code>`);
    b2.push(`🎯 TP1: <code>${f(tp1)}</code>`);
    b2.push(`🚀 TP2${isRunnerTag ? " (Runner)" : ""}: <code>${f(tp2)}</code>`);

    // Bloque 3: Lote FTMO (+ contexto extra solo si VERBOSE_TELEGRAM="1")
    const b3 = [];
    if (sizing?.htmlLine) b3.push(sizing.htmlLine);
    if (verbose) {
      if (evalRes?.macroLine) b3.push(evalRes.macroLine);
      if (evalRes?.optionsLine) b3.push(evalRes.optionsLine);
      else if (data.cw != null && data.pw != null) b3.push(`🧱 SVP: PW <code>${f(Number(data.pw))}</code> · CW <code>${f(Number(data.cw))}</code>`);
    }

    const blocks = [b1, b2];
    if (b3.length) blocks.push(b3);

    const journalRow = {
      fecha_co: formatBogotaDate(), ticker, tf: tfTag, side, setup: reason,
      entry: Number.isFinite(entry) ? Number(entry.toFixed(digits)) : "",
      sl: Number.isFinite(sl) ? Number(sl.toFixed(digits)) : "",
      tp1: Number.isFinite(tp1) ? Number(tp1.toFixed(digits)) : "",
      tp2: Number.isFinite(tp2) ? Number(tp2.toFixed(digits)) : "",
      riesgo_pts: Number.isFinite(risk) ? Number(risk.toFixed(digits)) : "",
      score: evalRes?.badge || "SIN_ENRIQUECER",
      noticia_roja: evalRes?.newsSummary || "", macro_resumen: evalRes?.macroSummary || "",
      opciones_derivados: evalRes?.optDerivSummary || "",
    };
    const execOrder = {
      ticker,
      side,
      setup: setupTag.replace(/[|\r\n]/g, " "),
      mode: isRunnerTag ? "RUNNER" : "FIJO",
      entry: Number.isFinite(entry) ? Number(entry.toFixed(digits)) : 0,
      sl: Number.isFinite(sl) ? Number(sl.toFixed(digits)) : 0,
      be: Number.isFinite(bePx) ? Number(bePx.toFixed(digits)) : 0,
      tp1: Number.isFinite(tp1) ? Number(tp1.toFixed(digits)) : 0,
      tp2: Number.isFinite(tp2) ? Number(tp2.toFixed(digits)) : 0,
      risk_pct: sizing?.primary?.pct ?? 1.0,
      red_news: /RIESGO NOTICIA/.test(String(evalRes?.badge || "")) ? 1 : 0,
      score: String(evalRes?.badge || "NEUTRO").replace(/[|\r\n]/g, " "),
    };
    return { parsed: true, fingerprint: `${ticker}|${side}|${reason}|${f(entry)}|${f(sl)}|${f(tp1)}|${f(tp2)}`, html: blocks.map((b) => b.join("\n")).join("\n\n"), journalRow, evalRes, execOrder };
  }

  const text = data && typeof data === "object" ? (data.message || data.text || JSON.stringify(data)) : String(rawBody || "").trim();
  return { parsed: false, fingerprint: `RAW|${text}`, html: `⚡ <b>Alerta TradingView</b>\n<code>${escapeHtml(text || "(vacía)")}</code>`, journalRow: null, evalRes: null, execOrder: null };
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function isDuplicateSignal(fingerprint) {
  const now = Date.now();
  for (const [k, exp] of recentSignals) if (exp <= now) recentSignals.delete(k);
  const key = await sha256Hex(fingerprint);
  if ((recentSignals.get(key) ?? 0) > now) return true;
  if (typeof caches !== "undefined" && caches?.default) {
    try {
      const ck = new Request(`https://dedup.internal/${key}`);
      if (await caches.default.match(ck)) { recentSignals.set(key, now + DEDUP_TTL_MS); return true; }
      await caches.default.put(ck, new Response("1", { headers: { "Cache-Control": "max-age=60" } }));
    } catch { /* fallback */ }
  }
  if (recentSignals.size >= DEDUP_MAX_ENTRIES) recentSignals.delete(recentSignals.keys().next().value);
  recentSignals.set(key, now + DEDUP_TTL_MS);
  return false;
}

async function logToGoogleSheets(env, row) {
  if (!env?.SHEETS_WEBHOOK_URL || !row) return;
  try {
    await fetch(env.SHEETS_WEBHOOK_URL, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: env.SHEETS_WEBHOOK_SECRET || "", ...row }),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* non-blocking journal write */ }
}

async function sendTelegramWithRetry(token, chatId, htmlText) {
  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  const payload = JSON.stringify({ chat_id: chatId, text: htmlText, parse_mode: "HTML", disable_web_page_preview: true });
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: AbortSignal.timeout(TG_TIMEOUT_MS) });
      if (r.ok) return;
      const body = await r.json().catch(() => ({}));
      lastErr = new Error(`Telegram HTTP ${r.status}: ${body?.description || "error"}`);
      if (attempt === 0 && (r.status === 429 || r.status >= 500)) {
        await new Promise((res) => setTimeout(res, r.status === 429 ? Math.min(3000, ((body?.parameters?.retry_after ?? 1) * 1000)) : 500));
        continue;
      }
      throw lastErr;
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && (err.name === "TimeoutError" || err.name === "AbortError" || err instanceof TypeError)) {
        await new Promise((res) => setTimeout(res, 400));
        continue;
      }
      throw lastErr;
    }
  }
}

async function readPendingQueue(env) {
  const now = Date.now();
  let list = memQueue;
  if (env?.SIGNALS_KV) {
    try {
      const raw = await env.SIGNALS_KV.get(QUEUE_KEY, "json");
      list = Array.isArray(raw) ? raw : [];
    } catch { list = []; }
  }
  return list.filter((it) => it && typeof it === "object" && (now - Number(it.ts || 0)) <= SIGNAL_TTL_MS);
}

async function writePendingQueue(env, list) {
  const trimmed = list.slice(-QUEUE_MAX_ITEMS);
  if (env?.SIGNALS_KV) {
    try {
      await env.SIGNALS_KV.put(QUEUE_KEY, JSON.stringify(trimmed));
      return;
    } catch { /* fallback to memQueue */ }
  }
  memQueue = trimmed;
}

export function resetDedupCacheForTests() {
  recentSignals.clear();
  feedCache.clear();
  memQueue = [];
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === "POST") {
      if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) return Response.json({ ok: false, error: "Payload too large" }, { status: 413 });
      const rawBody = await request.text();
      if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) return Response.json({ ok: false, error: "Payload too large" }, { status: 413 });
      if (!rawBody.trim()) return Response.json({ ok: false, error: "Empty body" }, { status: 400 });
      let parsedJson = null;
      try { parsedJson = JSON.parse(rawBody); } catch { parsedJson = null; }
      if (!isAuthorized(request, url, env, parsedJson)) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      if (!env?.TELEGRAM_BOT_TOKEN || !env?.TELEGRAM_CHAT_ID) return Response.json({ ok: false, error: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID" }, { status: 500 });

      const baseCheck = formatTradingViewWebhook(rawBody, parsedJson, null, env);
      if (await isDuplicateSignal(baseCheck.fingerprint)) {
        return Response.json({ ok: true, mode: "tradingview_webhook", parsed: baseCheck.parsed, deduplicated: true });
      }
      let formatted = baseCheck;
      if (baseCheck.parsed && parsedJson) {
        const meta = resolveSymbolMeta(parsedJson.ticker || parsedJson.symbol, parsedJson);
        const enr = await fetchEnrichment(meta.ticker, Number(parsedJson.entry));
        formatted = formatTradingViewWebhook(rawBody, parsedJson, enr, env);
      }
      if (formatted.execOrder) {
        const ts = Date.now();
        const id = (await sha256Hex(`${formatted.fingerprint}|${ts}`)).slice(0, 16);
        const q = await readPendingQueue(env);
        q.push({ id, ts, ...formatted.execOrder });
        await writePendingQueue(env, q);
      }
      if (formatted.journalRow && env?.SHEETS_WEBHOOK_URL) {
        const p = logToGoogleSheets(env, formatted.journalRow);
        if (ctx?.waitUntil) ctx.waitUntil(p); else await p;
      }
      try {
        await sendTelegramWithRetry(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, formatted.html);
        return Response.json({ ok: true, mode: "tradingview_webhook", parsed: formatted.parsed, deduplicated: false, score: formatted.evalRes?.badge || null });
      } catch (err) {
        return Response.json({ ok: false, error: err?.message || "Telegram delivery failed" }, { status: 502 });
      }
    }

    if (method !== "GET" && method !== "HEAD") return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });

    if (url.searchParams.get("poll") === "1") {
      if (!isAuthorized(request, url, env)) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const signals = await readPendingQueue(env);
      if (url.searchParams.get("fmt") === "mt5") {
        const body = signals.length === 0 ? "EMPTY" : signals.map((s) =>
          [s.id, s.ts, s.ticker, s.side, s.setup, s.mode, s.entry, s.sl, s.be, s.tp1, s.tp2, s.risk_pct, s.red_news, s.score].join("|")
        ).join("\n");
        return new Response(body, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      return Response.json({ ok: true, queue_mode: env?.SIGNALS_KV ? "kv" : "memory", count: signals.length, signals });
    }

    const ackId = (url.searchParams.get("ack") || "").trim();
    if (ackId) {
      if (!isAuthorized(request, url, env)) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const q = await readPendingQueue(env);
      const next = q.filter((s) => s.id !== ackId);
      await writePendingQueue(env, next);
      const status = (url.searchParams.get("status") || "OK").toUpperCase();
      const msg = (url.searchParams.get("msg") || "").trim();
      if (msg && env?.TELEGRAM_BOT_TOKEN && env?.TELEGRAM_CHAT_ID) {
        const prefix = status === "OK" ? "✅ <b>MT5 Ejecutada:</b>" : "⏭️ <b>MT5 Omitida:</b>";
        const p = sendTelegramWithRetry(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, `${prefix} ${escapeHtml(msg)}`);
        if (ctx?.waitUntil) ctx.waitUntil(p); else await p;
      }
      return Response.json({ ok: true, acked: ackId, remaining: next.length });
    }

    const diagTicker = (url.searchParams.get("diag") || "").toUpperCase();
    if (diagTicker) {
      if (!isAuthorized(request, url, env)) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const defaults = { XAUUSD: { entry: 3580, sl: 3568, tp1: 3604, tp2: 3618.4 }, NVDA: { entry: 141.5, sl: 139.0, tp1: 146.5, tp2: 149.5 }, BTCUSD: { entry: 48200, sl: 47600, tp1: 49400, tp2: 50120 } };
      const d = defaults[diagTicker] || defaults.XAUUSD;
      const enr = await fetchEnrichment(diagTicker, d.entry);
      const sample = { engine: "ORDERFLOW_SNIPER", reason: "DIAG | " + diagTicker, ticker: diagTicker, tf: "15", side: "BUY", ...d, gamma: "DIAG" };
      const formatted = formatTradingViewWebhook(JSON.stringify(sample), sample, enr, env);
      let sent = false;
      if (url.searchParams.get("send") === "1" && env?.TELEGRAM_BOT_TOKEN && env?.TELEGRAM_CHAT_ID) {
        await sendTelegramWithRetry(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, formatted.html);
        sent = true;
      }
      return Response.json({ ok: true, ticker: diagTicker, enrichment: enr, score: formatted.evalRes?.badge || null, telegram_preview: formatted.html, sent });
    }

    if (url.searchParams.get("test") === "1") {
      if (!isAuthorized(request, url, env)) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      if (!env?.TELEGRAM_BOT_TOKEN || !env?.TELEGRAM_CHAT_ID) return Response.json({ ok: false, error: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID" }, { status: 500 });
      try {
        await sendTelegramWithRetry(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, "✅ <b>Puente TradingView → Telegram Activo (v2 Enriquecido)</b>");
        return Response.json({ ok: true, mode: "tradingview_enriched_bridge" });
      } catch (err) {
        return Response.json({ ok: false, error: err?.message || "Telegram delivery failed" }, { status: 502 });
      }
    }

    return Response.json({
      status: "ok", mode: "TradingView -> Telegram Enriched Bridge (POST /)",
      auth_enabled: Boolean(env?.TV_WEBHOOK_SECRET),
      telegram_configured: Boolean(env?.TELEGRAM_BOT_TOKEN && env?.TELEGRAM_CHAT_ID),
      sheets_configured: Boolean(env?.SHEETS_WEBHOOK_URL),
      enrichment_enabled: true,
      queue_mode: env?.SIGNALS_KV ? "kv" : "memory",
      account_balance_usd: Number(env?.ACCOUNT_BALANCE_USD) > 0 ? Number(env.ACCOUNT_BALANCE_USD) : 10000,
    });
  },
};
