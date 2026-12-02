// 오늘장 - 실시간 시세/뉴스 서버 (Node 18+, 의존성 없음)
// 실행: node server.js  →  http://localhost:3000
// (선택) 네이버 뉴스: NAVER_ID=xxx NAVER_SECRET=yyy node server.js
const http = require("http"), fs = require("fs"), path = require("path");
const PORT = process.env.PORT || 3000;
// .env 파일 읽기 (KIS_APPKEY=..., KIS_APPSECRET=...) - 이 파일은 절대 GitHub에 올리지 마세요
try { fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/).forEach(l => { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ""); }); } catch (e) {}
const UA = { headers: { "User-Agent": "Mozilla/5.0" } };

// 카드 id → 야후 파이낸스 심볼 (증권사 API로 바꾸려면 fetchQuote만 교체)
const MAP = { K200F: "^KS200", KOSPI: "^KS11", "005930": "005930.KS", "000660": "000660.KS",
  "009150": "009150.KS", "005380": "005380.KS", "042700": "042700.KS", "066570": "066570.KS", "035420": "035420.KS", US10Y: "^TNX", WTI: "CL=F", USDKRW: "KRW=X",
  EWY: "EWY", NQ: "NQ=F", SOX: "^SOX" };

async function fetchQuote(sym) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1m&range=1d`, UA);
  const c = (await r.json()).chart.result[0], m = c.meta;
  const closes = (c.indicators.quote[0].close || []).filter(v => v != null);
  return { price: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose,
           hist: closes.slice(-60), state: m.marketState, ts: m.regularMarketTime };
}

// ===== 한국투자증권(KIS) 종목별 투자자 수급 (개인용) =====
const KIS = "https://openapi.koreainvestment.com:9443";
const FLOW_CODES = ["005930", "000660", "009150", "005380", "042700", "066570", "035420"];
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
const KIS_STOCKS = new Set(["005930", "000660", "009150", "005380", "042700", "066570", "035420"]);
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
  "042700": ["HANMIUSDT", /^HANMI/i],
  "066570": ["LGELECTRONICSUSDT", /^LGELECTRONICS/i],
  "035420": ["NAVERUSDT", /^NAVER/i],
  EWY: ["EWYUSDT", /^EWY/i]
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
const CHART_MAP = { KOSPI: "^KS11", K200: "^KS200", KOSDAQ: "^KQ11", "005930": "005930.KS", "000660": "000660.KS", "009150": "009150.KS", "005380": "005380.KS", "042700": "042700.KS", "066570": "066570.KS", "035420": "035420.KS" , US10Y: "^TNX", WTI: "CL=F", USDKRW: "KRW=X", EWY: "EWY", NQ: "NQ=F", SOX: "^SOX" };
async function chartData(id, range) {
  const [interval, rng] = range === "5d" ? ["15m", "5d"] : ["5m", "1d"];
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(CHART_MAP[id])}?interval=${interval}&range=${rng}`, UA);
  const c = (await r.json()).chart.result[0], q = c.indicators.quote[0], bars = [];
  (c.timestamp || []).forEach((t, i) => {
    if ([q.open[i], q.high[i], q.low[i], q.close[i]].every(v => v != null)) bars.push({ t, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
  });
  const m = c.meta;
  return { id, interval, price: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose, bars };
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

async function news() {
  if (process.env.NAVER_ID) { // 네이버 검색 API
    const r = await fetch("https://openapi.naver.com/v1/search/news.json?query=" + encodeURIComponent("코스피 증시") + "&display=5&sort=date",
      { headers: { "X-Naver-Client-Id": process.env.NAVER_ID, "X-Naver-Client-Secret": process.env.NAVER_SECRET } });
    return (await r.json()).items.map(i => { const h = decode(i.title);
      return { category: cat(h), headline: h, impact: decode(i.description).slice(0, 80), time: ago(i.pubDate), url: i.originallink || i.link }; });
  }
  // 기본: 구글 뉴스 RSS (키 불필요)
  const q = encodeURIComponent("코스피 OR 연준 OR 반도체 OR 환율 OR 유가 when:1d");
  const xml = await (await fetch(`https://news.google.com/rss/search?q=${q}&hl=ko&gl=KR&ceid=KR:ko`, UA)).text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => {
    const g = tag => (m[1].match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1] || "";
    const title = decode(g("title")), src = decode(g("source"));
    const headline = src && title.endsWith(" - " + src) ? title.slice(0, -(src.length + 3)) : title;
    return { category: cat(headline), headline, impact: "출처: " + (src || "Google News"), date: g("pubDate"), url: decode(g("link")) };
  }).sort((a, b) => new Date(b.date) - new Date(a.date));
  return items.slice(0, 5).map(i => ({ ...i, time: ago(i.date) }));
}

// ===== 모의투자 시뮬레이터용 과거 일봉 (야후 파이낸스) =====
async function dailyBars(sym, from, to) {
  const p1 = Math.floor(new Date(from + "T00:00:00Z") / 1000) - 12 * 86400;
  const p2 = Math.floor(new Date(to + "T00:00:00Z") / 1000) + 2 * 86400;
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&period1=${p1}&period2=${p2}`, UA);
  const c = (await r.json()).chart.result[0], off = (c.meta && c.meta.gmtoffset) || 0, q = c.indicators.quote[0], out = [];
  (c.timestamp || []).forEach((t, i) => {
    if (q.open[i] == null || q.close[i] == null) return;
    out.push({ d: new Date((t + off) * 1000).toISOString().slice(0, 10), o: q.open[i], c: q.close[i] });
  });
  return out;
}
async function simData(id, from, to) {
  const [target, ewy, nq, sox] = await Promise.all([CHART_MAP[id], "EWY", "NQ=F", "^SOX"].map(sym => dailyBars(sym, from, to)));
  return { target, ewy, nq, sox };
}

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
    if (req.url.startsWith("/api/sim")) {
      const u = new URL(req.url, "http://localhost"), id = u.searchParams.get("s"), from = u.searchParams.get("from"), to = u.searchParams.get("to");
      const okd = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      if (!CHART_MAP[id] || !okd(from) || !okd(to) || from >= to) return send(400, "application/json", JSON.stringify({ error: "종목이나 기간이 올바르지 않아요" }));
      if (new Date(to) - new Date(from) > 800 * 86400000) return send(400, "application/json", JSON.stringify({ error: "기간은 최대 약 2년까지 선택할 수 있어요" }));
      return send(200, "application/json", JSON.stringify(await cached("sim" + id + from + to, 600000, () => simData(id, from, to))));
    }
    if (req.url === "/api/quotes") return send(200, "application/json", JSON.stringify(await cached("q", 2500, quotes)));
    if (req.url === "/api/perps") return send(200, "application/json", JSON.stringify(await cached("p", 2000, perps)));
    if (req.url === "/api/kfut") return send(200, "application/json", JSON.stringify(await cached("k", 2000, kfut)));
    if (req.url === "/api/mflows") return send(200, "application/json", JSON.stringify(await cached("mf", 30000, mflows)));
    if (req.url === "/api/flows") return send(200, "application/json", JSON.stringify(await cached("f", 60000, flows)));
    if (req.url === "/api/news") return send(200, "application/json", JSON.stringify(await cached("n", 60000, news)));
    send(200, "text/html", fs.readFileSync(path.join(__dirname, "index.html")));
  } catch (e) { send(500, "application/json", JSON.stringify({ error: String(e) })); }
}).listen(PORT, () => console.log("http://localhost:" + PORT));
