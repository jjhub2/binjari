// 빈자리 시제품 서버 함수
// - Gemini API 키와 Supabase 키는 Netlify 환경변수에만 둔다 (화면 코드에 노출 안 됨)
// - 의견 원문은 저장하지 않는다. AI가 정리한 업종·구역·시간대·이유만 저장한다.

const SCHOOLS = ['dgu', 'uiduk', 'sgj', 'handong', 'postech', 'sunlin'];
const SCHOOL_NAME = { dgu: '동국대 WISE', uiduk: '위덕대', sgj: '신경주대', handong: '한동대', postech: 'POSTECH', sunlin: '선린대' };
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

const summaryCache = new Map(); // school -> {n, data}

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
    time: clip(v.time || '언제든', 10), reason: clip(v.reason, 30), src: 'ai'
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
목록:
${lines}`);
  const top = (Array.isArray(v.top) ? v.top : []).slice(0, 3).map(t => ({ cat: clip(t.cat, 10), n: Math.max(0, Math.min(rows.length, parseInt(t.n) || 0)), why: clip(t.why, 30), when: clip(t.when, 10) }));
  const data = { ok: true, n: rows.length, top, line: clip(v.line, 60), src: 'ai' };
  summaryCache.set(school, { n: rows.length, data });
  return json(data);
}

export default async (req, context) => {
  const ip = context?.ip || req.headers.get('x-nf-client-connection-ip') || 'x';
  try {
    if (req.method === 'GET') {
      const action = new URL(req.url).searchParams.get('action');
      if (action === 'ping') return json({ ok: true, ai: !!env('GEMINI_API_KEY'), db: !!(env('SUPABASE_URL') && env('SUPABASE_SERVICE_KEY')) });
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
