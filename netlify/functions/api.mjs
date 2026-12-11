// 빈자리 시제품 서버 함수
// - Gemini API 키와 Supabase 키는 Netlify 환경변수에만 둔다 (화면 코드에 노출 안 됨)
// - 의견 원문은 저장하지 않는다. AI가 정리한 업종·구역·시간대·이유만 저장한다.

const SCHOOLS = ['dgu', 'uiduk', 'sgj', 'handong', 'postech', 'sunlin', 'pohang'];
const SCHOOL_NAME = { dgu: '동국대 WISE', uiduk: '위덕대', sgj: '신경주대', handong: '한동대', postech: 'POSTECH', sunlin: '선린대', pohang: '포항대' };
const CATS = { pharmacy: '약국', clinic: '의원', study: '스터디카페', conv: '편의점', daily: '생활용품·마트', cafe: '카페', food: '식당', laundry: '빨래방·세탁', fun: 'PC방·노래방', gym: '헬스·요가' };
const KINDS = ['후기', '필요해요', '불편해요'];
const ZONES = ['정문 앞', '기숙사 주변', '원룸촌', '상관없음'];
const CAT_LIST = Object.entries(CATS).map(([k, v]) => `${k}(${v})`).join(', ');

const env = k => (process.env[k] || '').trim();
const MODELS = [env('GEMINI_MODEL') || 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash']
  .filter((v, i, a) => a.indexOf(v) === i);

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

// ---------- 간단한 요청 제한 (함수 인스턴스 안에서만, 최선 노력) ----------
const hits = new Map();
function limited(ip, max = 30) {
  const now = Date.now(), w = hits.get(ip) || [];
  const recent = w.filter(t => now - t < 60000);
  recent.push(now); hits.set(ip, recent);
  return recent.length > max;
}

// ---------- Gemini ----------
// 모델 하나 호출
async function callModel(model, prompt, key, signal) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json', maxOutputTokens: 600 }
    }),
    signal
  });
  if (!r.ok) throw new Error('gemini_' + r.status);
  const d = await r.json();
  const text = (d.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('bad_json');
  return JSON.parse(m[0]);
}

// Gemini가 가끔 느리게 답해서, 첫 모델이 HEDGE_MS 안에 답하지 않거나 실패하면
// 다음 모델에도 같이 물어보고 먼저 온 답을 쓴다. 전체 제한 TOTAL_MS.
const HEDGE_MS = 5000, TOTAL_MS = 20000;
async function gemini(prompt) {
  const key = env('GEMINI_API_KEY');
  if (!key) throw new Error('no_key');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TOTAL_MS);
  const errors = [];
  try {
    return await new Promise((resolve, reject) => {
      let started = 0, finished = 0, done = false, hedge = null;
      const launch = () => {
        if (done || started >= MODELS.length) return;
        const model = MODELS[started++];
        clearTimeout(hedge);
        hedge = setTimeout(launch, HEDGE_MS); // 답이 늦으면 다음 모델도 시작
        callModel(model, prompt, key, ctrl.signal).then(v => {
          if (done) return; done = true; clearTimeout(hedge); resolve(v);
        }).catch(e => {
          errors.push(model + ':' + (e.name === 'AbortError' ? 'timeout' : e.message));
          finished++;
          if (done) return;
          if (started < MODELS.length) launch(); // 실패하면 바로 다음 모델
          else if (finished >= started) { done = true; clearTimeout(hedge); reject(new Error(errors.join(','))); }
        });
      };
      launch();
      ctrl.signal.addEventListener('abort', () => { if (!done) { done = true; clearTimeout(hedge); reject(new Error('timeout ' + errors.join(','))); } });
    });
  } finally {
    clearTimeout(timer);
    ctrl.abort(); // 남은 요청 정리
  }
}

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);

// ---------- Supabase (REST) ----------
function sbHeaders(extra = {}) {
  const k = env('SUPABASE_SERVICE_KEY');
  const h = { apikey: k, 'content-type': 'application/json', ...extra };
  if (k.startsWith('eyJ')) h.authorization = 'Bearer ' + k; // 예전 형식 키
  return h;
}
const sbUrl = p => env('SUPABASE_URL').replace(/\/$/, '') + '/rest/v1/' + p;

let statsCache = null, statsAt = 0;
async function stats() {
  if (statsCache && Date.now() - statsAt < 2500) return statsCache;
  const r = await fetch(sbUrl('opinions?select=school,cat,kind,zone,time_band,reason,created_at&hidden=eq.false&order=created_at.desc&limit=2000'),
    { headers: sbHeaders(), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('db_' + r.status);
  const rows = await r.json();
  const counts = {}, total = {}, recent = {};
  for (const s of SCHOOLS) { counts[s] = {}; total[s] = 0; recent[s] = []; }
  for (const o of rows) {
    if (!counts[o.school]) continue;
    total[o.school]++;
    if (o.cat) counts[o.school][o.cat] = (counts[o.school][o.cat] || 0) + 1;
    if (recent[o.school].length < 5) recent[o.school].push({ cat: o.cat, kind: o.kind, zone: o.zone, time: o.time_band, reason: o.reason, at: o.created_at });
  }
  statsCache = { ok: true, counts, total, recent, at: new Date().toISOString(), rowsFor: rows };
  statsAt = Date.now();
  return statsCache;
}
const publicStats = s => ({ ok: true, counts: s.counts, total: s.total, recent: s.recent, at: s.at });

// ---------- 버스 도착정보 (국토교통부 TAGO) ----------
// 정류장 위치는 하루, 도착 정보는 45초 동안 저장해 두고 다시 쓴다 (개발계정 하루 10,000회 제한)
const SCHOOL_LL = { dgu: [35.864793, 129.191038], uiduk: [36.016108, 129.282592], sgj: [35.829264, 129.16324], handong: [36.102299, 129.389258], postech: [36.010589, 129.321302], sunlin: [36.090782, 129.33315], pohang: [36.086417, 129.4107] }; // 상가정보 분석 기준점 (화면과 같음)
const CITY = { dgu: '37020', uiduk: '37020', sgj: '37020', handong: '37010', postech: '37010', sunlin: '37010', pohang: '37010' }; // 경주 37020, 포항 37010
const TAGO = 'https://apis.data.go.kr/1613000';
const TAGO_MS = 8500; // Netlify 무료 함수는 한 번에 약 10초까지만 돈다
const stopCache = new Map(), arrCache = new Map();

function tagoKey() {
  const k = env('TAGO_API_KEY');
  if (!k) throw new Error('no_tago_key');
  try { return k.includes('%') ? decodeURIComponent(k) : k; } catch { return k; } // Encoding 키를 넣었어도 동작하게
}
// 공공데이터포털은 동시에 열 수 있는 연결 수가 정해져 있어서("가용한 세션이 존재하지 않습니다"),
// 한 번에 최대 TAGO_MAX개만 보내고 나머지는 줄을 세운다. 세션 부족 오류는 잠깐 쉬고 한 번 더 시도한다.
const TAGO_MAX = 3; let tagoActive = 0; const tagoQueue = [];
async function tagoSlot() { if (tagoActive < TAGO_MAX) { tagoActive++; return; } await new Promise(r => tagoQueue.push(r)); tagoActive++; }
function tagoFree() { tagoActive--; const n = tagoQueue.shift(); if (n) n(); }
async function tago(path, params, ms = TAGO_MS) {
  for (let i = 0; ; i++) {
    await tagoSlot();
    try { return await tagoOnce(path, params, ms); }
    catch (e) { if (i === 0 && /세션|_99_/.test(String(e.message))) { await new Promise(r => setTimeout(r, 800)); continue; } throw e; }
    finally { tagoFree(); }
  }
}
async function tagoOnce(path, params, ms) {
  const qs = new URLSearchParams({ serviceKey: tagoKey(), _type: 'json', pageNo: '1', ...params });
  const r = await fetch(`${TAGO}/${path}?${qs}`, { signal: AbortSignal.timeout(ms) });
  const t = await r.text();
  let d; try { d = JSON.parse(t); } catch {
    const m = t.match(/<returnAuthMsg>([^<]+)|<errMsg>([^<]+)|<resultMsg>([^<]+)/);
    throw new Error('tago_' + r.status + (m ? '_' + (m[1] || m[2] || m[3]) : ''));
  }
  const cm = d?.OpenAPI_ServiceResponse?.cmmMsgHeader; // 키 미등록 등 게이트웨이 오류 (JSON 형식)
  if (cm) throw new Error('tago_' + r.status + '_' + (cm.errMsg || cm.returnAuthMsg || 'error'));
  const head = d?.response?.header;
  if (head && head.resultCode && head.resultCode !== '00') throw new Error('tago_' + head.resultCode + '_' + (head.resultMsg || ''));
  const it = d?.response?.body?.items?.item;
  return !it ? [] : Array.isArray(it) ? it : [it];
}
function meters(a, b) {
  const R = 6371000, toR = x => x * Math.PI / 180;
  const dLa = toR(b[0] - a[0]), dLo = toR(b[1] - a[1]);
  const s = Math.sin(dLa / 2) ** 2 + Math.cos(toR(a[0])) * Math.cos(toR(b[0])) * Math.sin(dLo / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}
// 근처 정류장 검색은 반경 500m라서, 기준점과 주변 4곳(약 450m 떨어진 지점)을 같이 검색해 합친다
async function nearStops(school) {
  const c = stopCache.get(school);
  if (c && Date.now() - c.t < 86400000) return c.v;
  const [la, lo] = SCHOOL_LL[school], dLa = 450 / 110950, dLo = 450 / (111320 * Math.cos(la * Math.PI / 180));
  const pts = [[la, lo], [la + dLa, lo], [la - dLa, lo], [la, lo + dLo], [la, lo - dLo]];
  const seen = new Map();
  const res = await Promise.allSettled(pts.map(([a, b]) => tago('BusSttnInfoInqireService/getCrdntPrxmtSttnList', { gpsLati: a.toFixed(6), gpsLong: b.toFixed(6), numOfRows: '50' })));
  if (res.every(r => r.status === 'rejected')) throw res[0].reason;
  for (const r of res) {
    if (r.status !== 'fulfilled') continue;
    for (const s of r.value) {
      if (!s.nodeid || String(s.citycode || CITY[school]) !== CITY[school]) continue;
      if (!seen.has(s.nodeid)) seen.set(s.nodeid, { id: String(s.nodeid), name: clip(s.nodenm, 30), no: clip(s.nodeno, 12), lat: +s.gpslati, lng: +s.gpslong, dist: meters([la, lo], [+s.gpslati, +s.gpslong]) });
    }
  }
  if (!seen.size && res.some(r => r.status === 'rejected')) throw res.find(r => r.status === 'rejected').reason; // 실패를 '정류장 없음'으로 저장하지 않음
  const v = [...seen.values()].filter(s => Number.isFinite(s.dist)).sort((x, y) => x.dist - y.dist);
  stopCache.set(school, { t: Date.now(), v });
  return v;
}
// 학교마다 팀이 확인한 정류장 번호 (지도 표시·길 안내 출발점). 조회에 실패한 학교는 좌표 근처 검색 결과를 쓴다
const PIN_STOPS = { dgu: ['01104', '01105', '01469', '01200', '01470', '01472'], uiduk: ['05355', '05264', '328006', '328008', '05356', '328025'], sgj: ['01016', '01017', '01266', '01262'], handong: ['301140', '399177', '399178'], postech: ['299003', '299016', '299017', '299002', '299183', '286050'], sunlin: ['301238', '301226', '301817', '301818'], pohang: ['301147', '316044', '316111', '316112', '399223', '399224'] };
const pinCache = new Map();
async function schoolStops(school) {
  const nos = PIN_STOPS[school];
  if (!nos) return nearStops(school);
  const c = pinCache.get(school);
  if (c && Date.now() - c.t < 86400000) return c.v;
  const [la, lo] = SCHOOL_LL[school];
  const res = await Promise.allSettled(nos.map(no => tago('BusSttnInfoInqireService/getSttnNoList', { cityCode: CITY[school], nodeNo: no, numOfRows: '10' })));
  const v = [];
  res.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    const s = r.value.find(x => String(x.nodeno).padStart(5, '0') === nos[i]) || null;
    if (s && s.nodeid) v.push({ id: String(s.nodeid), name: clip(s.nodenm, 30), no: nos[i], lat: +s.gpslati, lng: +s.gpslong, dist: meters([la, lo], [+s.gpslati, +s.gpslong]) });
  });
  if (!v.length) { console.log('pin_fail', school, res.map(r => r.status === 'rejected' ? String(r.reason?.message || r.reason) : 'empty').join('|')); return nearStops(school); }
  pinCache.set(school, { t: Date.now(), v });
  return v;
}
async function arrivals(school, stop) {
  const key = school + ':' + stop.id, c = arrCache.get(key);
  if (c && Date.now() - c.t < 45000) return c.v;
  const items = await tago('ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList', { cityCode: CITY[school], nodeId: stop.id, numOfRows: '60' });
  const best = new Map(); // 노선마다 가장 빨리 오는 버스 하나
  for (const a of items) {
    const sec = Number(a.arrtime), route = clip(a.routeno, 12);
    if (!route || !Number.isFinite(sec)) continue;
    const prev = best.get(route);
    if (!prev || sec < prev.sec) best.set(route, { route, sec, left: Number(a.arrprevstationcnt) || null, type: clip(a.routetp, 10), rid: clip(a.routeid, 30) });
  }
  const v = [...best.values()].sort((x, y) => x.sec - y.sec).slice(0, 5).map(x => ({ route: x.route, min: Math.max(0, Math.ceil(x.sec / 60)), left: x.left, type: x.type, rid: x.rid }));
  arrCache.set(key, { t: Date.now(), v });
  return v;
}

// ---------- 버스노선정보: 기점·종점, 첫차·막차, 배차간격 (하루 동안 저장) ----------
// 노선정보 API를 활용신청하지 않았거나 오류가 나면 이 부분만 빠지고 나머지는 그대로 보인다
const routeCache = new Map(), passCache = new Map();
let routeOffUntil = 0;
const hhmm = v => { const s = String(v ?? '').replace(/\D/g, ''); if (!s) return ''; const p = s.padStart(4, '0').slice(-4); return p.slice(0, 2) + ':' + p.slice(2); };
const mins = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
async function routeInfo(school, rid) {
  if (!rid || Date.now() < routeOffUntil) return null;
  const key = CITY[school] + ':' + rid, c = routeCache.get(key);
  if (c && Date.now() - c.t < 86400000) return c.v;
  try {
    const it = (await tago('BusRouteInfoInqireService/getRouteInfoIem', { cityCode: CITY[school], routeId: rid }))[0];
    const v = it ? { from: clip(it.startnodenm, 20), to: clip(it.endnodenm, 20), first: hhmm(it.startvehicletime), last: hhmm(it.endvehicletime),
      gap: { wd: mins(it.intervaltime), sat: mins(it.intervalsattime), sun: mins(it.intervalsuntime) } } : null;
    if (v) routeCache.set(key, { t: Date.now(), v });
    else console.log('route_empty', rid);
    return v;
  } catch (e) {
    console.log('route_fail', String(e.message || e));
    if (/SERVICE_KEY|ACCESS|PERMISSION|_20_|_30_/i.test(String(e.message))) routeOffUntil = Date.now() + 600000; // 미신청이면 10분간 시도 안 함
    return null;
  }
}
// 도착 예정 버스가 없을 때: 이 정류장을 지나는 노선과 막차 시각
async function passingRoutes(school, stop) {
  const key = school + ':' + stop.id, c = passCache.get(key);
  if (c && Date.now() - c.t < 86400000) return c.v;
  const items = await tago('BusSttnInfoInqireService/getSttnThrghRouteList', { cityCode: CITY[school], nodeid: stop.id, numOfRows: '60' });
  const seen = new Map();
  for (const r of items) { const route = clip(r.routeno, 12); if (route && !seen.has(route)) seen.set(route, { route, rid: clip(r.routeid, 30), type: clip(r.routetp, 10) }); }
  const v = [...seen.values()].slice(0, 30);
  passCache.set(key, { t: Date.now(), v });
  return v;
}
const publicRoute = (x, info) => ({ route: x.route, min: x.min, left: x.left, type: x.type, info });

async function doBus(school) {
  if (!SCHOOL_LL[school]) return json({ error: 'invalid' }, 400);
  const t0 = Date.now();
  const all = await schoolStops(school), stops = all.slice(0, 2);
  const out = await Promise.all(stops.map(async s => {
    let arr = [], err = null, routes = [];
    try { arr = await arrivals(school, s); } catch (e) { err = String(e.message || e); }
    arr = await Promise.all(arr.map(async a => publicRoute(a, await routeInfo(school, a.rid))));
    if (!err && !arr.length) {
      try { routes = await Promise.all((await passingRoutes(school, s)).slice(0, 6).map(async r => publicRoute(r, await routeInfo(school, r.rid)))); }
      catch (e) { console.log('pass_fail', String(e.message || e)); }
    }
    return { name: s.name, no: s.no, dist: s.dist, lat: s.lat, lng: s.lng, arrivals: arr, routes, error: err };
  }));
  if (!stops.length) console.log('bus_no_stops', school);
  const more = all.slice(2).map(s => ({ id: s.id, name: s.name, no: s.no, dist: s.dist, lat: s.lat, lng: s.lng, arrivals: null })); // 지도에만 표시, 누르면 따로 조회
  return json({ ok: true, stops: out.map((o, i) => ({ id: stops[i].id, ...o })).concat(more), at: new Date().toISOString(), source: '국토교통부 TAGO', ms: Date.now() - t0 });
}

// ---------- 클릭한 곳까지 버스 (환승 없는 직행만) ----------
// 학교 근처 정류장을 지나는 노선 가운데, 목적지 근처 정류장을 그 뒤 순서로 지나는 노선을 찾는다.
// TAGO에는 길찾기 기능이 없어서 정류장 순서로만 판단한다. 소요 시간은 계산하지 않는다.
const rsCache = new Map(), destCache = new Map();
async function routeStops(school, rid, ms) {
  const key = CITY[school] + ':' + rid, c = rsCache.get(key);
  if (c && Date.now() - c.t < 86400000) return c.v;
  const items = await tago('BusRouteInfoInqireService/getRouteAcctoThrghSttnList', { cityCode: CITY[school], routeId: rid, numOfRows: '400' }, ms);
  const v = items.map(s => ({ id: String(s.nodeid), name: clip(s.nodenm, 30), ord: Number(s.nodeord), lat: +s.gpslati, lng: +s.gpslong }))
    .filter(s => s.id && Number.isFinite(s.ord)).sort((a, b) => a.ord - b.ord);
  if (v.length) rsCache.set(key, { t: Date.now(), v });
  return v;
}
async function destStops(school, lat, lng, ms) {
  const key = school + ':' + lat.toFixed(4) + ',' + lng.toFixed(4), c = destCache.get(key);
  if (c && Date.now() - c.t < 86400000) return c.v;
  const items = await tago('BusSttnInfoInqireService/getCrdntPrxmtSttnList', { gpsLati: lat.toFixed(6), gpsLong: lng.toFixed(6), numOfRows: '30' }, ms);
  const v = items.filter(s => s.nodeid && String(s.citycode || CITY[school]) === CITY[school])
    .map(s => ({ id: String(s.nodeid), name: clip(s.nodenm, 30), walk: meters([lat, lng], [+s.gpslati, +s.gpslong]) }))
    .filter(s => s.walk <= 600).sort((a, b) => a.walk - b.walk).slice(0, 8);
  destCache.set(key, { t: Date.now(), v });
  return v;
}
async function schoolRoutes(school, origin, ms) {
  const lists = await Promise.allSettled(origin.map(s => passingRoutes(school, s)));
  const m = new Map();
  for (const r of lists) if (r.status === 'fulfilled') for (const x of r.value) if (x.rid && !m.has(x.rid)) m.set(x.rid, x);
  if (!m.size) for (const s of origin) { try { for (const a of await arrivals(school, s)) if (a.rid && !m.has(a.rid)) m.set(a.rid, a); } catch {} }
  return [...m.values()].slice(0, 12);
}
async function doRoute(school, lat, lng, from) {
  if (!SCHOOL_LL[school] || !Number.isFinite(lat) || !Number.isFinite(lng)) return json({ error: 'invalid' }, 400);
  const home = SCHOOL_LL[school], direct = meters(home, [lat, lng]);
  if (direct > 15000) return json({ error: 'too_far' }, 400);
  const t0 = Date.now();
  let origin = await schoolStops(school);
  if (from) { const f = origin.find(s => s.id === from); if (!f) return json({ error: 'invalid_from' }, 400); origin = [f]; } // 학생이 고른 출발 정류장
  if (direct <= 700 && !from) return json({ ok: true, walkOnly: true, direct, options: [] });
  const [dest, routes] = await Promise.all([destStops(school, lat, lng, 4000), schoolRoutes(school, origin, 4000)]);
  if (!dest.length) return json({ ok: true, direct, options: [], note: 'no_dest_stop' });
  const lists = await Promise.allSettled(routes.map(r => routeStops(school, r.rid, 4000)));
  const oIds = new Map(origin.map(s => [s.id, s])), dIds = new Map(dest.map(s => [s.id, s]));
  const opts = [];
  routes.forEach((r, i) => {
    if (lists[i].status !== 'fulfilled') return;
    const st = lists[i].value; let best = null;
    for (let a = 0; a < st.length; a++) {
      const o = oIds.get(st[a].id); if (!o) continue;
      for (let b = a + 1; b < st.length && b - a <= 45; b++) {
        const d = dIds.get(st[b].id); if (!d) continue;
        const cost = (b - a) * 1.2 + o.dist / 75 + d.walk / 75; // 정류장 수 + 양쪽 걷는 시간(분)을 대략 더한 값
        if (!best || cost < best.cost) best = { cost, a, b, o, d };
        break;
      }
    }
    if (best) opts.push({ r, st, ...best });
  });
  opts.sort((x, y) => x.cost - y.cost);
  const seenNo = new Set(), top = [];
  for (const x of opts) { if (seenNo.has(x.r.route)) continue; seenNo.add(x.r.route); top.push(x); if (top.length >= 3) break; }
  const left = Math.max(1000, 8500 - (Date.now() - t0));
  const out = await Promise.all(top.map(async x => {
    let min = null;
    try { const arr = await Promise.race([arrivals(school, x.o), new Promise((_, j) => setTimeout(() => j(new Error('slow')), Math.min(left, 2500)))]);
      const hit = arr.find(a => a.route === x.r.route); if (hit) min = hit.min; } catch {}
    let info = routeCache.get(CITY[school] + ':' + x.r.rid)?.v || null;
    if (!info) { try { info = await Promise.race([routeInfo(school, x.r.rid), new Promise(r => setTimeout(() => r(null), Math.min(left, 2500)))]); } catch {} }
    return { route: x.r.route, type: x.r.type || '', stops: x.b - x.a, walk: x.d.walk, min, gap: info ? info.gap : null,
      board: { name: x.o.name, dist: x.o.dist, lat: x.o.lat, lng: x.o.lng }, alight: { name: x.d.name, lat: x.st[x.b].lat, lng: x.st[x.b].lng },
      path: x.st.slice(x.a, x.b + 1).map(s => [+s.lat.toFixed(5), +s.lng.toFixed(5)]) };
  }));
  return json({ ok: true, direct, options: out, checked: routes.length, ms: Date.now() - t0 });
}
// 지도 화면을 열 때 미리 불러 두기 (노선별 정류장 목록)
async function warmRoutes(school) {
  const origin = await schoolStops(school);
  const routes = await schoolRoutes(school, origin, 4000);
  const r = await Promise.allSettled(routes.map(x => routeStops(school, x.rid, 4500)));
  return json({ ok: true, routes: routes.length, loaded: r.filter(x => x.status === 'fulfilled' && x.value.length).length });
}

const summaryCache = new Map(); // school -> {n, data}
// AI 요약 말투 다듬기: 프롬프트로 막아도 강한 표현이 섞이면 덜 거창한 말로 바꾼다
function calm(t) {
  return String(t || '')
    .replace(/(이|가)?\s*시급(하다|해요|합니다|함|한)/g, (m, j, e) => (j || '') + ' 필요' + ({ '하다': '하다', '해요': '해요', '합니다': '합니다', '함': '함', '한': '한' })[e])
    .replace(/(이|가)?\s*절실(하다|해요|합니다|함|한)/g, (m, j, e) => (j || '') + ' 필요' + ({ '하다': '하다', '해요': '해요', '합니다': '합니다', '함': '함', '한': '한' })[e])
    .replace(/시급히|절실히|반드시\s*|매우\s*|심각한\s*|심각하게\s*/g, '')
    .replace(/시급|절실/g, '필요').replace(/\s{2,}/g, ' ').trim();
}

// ---------- 작업별 처리 ----------
async function doSearch(b) {
  const q = clip(b.text, 200);
  if (!q) return json({ error: 'empty' }, 400);
  const v = await gemini(`너는 대학생 생활 앱의 검색 해석기다. 학생의 문장을 읽고 JSON 객체 하나로만 답한다.
형식: {"cat":"<업종 키>","conds":["짧은 조건"],"walk":true|false,"when":{"day":"weekday|sat|sun 또는 null","hour":0~23 숫자 또는 null,"now":true|false} 또는 null}
업종 키는 다음 중 하나: ${CAT_LIST}.
conds는 문장 속 조건(증상, 분위기, 가격 등)을 한국어 6자 이내로 최대 3개. 시간 표현은 conds에 넣지 말고 when에 넣는다. walk는 '걸어서','가까운' 같은 말이 있으면 true.
when: '밤 9시'면 hour 21, '저녁'이면 19, '밤'이면 21, '새벽'이면 2, '일요일'이면 day sun, '토요일'이면 sat, 요일 말이 없으면 day weekday, '지금'이면 now true. 시간·요일 말이 전혀 없으면 when은 null.
학생 문장: """${q}"""`);
  const cat = CATS[v.cat] ? v.cat : null;
  let when = null;
  if (v.when && typeof v.when === 'object') {
    const hour = v.when.hour === null || v.when.hour === undefined || v.when.hour === '' ? null : Number(v.when.hour);
    when = { day: ['weekday', 'sat', 'sun'].includes(v.when.day) ? v.when.day : null, hour: Number.isFinite(hour) ? Math.max(0, Math.min(23.5, hour)) : null, now: !!v.when.now };
    if (!when.day && when.hour === null && !when.now) when = null;
  }
  return json({ cat, conds: (Array.isArray(v.conds) ? v.conds : []).slice(0, 3).map(c => clip(c, 8)), walk: !!v.walk, when, src: 'ai' });
}

async function doOrganize(b) {
  const t = clip(b.text, 300);
  const zone = ZONES.includes(b.zone) ? b.zone : '상관없음';
  const kind = KINDS.includes(b.kind) ? b.kind : '필요해요';
  if (!t) return json({ error: 'empty' }, 400);
  const v = await gemini(`너는 대학생 의견을 정리하는 도우미다. 아래 의견을 읽고 JSON 객체 하나로만 답한다.
형식: {"ok":true|false,"why":"ok가 false일 때 이유 20자 이내","cat":"<업종 키 또는 null>","catLabel":"업종 이름 8자 이내","time":"필요한 시간대 8자 이내, 없으면 '언제든'","reason":"이유 한 줄 25자 이내"}
ok는 다음이면 false: 욕설·비하, 특정 개인이나 가게 비방, 이름·전화번호 같은 개인정보, 학교 주변 생활·상권과 무관한 내용.
reason에는 개인정보와 가게 이름을 넣지 말고 학생이 말한 불편과 이유만 쓴다. 의견에 없는 내용을 지어내지 않는다.
업종 키: ${CAT_LIST}. 맞는 키가 없으면 null.
학교: ${SCHOOL_NAME[b.school] || ''}. 학생이 고른 구역: ${zone}. 의견 유형: ${kind}.
의견: """${t}"""`);
  const cat = CATS[v.cat] ? v.cat : null;
  return json({
    ok: v.ok !== false, why: clip(v.why, 30),
    cat, catLabel: clip(v.catLabel || (cat ? CATS[cat] : '기타'), 10),
    time: clip(v.time || '언제든', 10), reason: clip(calm(v.reason), 30), src: 'ai'
  });
}

async function doSubmit(b) {
  const school = SCHOOLS.includes(b.school) ? b.school : null;
  const kind = KINDS.includes(b.kind) ? b.kind : null;
  const zone = ZONES.includes(b.zone) ? b.zone : null;
  if (!school || !kind || !zone) return json({ error: 'invalid' }, 400);
  const row = { school, kind, zone, cat: CATS[b.cat] ? b.cat : null, time_band: clip(b.time, 12) || null, reason: clip(b.reason, 40) || null };
  if (row.reason && /\d{2,4}-?\d{3,4}-?\d{4}|@/.test(row.reason)) return json({ error: 'personal_info' }, 400);
  const r = await fetch(sbUrl('opinions'), {
    method: 'POST', headers: sbHeaders({ prefer: 'return=minimal' }), body: JSON.stringify(row), signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) return json({ error: 'db_' + r.status }, 502);
  statsAt = 0;
  return json(publicStats(await stats()));
}

async function doSummary(b) {
  const school = SCHOOLS.includes(b.school) ? b.school : null;
  if (!school) return json({ error: 'invalid' }, 400);
  const s = await stats();
  const rows = s.rowsFor.filter(o => o.school === school).slice(0, 80);
  if (rows.length < 10) return json({ ok: false, n: rows.length, msg: `의견이 10건 이상 모이면 요약해요 (지금 ${rows.length}건)` });
  const c = summaryCache.get(school);
  if (c && c.n === rows.length) return json(c.data);
  const lines = rows.map(o => `- ${o.kind} | ${o.cat ? CATS[o.cat] : '기타'} | ${o.zone} | ${o.time_band || ''} | ${o.reason || ''}`).join('\n');
  const v = await gemini(`너는 대학가 상권 의견을 요약하는 도우미다. 아래는 ${SCHOOL_NAME[school]} 학생들이 익명으로 남긴 의견을 정리한 목록이다(${rows.length}건).
목록에 있는 내용만 근거로, 많이 나온 순서대로 요약한다. 목록에 없는 숫자·매출·수요 예측은 쓰지 않는다.
JSON 하나로만 답한다: {"top":[{"cat":"업종 이름","n":건수,"why":"자주 나온 이유 20자 이내","when":"많이 언급된 시간대 8자 이내 또는 빈 문자열"}],"line":"전체를 한 문장으로 40자 이내"}
top은 최대 3개, n은 목록에서 실제로 센 건수.
말투: 담담하게 쓴다. "시급하다", "절실하다", "심각하다", "반드시", "꼭", "매우", "가장 큰 문제" 같은 강한 표현은 쓰지 않는다. "~가 필요하다는 의견이 많아요", "~를 바라는 의견이 있어요"처럼 쓴다.
목록:
${lines}`);
  const top = (Array.isArray(v.top) ? v.top : []).slice(0, 3).map(t => ({ cat: clip(t.cat, 10), n: Math.max(0, Math.min(rows.length, parseInt(t.n) || 0)), why: clip(calm(t.why), 30), when: clip(t.when, 10) }));
  const data = { ok: true, n: rows.length, top, line: clip(calm(v.line), 60), src: 'ai' };
  summaryCache.set(school, { n: rows.length, data });
  return json(data);
}

export default async (req, context) => {
  const ip = context?.ip || req.headers.get('x-nf-client-connection-ip') || 'x';
  try {
    if (req.method === 'GET') {
      const action = new URL(req.url).searchParams.get('action');
      if (action === 'ping') return json({ ok: true, ai: !!env('GEMINI_API_KEY'), db: !!(env('SUPABASE_URL') && env('SUPABASE_SERVICE_KEY')), bus: !!env('TAGO_API_KEY') });
      if (action === 'bus') {
        if (limited(ip, 60)) return json({ error: 'too_many' }, 429);
        try { return await doBus(new URL(req.url).searchParams.get('school')); }
        catch (e) { console.log('bus_fail', String(e.message || e)); return json({ ok: false, error: String(e.message || e) }, 200); }
      }
      if (action === 'stoparr') { // 지도에서 누른 정류장의 도착 정보
        if (limited(ip, 60)) return json({ error: 'too_many' }, 429);
        const sp = new URL(req.url).searchParams, sch = sp.get('school');
        try {
          if (!SCHOOL_LL[sch]) return json({ error: 'invalid' }, 400);
          const st = (await schoolStops(sch)).find(s => s.id === sp.get('id'));
          if (!st) return json({ error: 'invalid' }, 400);
          return json({ ok: true, name: st.name, arrivals: (await arrivals(sch, st)).map(a => ({ route: a.route, min: a.min, left: a.left })), at: new Date().toISOString() });
        } catch (e) { return json({ ok: false, error: String(e.message || e) }, 200); }
      }
      if (action === 'route' || action === 'routewarm') {
        if (limited(ip, 40)) return json({ error: 'too_many' }, 429);
        const sp = new URL(req.url).searchParams;
        try { return action === 'route' ? await doRoute(sp.get('school'), parseFloat(sp.get('lat')), parseFloat(sp.get('lng')), sp.get('from') || null) : await warmRoutes(sp.get('school')); }
        catch (e) { console.log('route_find_fail', String(e.message || e)); return json({ ok: false, error: String(e.message || e) }, 200); }
      }
      if (action === 'tagotest') { // TAGO까지 걸리는 시간 재기 (도시코드 목록 1회 호출, 키는 보여주지 않음)
        if (limited(ip, 10)) return json({ error: 'too_many' }, 429);
        const t0 = Date.now();
        const sch = new URL(req.url).searchParams.get('school');
        if (sch && SCHOOL_LL[sch]) { // 노선정보 점검: 도착 버스의 노선ID로 노선정보를 한 번 직접 조회
          const out = { school: sch };
          try {
            const st = (await schoolStops(sch))[0]; out.stop = st && st.name;
            const arr = st ? await arrivals(sch, st) : []; out.arrivals = arr.length;
            const rid = (arr.find(a => a.rid) || {}).rid; out.rid = rid || null;
            if (rid) {
              const qs = new URLSearchParams({ serviceKey: tagoKey(), _type: 'json', cityCode: CITY[sch], routeId: rid });
              const r = await fetch(`${TAGO}/BusRouteInfoInqireService/getRouteInfoIem?${qs}`, { signal: AbortSignal.timeout(TAGO_MS) });
              out.status = r.status; out.raw = (await r.text()).slice(0, 400);
            }
            if (new URL(req.url).searchParams.get('deep') && st) { // 길 안내에 쓰는 두 API 점검
              try { const pr = await passingRoutes(sch, st); out.passing = pr.length; out.passingSample = pr.slice(0, 5).map(x => x.route); } catch (e) { out.passingError = String(e.message || e); }
              const rid2 = rid || (passCache.get(sch + ':' + st.id)?.v || [])[0]?.rid;
              if (rid2) { try { const rs = await routeStops(sch, rid2); out.routeStops = rs.length; out.routeStopsSample = rs.slice(0, 3).map(s => s.name); } catch (e) { out.routeStopsError = String(e.message || e); } }
            }
          } catch (e) { out.error = String(e.message || e); }
          out.ms = Date.now() - t0;
          return json(out);
        }
        try { const items = await tago('ArvlInfoInqireService/getCtyCodeList', {}); return json({ ok: true, ms: Date.now() - t0, cities: items.length }); }
        catch (e) { return json({ ok: false, ms: Date.now() - t0, error: String(e.message || e) }); }
      }
      if (action === 'stats') return json(publicStats(await stats()));
      return json({ error: 'unknown' }, 404);
    }
    if (req.method !== 'POST') return json({ error: 'method' }, 405);
    if (limited(ip)) return json({ error: 'too_many' }, 429);
    const b = await req.json().catch(() => ({}));
    try {
      if (b.action === 'search') return await doSearch(b);
      if (b.action === 'organize') return await doOrganize(b);
      if (b.action === 'summary') return await doSummary(b);
    } catch (e) {
      // AI가 응답하지 못하면 화면이 간이 규칙으로 처리하도록 알린다
      console.log('ai_fallback', b.action, String(e.message || e));
      if (['search', 'organize', 'summary'].includes(b.action)) return json({ fallback: true, error: String(e.message || e) }, 200);
      throw e;
    }
    if (b.action === 'submit') return await doSubmit(b);
    return json({ error: 'unknown' }, 404);
  } catch (e) {
    return json({ error: String(e.message || e) }, 500);
  }
};

export const config = { path: '/api' };
