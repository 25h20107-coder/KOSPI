// 시초라이브 - 실시간 시세/뉴스 서버 (Node 18+, 의존성 없음)
// 실행: node server.js  →  http://localhost:3000
// (선택) 네이버 뉴스: NAVER_ID=xxx NAVER_SECRET=yyy node server.js
const http = require("http"), fs = require("fs"), path = require("path");
const PORT = process.env.PORT || 3000;
// .env 파일 읽기 (KIS_APPKEY=..., KIS_APPSECRET=...) - 이 파일은 절대 GitHub에 올리지 마세요
try { fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/).forEach(l => { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ""); }); } catch (e) {}
const UA = { headers: { "User-Agent": "Mozilla/5.0" } };

// 카드 id → 야후 파이낸스 심볼 (증권사 API로 바꾸려면 fetchQuote만 교체)
const MAP = { K200F: "^KS200", KOSPI: "^KS11", "005930": "005930.KS", "000660": "000660.KS",
  "009150": "009150.KS", "005380": "005380.KS", US10Y: "^TNX", WTI: "CL=F", USDKRW: "KRW=X",
  EWY: "EWY", NQ: "NQ=F", SOX: "^SOX", ES: "ES=F", VIX: "^VIX", DXY: "DX-Y.NYB", SOXX: "SOXX" };

async function fetchQuote(sym) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1m&range=1d`, UA);
  const c = (await r.json()).chart.result[0], m = c.meta;
  const closes = (c.indicators.quote[0].close || []).filter(v => v != null);
  return { price: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose,
           hist: closes.slice(-60), state: m.marketState, ts: m.regularMarketTime };
}

// ===== 한국투자증권(KIS) 종목별 투자자 수급 (개인용) =====
const KIS = "https://openapi.koreainvestment.com:9443";
const FLOW_CODES = ["005930", "000660", "009150", "005380"];
let tok = null;
async function kisToken() {
  if (tok && tok.exp > Date.now()) return tok.v;
  const r = await fetch(KIS + "/oauth2/tokenP", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: process.env.KIS_APPKEY, appsecret: process.env.KIS_APPSECRET }) });
  const j = await r.json();
  if (!j.access_token) throw new Error("토큰 발급 실패: " + (j.error_description || j.msg1 || JSON.stringify(j)));
  tok = { v: j.access_token, exp: Date.now() + (j.expires_in ? j.expires_in * 1000 : 86400000) - 600000 };
  return tok.v;
}
const newest = l => (Array.isArray(l) && l.length ? String(l[0].date) : "");
async function flowsKis() {
  const t = await kisToken(), out = {};
  for (const code of FLOW_CODES) {
    const r = await fetch(`${KIS}/uapi/domestic-stock/v1/quotations/inquire-investor?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${code}`, {
      headers: { "content-type": "application/json; charset=utf-8", authorization: "Bearer " + t, appkey: process.env.KIS_APPKEY,
        appsecret: process.env.KIS_APPSECRET, tr_id: "FHKST01010900", custtype: "P" } });
    const j = await r.json();
    out[code] = j.rt_cd === "0" && Array.isArray(j.output)
      ? j.output.filter(x => x.stck_bsop_date && String(x.prsn_ntby_qty).trim() !== "" && String(x.frgn_ntby_qty).trim() !== "")
          .map(x => ({ date: x.stck_bsop_date, prsn: +x.prsn_ntby_qty, frgn: +x.frgn_ntby_qty, orgn: +x.orgn_ntby_qty }))
          .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5)
      : { error: j.msg1 || "조회 실패" };
    await new Promise(r => setTimeout(r, 250));
  }
  return out;
}
async function flows() {
  if (!hasKis()) return flowsNaver();
  let k = {};
  try { k = await flowsKis(); } catch (e) { k = {}; }
  // KIS에 오늘 값이 아직 없으면 네이버 값이 더 최신인 종목만 네이버로 바꿔요
  const nv = await flowsNaver();
  const out = { _info: nv._info };
  for (const code of FLOW_CODES) {
    const a = k[code], b = nv[code];
    out[code] = Array.isArray(a) && a.length && !(Array.isArray(b) && newest(b) > newest(a)) ? a : (Array.isArray(b) ? b : (a || b));
  }
  return out;
}

// 코스피200 지수선물 현재가 (KIS). 종목코드(최근월물)는 만기마다 바뀌므로 .env의 KIS_FUT_CODE 로 지정
async function kfut() {
  if (!hasKis() || !process.env.KIS_FUT_CODE) return kfutNaver(); // 키나 종목코드가 없으면 네이버 선물 시세 사용
  const code = process.env.KIS_FUT_CODE;
  const t = await kisToken();
  const r = await fetch(`${KIS}/uapi/domestic-futureoption/v1/quotations/inquire-price?FID_COND_MRKT_DIV_CODE=${process.env.KIS_FUT_DIV || "F"}&FID_INPUT_ISCD=${code}`, {
    headers: { "content-type": "application/json; charset=utf-8", authorization: "Bearer " + t, appkey: process.env.KIS_APPKEY,
      appsecret: process.env.KIS_APPSECRET, tr_id: "FHMIF10000000", custtype: "P" } });
  const j = await r.json();
  if (j.rt_cd !== "0") return { error: j.msg1 || "조회 실패" };
  const o = j.output1 || j.output || {};
  const neg = ["4", "5"].includes(String(o.prdy_vrss_sign));
  const price = +o.futs_prpr;
  if (!isFinite(price) || !price) return { error: "응답에서 현재가를 읽지 못했어요. 종목코드를 확인하세요", fields: Object.keys(o).slice(0, 40) };
  const sg = v => (neg ? -Math.abs(+v) : Math.abs(+v));
  return { code, price, chg: sg(o.futs_prdy_vrss), pct: sg(o.futs_prdy_ctrt), open: +o.futs_oprc, high: +o.futs_hgpr, low: +o.futs_lwpr };
}

// ===== 한국투자증권(KIS) 현재가: 한국 종목·지수는 야후(지연)보다 KIS 값을 우선 사용 =====
const hasKis = () => !!(process.env.KIS_APPKEY && process.env.KIS_APPSECRET);
async function kisGet(p, trId, params) {
  const t = await kisToken();
  const r = await fetch(KIS + p + "?" + new URLSearchParams(params), { headers: { "content-type": "application/json; charset=utf-8",
    authorization: "Bearer " + t, appkey: process.env.KIS_APPKEY, appsecret: process.env.KIS_APPSECRET, tr_id: trId, custtype: "P" } });
  return r.json();
}
const KIS_STOCKS = new Set(["005930", "000660", "009150", "005380"]);
const KIS_INDEX = { KOSPI: "0001", K200F: "2001" };
const signedChg = (mag, sign) => (["4", "5"].includes(String(sign)) ? -Math.abs(+mag) : Math.abs(+mag)); // 4 하한 · 5 하락
async function kisQuote(id) {
  if (KIS_STOCKS.has(id)) {
    const j = await kisGet("/uapi/domestic-stock/v1/quotations/inquire-price", "FHKST01010100", { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: id });
    if (j.rt_cd !== "0") throw new Error(j.msg1 || "KIS 오류");
    const o = j.output || {}, price = +o.stck_prpr;
    if (!price) throw new Error("현재가를 읽지 못했어요");
    const sdpr = +o.stck_sdpr;
    return { price, prev: sdpr > 0 ? sdpr : price - signedChg(o.prdy_vrss, o.prdy_vrss_sign) };
  }
  const j = await kisGet("/uapi/domestic-stock/v1/quotations/inquire-index-price", "FHPUP02100000", { FID_COND_MRKT_DIV_CODE: "U", FID_INPUT_ISCD: KIS_INDEX[id] });
  if (j.rt_cd !== "0") throw new Error(j.msg1 || "KIS 오류");
  const o = j.output || {}, price = +o.bstp_nmix_prpr;
  if (!price) throw new Error("현재지수를 읽지 못했어요");
  const vrss = o.bstp_nmix_prdy_vrss;
  const prev = vrss != null && vrss !== "" ? price - signedChg(vrss, o.prdy_vrss_sign) : price / (1 + signedChg(o.bstp_nmix_prdy_ctrt, o.prdy_vrss_sign) / 100);
  return { price, prev };
}

// ===== 시장 전체 투자자별 순매수 (코스피/코스닥, 개인·외국인·기관계 + 기타법인 계산값) =====
// KIS 응답에는 기타법인 항목이 없어서, 네 주체의 순매수 합이 0에 가깝다는 점을 이용해 기타법인 = -(개인+외국인+기관계)로 계산합니다.
async function mflowsKis() {
  if (!hasKis()) return {};
  const out = {};
  for (const [name, a, b] of [["KOSPI", "KSP", "0001"], ["KOSDAQ", "KSQ", "1001"]]) {
    let last = "";
    for (const [i1, i2] of [[a, b], [b, a]]) { // 파라미터 해석이 자료마다 달라 두 방식을 모두 시도
      try {
        const j = await kisGet("/uapi/domestic-stock/v1/quotations/inquire-investor-time-by-market", "FHPTJ04030000", { FID_INPUT_ISCD: i1, FID_INPUT_ISCD_2: i2 });
        const o = Array.isArray(j.output) ? j.output[0] : j.output;
        if (j.rt_cd === "0" && o && o.prsn_ntby_tr_pbmn != null && o.prsn_ntby_tr_pbmn !== "") {
          const f = k => +o[k] / 100; // KIS 거래대금 단위(백만원) → 억원
          const prsn = f("prsn_ntby_tr_pbmn"), frgn = f("frgn_ntby_tr_pbmn"), orgn = f("orgn_ntby_tr_pbmn");
          out[name] = { prsn, frgn, orgn, etc: -(prsn + frgn + orgn), src: "KIS" };
          break;
        }
        last = j.msg1 || "응답에 순매수 금액이 없어요 (필드: " + Object.keys(o || {}).slice(0, 12).join(", ") + ")";
      } catch (e) { last = String(e.message || e).slice(0, 120); }
      await new Promise(r => setTimeout(r, 250));
    }
    if (!out[name]) out[name] = { error: last };
    await new Promise(r => setTimeout(r, 250));
  }
  return out;
}

// ===== KIS 키가 없거나 실패할 때 쓰는 네이버 증권(모바일) 대체 소스 =====
// 개인용 비공식 주소라서 구조가 바뀌면 읽지 못할 수 있어요. 그땐 화면에 원인(받은 항목 이름)이 표시됩니다.
async function naverJson(p) {
  const r = await fetch("https://m.stock.naver.com" + p, { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
const nnum = v => { const n = parseFloat(String(v == null ? "" : v).replace(/[,+\s]/g, "").replace(/[−–]/g, "-")); return isFinite(n) ? n : NaN; };

async function mflowsNaver() {
  const out = {};
  for (const [name, code] of [["KOSPI", "KOSPI"], ["KOSDAQ", "KOSDAQ"]]) {
    try {
      const j = await naverJson("/api/index/" + code + "/integration");
      const t = j.dealTrendInfo;
      if (!t) throw new Error("dealTrendInfo 없음 (받은 항목: " + Object.keys(j).slice(0, 10).join(", ") + ")");
      const prsn = nnum(t.personalValue), frgn = nnum(t.foreignValue), orgn = nnum(t.institutionalValue);
      if (![prsn, frgn, orgn].every(isFinite)) throw new Error("값을 읽지 못했어요 " + JSON.stringify(t).slice(0, 100));
      out[name] = { prsn, frgn, orgn, etc: -(prsn + frgn + orgn), src: "Naver" };
    } catch (e) { out[name] = { error: String(e.message || e).slice(0, 160) }; }
  }
  return out;
}
async function mflows() {
  const out = hasKis() ? await mflowsKis() : {};
  const need = ["KOSPI", "KOSDAQ"].filter(m => !out[m] || out[m].error);
  if (need.length) {
    const nv = await mflowsNaver();
    for (const m of need) {
      const kerr = hasKis() ? "KIS: " + ((out[m] && out[m].error) || "실패") + " / " : "";
      out[m] = nv[m] && !nv[m].error ? nv[m] : { error: kerr + "네이버: " + (nv[m] && nv[m].error) };
    }
  }
  return out;
}
// 응답 구조가 달라도 찾을 수 있게, 안쪽을 훑어서 bizdate + 순매수 필드가 있는 배열을 모두 모아요
function findDealRows(o, acc = [], depth = 0) {
  if (!o || typeof o !== "object" || depth > 6) return acc;
  if (Array.isArray(o)) {
    for (const x of o) {
      if (x && typeof x === "object" && !Array.isArray(x) && (x.bizdate || x.date) && ("foreignerPureBuyQuant" in x || "organPureBuyQuant" in x)) acc.push(x);
      else findDealRows(x, acc, depth + 1);
    }
  } else for (const k of Object.keys(o)) findDealRows(o[k], acc, depth + 1);
  return acc;
}
async function flowsNaver() {
  const out = {}, info = {};
  const conv = x => ({ date: String(x.bizdate || x.date || "").replace(/-/g, ""), prsn: nnum(x.individualPureBuyQuant), frgn: nnum(x.foreignerPureBuyQuant), orgn: nnum(x.organPureBuyQuant) });
  const md = d => d ? d.slice(4, 6) + "/" + d.slice(6, 8) : "없음";
  for (const code of FLOW_CODES) {
    const rows = [], inf = {};
    for (const [label, p] of [["종합", "/api/stock/" + code + "/integration"], ["일자별", "/api/stock/" + code + "/trend"]]) {
      try {
        const found = findDealRows(await naverJson(p)).map(conv).filter(r => r.date && isFinite(r.frgn) && isFinite(r.orgn));
        rows.push(...found);
        inf[label] = found.length ? md(found.map(r => r.date).sort().pop()) : "값 없음";
      } catch (e) { inf[label] = "오류(" + String(e.message || e).slice(0, 30) + ")"; }
    }
    const seen = new Set(), list = rows.filter(r => !seen.has(r.date) && seen.add(r.date))
      .map(r => ({ ...r, prsn: isFinite(r.prsn) ? r.prsn : -(r.frgn + r.orgn) }))
      .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);
    out[code] = list.length ? list : { error: "네이버: 수급 데이터를 읽지 못했어요 (" + Object.entries(inf).map(([k, v]) => k + " " + v).join(" / ") + ")" };
    info[code] = inf;
  }
  out._info = info;
  return out;
}
async function kfutNaver() {
  try {
    const j = await naverJson("/api/index/FUT/basic");
    const price = nnum(j.closePrice);
    if (!isFinite(price)) return { error: "네이버 선물 응답을 읽지 못했어요 (받은 항목: " + Object.keys(j).slice(0, 12).join(", ") + ")" };
    const pct0 = nnum(j.fluctuationsRatio), chg0 = nnum(j.compareToPreviousClosePrice), cp = j.compareToPreviousPrice || {};
    const down = /FALL|DOWN/i.test(String(cp.name || cp.code || "")) || pct0 < 0 || chg0 < 0;
    const sg = v => (isFinite(v) ? (down ? -Math.abs(v) : Math.abs(v)) : 0);
    return { code: "FUT (네이버)", price, chg: sg(chg0), pct: sg(pct0), open: nnum(j.openPrice), high: nnum(j.highPrice), low: nnum(j.lowPrice) };
  } catch (e) { return { error: "네이버 선물: " + String(e.message || e).slice(0, 120) }; }
}

// ===== 해외 거래소 무기한 선물 (Binance → 없으면 Bybit) =====
const PERP = {
  "005930": ["SAMSUNGUSDT", /^SAMSUNGUSDT$/i],
  "000660": ["SKHYNIXUSDT", /^SKHYNIX/i],
  "005380": ["HYUNDAIUSDT", /^HYUNDAI/i],
  "009150": [null, /^(SEMCO|SAMSUNGEM|SAMSUNGELEC|SAMSUNGELMECH)/i], // 삼성전기: 바이낸스 상품 목록에서 이름으로 자동 검색
  EWY: ["EWYUSDT", /^EWY/i],
  SOXX: ["SOXXUSDT", /^SOXXUSDT$/i] // 반도체 ETF(iShares) 무기한 선물
};
// 바이낸스는 요청이 너무 많으면 IP를 잠깐 차단해요. 그래서 "전체 시세를 한 번에" 받아서 3초 동안 재사용하고,
// 차단되면 풀릴 때까지 기다렸다가 다시 시도해요 (그동안은 Bybit 값).
let bnBanUntil = 0;
async function binanceAll() {
  const r = await fetch("https://fapi.binance.com/fapi/v1/ticker/24hr", UA);
  const txt = await r.text();
  let j; try { j = JSON.parse(txt); } catch (e) { j = null; }
  if (!r.ok || !Array.isArray(j)) {
    const msg = (j && j.msg) || txt.slice(0, 100) || ("HTTP " + r.status);
    const m = /banned until (\d+)/.exec(msg);
    if (m) bnBanUntil = +m[1]; else if (r.status === 418 || r.status === 429) bnBanUntil = Date.now() + 120000;
    if (r.status === 451) throw new Error("이 서버 위치(나라)에서는 바이낸스 접속이 막혀 있어요");
    throw new Error(msg);
  }
  return j;
}
async function perps() {
  const items = {}, errors = [];
  let all = [], tick = null;
  if (Date.now() < bnBanUntil) {
    errors.push("바이낸스가 이 서버 IP를 잠시 차단했어요. " + Math.ceil((bnBanUntil - Date.now()) / 60000) + "분 뒤 자동으로 다시 시도해요 (그동안은 Bybit 값)");
  } else {
    try { tick = await cached("bn-all", 3000, binanceAll); } catch (e) { errors.push("Binance: " + String(e.message || e).slice(0, 140)); }
  }
  if (tick) {
    all = tick.filter(x => /USDT$/.test(x.symbol)).map(x => x.symbol);
    for (const [id, [sym, re]] of Object.entries(PERP)) {
      const name = sym || all.find(x => re.test(x));
      const t = name && tick.find(x => x.symbol === name);
      if (t && +t.lastPrice > 0) items[id] = { src: "Binance", symbol: name, price: +t.lastPrice, pct: +t.priceChangePercent };
    }
  }
  const missing = Object.keys(PERP).filter(id => !items[id]);
  if (missing.length) {
    try {
      const j = await cached("bybit-all", 3000, async () => (await fetch("https://api.bybit.com/v5/market/tickers?category=linear", UA)).json());
      const list = (j.result && j.result.list) || [];
      if (!list.length) errors.push("Bybit: " + (j.retMsg || "응답 없음"));
      for (const id of missing) {
        const t = list.find(x => PERP[id][1].test(x.symbol) && /USDT$/.test(x.symbol));
        if (t) items[id] = { src: "Bybit", symbol: t.symbol, price: +t.lastPrice, pct: +t.price24hPcnt * 100 };
      }
    } catch (e) { errors.push("Bybit: " + String(e.message || e).slice(0, 80)); }
  }
  const candidates = all.filter(x => /SAMSUNG|SEMCO|KORU|KOSPI|KOREA/i.test(x));
  return { items, errors, candidates };
}

// ===== 차트 데이터 (야후 파이낸스 분봉) =====
const CHART_MAP = { KOSPI: "^KS11", K200: "^KS200", K200F: "^KS200", KOSDAQ: "^KQ11",
  "005930": "005930.KS", "000660": "000660.KS", "005380": "005380.KS", "009150": "009150.KS",
  NQ: "NQ=F", ES: "ES=F", SOX: "^SOX", EWY: "EWY", SOXX: "SOXX", WTI: "CL=F", USDKRW: "KRW=X", US10Y: "^TNX", VIX: "^VIX", DXY: "DX-Y.NYB" };
const PREPOST = new Set(["EWY", "SOXX"]); // 미국 ETF는 프리마켓·애프터마켓까지 포함
async function chartData(id, range) {
  const [interval, rng] = range === "5d" ? ["15m", "5d"] : ["5m", "1d"];
  const pp = PREPOST.has(id) ? "&includePrePost=true" : "";
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(CHART_MAP[id])}?interval=${interval}&range=${rng}${pp}`, UA);
  const c = (await r.json()).chart.result[0], q = c.indicators.quote[0], bars = [];
  (c.timestamp || []).forEach((t, i) => {
    if ([q.open[i], q.high[i], q.low[i], q.close[i]].every(v => v != null)) bars.push({ t, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
  });
  const m = c.meta;
  return { id, interval, price: pp && bars.length ? bars[bars.length - 1].c : m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose, bars };
}

const cache = {};
async function cached(key, ttl, fn) {
  const c = cache[key];
  if (c && Date.now() - c.t < ttl) return c.v;
  const v = await fn(); cache[key] = { t: Date.now(), v }; return v;
}

async function quotes() {
  const ids = Object.keys(MAP);
  const res = await Promise.allSettled(ids.map(id => fetchQuote(MAP[id])));
  const out = {};
  res.forEach((r, i) => { out[ids[i]] = r.status === "fulfilled" ? { ...r.value, src: "Yahoo" } : null; });
  if (hasKis()) { // 한국 종목·지수는 KIS 값으로 덮어쓰기 (실패하면 야후 값 유지)
    const kids = [...KIS_STOCKS, ...Object.keys(KIS_INDEX)], errs = {};
    const kr = await Promise.allSettled(kids.map(kisQuote));
    kr.forEach((r, i) => {
      const id = kids[i];
      if (r.status !== "fulfilled") { errs[id] = String(r.reason && r.reason.message || r.reason).slice(0, 60); return; }
      const base = out[id] || { hist: [], state: undefined, ts: Date.now() / 1000 };
      const h = base.hist.length ? [...base.hist.slice(-59), r.value.price] : [r.value.price, r.value.price, r.value.price];
      out[id] = { ...base, price: r.value.price, prev: r.value.prev, hist: h, src: "KIS" };
    });
    if (Object.keys(errs).length) out._kisErrors = errs;
  }
  return out;
}

const decode = s => s.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, "")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
const CATS = [["반도체", /반도체|하이닉스|삼성전자|HBM|엔비디아|TSMC/], ["금리/매크로", /금리|연준|Fed|FOMC|물가|환율|달러|국채|한은/],
  ["지정학", /전쟁|이란|러시아|우크라|중동|휴전|관세|트럼프/], ["수급", /외국인|기관|순매수|순매도|수급|공매도/]];
const cat = t => (CATS.find(([, re]) => re.test(t)) || ["시황"])[0];
const ago = d => { const m = Math.max(0, Math.round((Date.now() - new Date(d)) / 60000));
  return m < 1 ? "방금 전" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`; };

async function rssItems(url, srcName) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "ko-KR,ko;q=0.9" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const xml = await r.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => {
    const g = tag => (m[1].match(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">")) || [])[1] || "";
    const title = decode(g("title")), src = decode(g("source")) || srcName;
    const headline = src && title.endsWith(" - " + src) ? title.slice(0, -(src.length + 3)) : title;
    return { category: cat(headline), headline, impact: "출처: " + src, date: g("pubDate"), url: decode(g("link")) || decode(g("guid")) };
  }).filter(x => x.headline && x.url);
  if (!items.length) throw new Error("기사가 없어요 (" + xml.slice(0, 40).replace(/\s+/g, " ") + ")");
  return items;
}
// 뉴스: 네이버 API(키가 있을 때) → 구글 뉴스 → 주요 경제지 RSS 순서로 시도하고, 실패 이유도 화면에 보여줘요
async function news() {
  const errors = [];
  if (process.env.NAVER_ID) {
    try {
      const r = await fetch("https://openapi.naver.com/v1/search/news.json?query=" + encodeURIComponent("코스피 증시") + "&display=8&sort=date",
        { headers: { "X-Naver-Client-Id": process.env.NAVER_ID, "X-Naver-Client-Secret": process.env.NAVER_SECRET } });
      const j = await r.json();
      if (!Array.isArray(j.items) || !j.items.length) throw new Error(j.errorMessage || "응답 없음");
      return { items: j.items.map(i => { const h = decode(i.title); return { category: cat(h), headline: h, impact: decode(i.description).slice(0, 80), time: ago(i.pubDate), url: i.originallink || i.link }; }), errors };
    } catch (e) { errors.push("네이버: " + String(e.message || e).slice(0, 70)); }
  }
  const q = encodeURIComponent("코스피 OR 연준 OR 반도체 OR 환율 OR 유가 when:1d");
  const sources = [
    ["Google News", "https://news.google.com/rss/search?q=" + q + "&hl=ko&gl=KR&ceid=KR:ko"],
    ["Google 경제", "https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=ko&gl=KR&ceid=KR:ko"],
    ["연합뉴스", "https://www.yna.co.kr/rss/economy.xml"],
    ["한국경제", "https://www.hankyung.com/feed/economy"],
    ["매일경제", "https://www.mk.co.kr/rss/30100041/"],
  ];
  for (const [name, url] of sources) {
    try {
      const items = (await rssItems(url, name)).sort((a, b) => new Date(b.date) - new Date(a.date));
      return { items: items.slice(0, 8).map(i => ({ ...i, time: ago(i.date) })), errors };
    } catch (e) { errors.push(name + ": " + String(e.message || e).slice(0, 70)); }
  }
  return { items: [], errors };
}

// ===== 경제 일정 (Forex Factory 무료 주간 일정 JSON) =====
async function calendar() {
  const events = [], errors = [];
  for (const w of ["thisweek", "nextweek"]) {
    try {
      const r = await fetch("https://nfs.faireconomy.media/ff_calendar_" + w + ".json", UA);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (!Array.isArray(j)) throw new Error("형식이 달라요");
      for (const e of j) events.push({ title: String(e.title || ""), country: String(e.country || ""), ts: Date.parse(e.date), impact: String(e.impact || ""), forecast: String(e.forecast || ""), previous: String(e.previous || "") });
    } catch (e) { errors.push(w + ": " + String(e.message || e).slice(0, 60)); }
  }
  const from = Date.now() - 12 * 3600000;
  const list = events.filter(e => isFinite(e.ts) && e.ts > from && /^(High|Medium)$/.test(e.impact) && /^(USD|KRW|CNY|JPY|EUR)$/.test(e.country)).sort((a, b) => a.ts - b.ts);
  return { events: list, errors };
}

// ===== 모의투자 시뮬레이터용 일봉 (야후 파이낸스) =====
const SIM_STOCKS = { "005930": "005930.KS", "000660": "000660.KS", "009150": "009150.KS", "005380": "005380.KS" };
async function dailyBars(sym, p1, p2) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&period1=${p1}&period2=${p2}`, UA);
  const c = (await r.json()).chart.result[0], q = c.indicators.quote[0], off = c.meta.gmtoffset || 0, out = [];
  (c.timestamp || []).forEach((t, i) => {
    if ([q.open[i], q.close[i]].every(v => v != null)) out.push({ d: new Date((t + off) * 1000).toISOString().slice(0, 10), o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
  });
  return out;
}
async function simData(code, days) {
  const now = Math.floor(Date.now() / 1000), p2 = now + 86400, p1 = now - (days + 14) * 86400;
  const [stock, EWY, NQ, SOX] = await Promise.all([dailyBars(SIM_STOCKS[code], p1, p2), dailyBars("EWY", p1, p2), dailyBars("NQ=F", p1, p2), dailyBars("^SOX", p1, p2)]);
  return { stock, hint: { EWY, NQ, SOX } };
}

// ===== 폰 홈 화면에 앱처럼 추가(PWA) =====
const ICON192 = Buffer.from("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", "base64");
const ICON512 = Buffer.from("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", "base64");
const MANIFEST = JSON.stringify({ name: "시초라이브", short_name: "시초라이브", description: "한국 투자자를 위한 야간·선물 시세", start_url: "/", scope: "/", display: "standalone",
  background_color: "#0B1220", theme_color: "#0B1220", lang: "ko",
  icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }] });
const SW = "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',()=>{});";

// ===== 경제 캘린더 (한국 포함) =====
// FMP_KEY 가 있으면 Financial Modeling Prep 에서 한국·미국·중국·일본·유럽 일정(결과/예측/이전)을 받고,
// 없거나 실패하면 Forex Factory 무료 일정(한국 없음, 결과 없음)으로 대신해요.
const EC_COUNTRIES = new Set(["US", "KR"]); // 한국·미국만
const FF_CCY = { USD: "US" };
// 공식 발표 일정(직접 입력): 국가데이터처 「2026년 12월 보도계획」, 한국은행 금통위 일정(2027.1.14), 미국 BLS·BEA·연준 12월 일정.
// [한국시간 "YYYY-MM-DDTHH:MM", 나라, 제목, 별(1~3), 결과, 예측, 이전, 시각미정(true면 시각은 정렬용)]
// 한국 일정이 데이터 제공처(FMP)에 없을 때, 미국 일정이 Forex Factory에 없을 때만 대신 쓰여요. 일정이 바뀌거나 새 달이 되면 여기에 추가하세요.
const STATIC_EVENTS = [
  ["2026-12-02T08:00", "KR", "11월 소비자물가동향 (전년동월)", 3, "2.7%", "", ""],
  ["2026-12-09T08:00", "KR", "3분기 국민소득(잠정) · 한국은행", 3, "", "", ""],
  ["2026-12-16T08:00", "KR", "11월 고용동향", 3, "", "", ""],
  ["2026-12-22T09:00", "KR", "11월 생산자물가(잠정) · 한국은행", 2, "", "", "", true],
  ["2026-12-24T09:00", "KR", "12월 소비자동향조사 · 한국은행", 2, "", "", "", true],
  ["2026-12-29T09:00", "KR", "12월 기업경기조사·경제심리지수 · 한국은행", 2, "", "", "", true],
  ["2026-12-29T12:00", "KR", "3분기 실질 지역내총생산(잠정)", 1, "", "", ""],
  ["2026-12-30T08:00", "KR", "11월 산업활동동향", 2, "", "", ""],
  ["2026-12-31T08:00", "KR", "12월 및 연간 소비자물가동향", 3, "", "", ""],
  ["2027-01-14T10:00", "KR", "한국은행 기준금리 결정 (금통위)", 3, "", "", "3.25%", true],
  ["2026-12-04T00:00", "US", "ISM 비제조업 PMI (11월)", 3, "", "54.5", "54.5"],
  ["2026-12-04T00:00", "US", "ISM 비제조업 물가지수 (11월)", 3, "", "", "73.0"],
  ["2026-12-04T00:00", "US", "ISM 비제조업 고용지수 (11월)", 2, "", "", "51.4"],
  ["2026-12-04T22:30", "US", "비농업 고용 (11월)", 3, "", "", ""],
  ["2026-12-04T22:30", "US", "실업률 (11월)", 3, "", "", ""],
  ["2026-12-10T04:00", "US", "FOMC 금리 결정 (12월 8~9일 회의)", 3, "", "", "3.75~4.00%"],
  ["2026-12-10T22:30", "US", "소비자물가(CPI) (11월)", 3, "", "", ""],
  ["2026-12-15T22:30", "US", "생산자물가(PPI) (11월)", 2, "", "", ""],
  ["2026-12-16T22:30", "US", "소매판매 (11월)", 3, "", "", ""],
  ["2026-12-23T22:30", "US", "GDP 3분기 확정치", 3, "", "", ""],
  ["2026-12-23T22:30", "US", "PCE 물가 (11월)", 3, "", "", ""],
];
function withStatic(events) {
  const have = c => events.some(e => e.country === c), used = [];
  const add = STATIC_EVENTS.filter(([, c]) => { if (have(c)) return false; if (!used.includes(c)) used.push(c); return true; })
    .map(([t, country, title, stars, actual, forecast, previous, tbd]) => ({ ts: Date.parse(t + ":00+09:00"), country, title, stars, actual, forecast, previous, tbd: !!tbd }));
  return { events: events.concat(add), staticFor: used };
}
const ecVal = x => (x === null || x === undefined || x === "") ? "" : String(x);
// TradingView 경제 캘린더 (실제치·예상치·이전치 모두 있고 한국도 있어요. 비공식 주소라 막히면 아래 Forex Factory로 넘어가요)
function tvNum(v, e) {
  if (v === null || v === undefined || v === "") return "";
  const n = Number(v); if (!isFinite(n)) return String(v);
  const unit = e.unit && !/^[A-Za-z]{3}$/.test(e.unit) ? String(e.unit) : "";
  return String(Math.round(n * 1000) / 1000) + (e.scale || "") + unit;
}
async function econTV() {
  const url = "https://economic-calendar.tradingview.com/events?from=" + new Date(Date.now() - 3 * 86400000).toISOString() + "&to=" + new Date(Date.now() + 16 * 86400000).toISOString() + "&countries=KR%2CUS";
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Origin: "https://www.tradingview.com", Referer: "https://www.tradingview.com/", Accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  if (!j || !Array.isArray(j.result)) throw new Error("응답 형식이 달라요");
  return j.result.filter(e => EC_COUNTRIES.has(e.country) && e.title && isFinite(Date.parse(e.date))).map(e => ({
    ts: Date.parse(e.date), country: e.country, title: String(e.title) + (e.period ? " (" + e.period + ")" : ""),
    stars: e.importance >= 1 ? 3 : e.importance === 0 ? 2 : 1, actual: tvNum(e.actual, e), forecast: tvNum(e.forecast, e), previous: tvNum(e.previous, e) }));
}
// Forex Factory 무료 일정: 너무 자주 받으면 429(제한)가 걸려서, 30분에 한 번만 받고 마지막 성공 값을 계속 써요
const ffState = { at: 0, events: [], err: "" };
async function econFF(errors) {
  if (Date.now() - ffState.at > 1800000) {
    ffState.at = Date.now(); const events = []; let err = "";
    for (const w of ["thisweek", "nextweek"]) {
      try {
        const r = await fetch("https://nfs.faireconomy.media/ff_calendar_" + w + ".json", UA);
        if (!r.ok) throw new Error("HTTP " + r.status);
        const j = await r.json();
        if (!Array.isArray(j)) throw new Error("형식이 달라요");
        for (const e of j) { const c = FF_CCY[e.country]; if (!c || !isFinite(Date.parse(e.date))) continue;
          events.push({ ts: Date.parse(e.date), country: c, title: String(e.title || ""), stars: e.impact === "High" ? 3 : e.impact === "Medium" ? 2 : 1, actual: "", forecast: ecVal(e.forecast), previous: ecVal(e.previous) }); }
      } catch (e) { err = "Forex Factory " + w + ": " + String(e.message || e).slice(0, 60); }
    }
    if (events.length) { ffState.events = events; ffState.err = err; } else ffState.err = err || "Forex Factory: 일정이 비어 있어요";
  }
  if (ffState.err) errors.push(ffState.err + (ffState.events.length ? " (마지막으로 받은 값 사용)" : ""));
  return ffState.events;
}
async function econ() {
  const errors = [], key = process.env.FMP_KEY;
  const day = ms => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
  if (key) { // 무료 키를 발급받아 FMP_KEY로 넣으면 가장 먼저 시도해요
    try {
      const url = "https://financialmodelingprep.com/stable/economic-calendar?from=" + day(Date.now() - 2 * 86400000) + "&to=" + day(Date.now() + 15 * 86400000) + "&apikey=" + encodeURIComponent(key);
      const r = await fetch(url, UA), j = await r.json();
      if (!Array.isArray(j)) throw new Error(String((j && (j["Error Message"] || j.message || j.error)) || ("HTTP " + r.status)).slice(0, 120));
      const events = j.map(e => {
        const unit = e.unit ? String(e.unit) : "", f = x => { const s = ecVal(x); return s && unit && !s.endsWith(unit) ? s + unit : s; };
        return { ts: Date.parse(String(e.date).replace(" ", "T") + "Z"), country: String(e.country || "").toUpperCase(), title: String(e.event || ""),
          stars: /^high$/i.test(e.impact) ? 3 : /^medium$/i.test(e.impact) ? 2 : 1, actual: f(e.actual), forecast: f(e.estimate), previous: f(e.previous) };
      }).filter(e => isFinite(e.ts) && EC_COUNTRIES.has(e.country) && e.title);
      if (events.length) return { source: "FMP", ...withStatic(events), errors };
      errors.push("FMP: 일정이 비어 있어요");
    } catch (e) { errors.push("FMP: " + String(e.message || e).slice(0, 120)); }
  }
  let events = [], source = "";
  if (!process.env.NO_TV) {
    try { events = await econTV(); if (events.length) source = "TradingView"; else errors.push("TradingView: 일정이 비어 있어요"); }
    catch (e) { errors.push("TradingView: " + String(e.message || e).slice(0, 80)); }
  }
  for (const c of ["US"]) { // 미국 일정이 비면 Forex Factory로 채워요
    if (!events.some(e => e.country === c)) {
      const ff = await econFF(errors);
      if (ff.length) { events = events.concat(ff); source = source ? source + " + Forex Factory" : "Forex Factory"; }
    }
  }
  return { source: source || "공식 발표 일정(직접 입력)", ...withStatic(events.filter(e => isFinite(e.ts))), errors };
}
// ===== /econ =====

// 인터넷에 올릴 때를 위한 비밀번호: 환경변수 SITE_PASSWORD 를 설정하면 접속 시 비밀번호 창이 떠요 (아이디는 아무거나).
const crypto = require("crypto");
const sha = v => crypto.createHash("sha256").update(String(v)).digest();
function authorized(req) {
  const pw = process.env.SITE_PASSWORD;
  if (!pw) return true; // 설정 안 하면 누구나 접속 (내 컴퓨터에서만 쓸 때)
  const b64 = (req.headers.authorization || "").split(" ")[1] || "";
  const given = Buffer.from(b64, "base64").toString().split(":").slice(1).join(":");
  return crypto.timingSafeEqual(sha(given), sha(pw));
}
http.createServer(async (req, res) => {
  if (!authorized(req)) { res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Private"', "Content-Type": "text/plain; charset=utf-8" }); return res.end("비밀번호가 필요해요"); }
  const send = (code, type, body) => { res.writeHead(code, { "Content-Type": type + "; charset=utf-8" }); res.end(body); };
  try {
    if (req.url.startsWith("/api/chart")) {
      const u = new URL(req.url, "http://localhost"), id = u.searchParams.get("s"), rg = u.searchParams.get("r") === "5d" ? "5d" : "1d";
      if (!CHART_MAP[id]) return send(400, "application/json", JSON.stringify({ error: "알 수 없는 차트 종류" }));
      return send(200, "application/json", JSON.stringify(await cached("c" + id + rg, 3000, () => chartData(id, rg))));
    }
    if (req.url === "/api/quotes") return send(200, "application/json", JSON.stringify(await cached("q", 2500, quotes)));
    if (req.url === "/api/perps") return send(200, "application/json", JSON.stringify(await cached("p", 2000, perps)));
    if (req.url === "/api/kfut") return send(200, "application/json", JSON.stringify(await cached("k", 2000, kfut)));
    if (req.url === "/api/mflows") return send(200, "application/json", JSON.stringify(await cached("mf", 30000, mflows)));
    if (req.url === "/api/flows") return send(200, "application/json", JSON.stringify(await cached("f", 60000, flows)));
    if (req.url === "/api/news") return send(200, "application/json", JSON.stringify(await cached("n", 60000, news)));
    if (req.url === "/manifest.webmanifest") return send(200, "application/manifest+json", MANIFEST);
    if (req.url === "/sw.js") return send(200, "text/javascript", SW);
    if (req.url === "/icon-192.png" || req.url === "/icon-512.png" || req.url === "/apple-touch-icon.png") {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" }); return res.end(req.url === "/icon-192.png" ? ICON192 : ICON512);
    }
    if (req.url.startsWith("/api/sim")) {
      const u = new URL(req.url, "http://localhost"), code = u.searchParams.get("code"), days = Math.min(400, Math.max(7, parseInt(u.searchParams.get("days"), 10) || 30));
      if (!SIM_STOCKS[code]) return send(400, "application/json", JSON.stringify({ error: "알 수 없는 종목" }));
      return send(200, "application/json", JSON.stringify(await cached("sim" + code + days, 300000, () => simData(code, days))));
    }
    if (req.url === "/api/econ") return send(200, "application/json", JSON.stringify(await cached("econ", 300000, econ)));
    if (req.url === "/api/calendar") return send(200, "application/json", JSON.stringify(await cached("cal", 1800000, calendar)));
    send(200, "text/html", fs.readFileSync(path.join(__dirname, "index.html")));
  } catch (e) { send(500, "application/json", JSON.stringify({ error: String(e) })); }
}).listen(PORT, () => console.log("http://localhost:" + PORT));
