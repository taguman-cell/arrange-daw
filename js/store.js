import { preBars, spanBars } from './song.js';

// 端末への保存。どの保存も、使えないブラウザでは黙って「保存なし」で動く。

// 回ごとに別のギターを使うので、編曲も回ごとに分けて保存する
export const mixKey = (song, session) => `henkyoku:${song.id}${session ? `:${session}` : ''}`;
const CHOSEN = (song) => `henkyoku:${song.id}:session`;
export const getSession = (song) => { try { const n = +localStorage.getItem(CHOSEN(song)); return n >= 1 && n <= song.sessions.length ? n : 0; } catch { return 0; } };
export const setSession = (song, n) => { try { localStorage.setItem(CHOSEN(song), n); } catch { /* 次も選ぶだけ */ } };
const packDb = (v) => (v === -Infinity ? null : v);

export function saveMix(song, state, session) {
  const out = { v: 1, master: packDb(state.master), cycle: { ...state.cycle, pre: preBars(song) }, tracks: {}, groups: {} };
  for (const [id, t] of Object.entries(state.tracks)) out.tracks[id] = { vol: packDb(t.vol), pan: t.pan, mute: t.mute };
  for (const [id, g] of Object.entries(state.groups)) out.groups[id] = { vol: packDb(g.vol), open: g.open };
  try { localStorage.setItem(mixKey(song, session), JSON.stringify(out)); return true; } catch { return false; }
}

// 保存があれば state に重ねる。曲の設定から消えたトラックの保存は無視する。
export function restoreMix(song, state, session) {
  let d;
  try { d = JSON.parse(localStorage.getItem(mixKey(song, session))); } catch { return; }
  if (!d || d.v !== 1) return;
  const db = (v, old) => (v === null ? -Infinity : typeof v === 'number' ? Math.min(6, v) : old);
  const flag = (v, old) => (typeof v === 'boolean' ? v : old);
  state.master = db(d.master, state.master);
  const c = d.cycle;
  // 曲の長さが変わって収まらなくなった範囲は、使わない
  if (c && (c.pre ?? 0) === preBars(song) && Number.isInteger(c.from) && Number.isInteger(c.to) && c.from >= 0 && c.from < c.to && c.to <= spanBars(song) * song.beatsPerBar) {
    state.cycle = { on: flag(c.on, true), from: c.from, to: c.to };
  }
  for (const [id, t] of Object.entries(state.tracks)) {
    const s = d.tracks?.[id];
    if (!s) continue;
    t.vol = db(s.vol, t.vol);
    if (typeof s.pan === 'number') t.pan = Math.max(-100, Math.min(100, s.pan));
    t.mute = flag(s.mute, t.mute);
  }
  for (const [id, g] of Object.entries(state.groups)) {
    const s = d.groups?.[id];
    if (!s) continue;
    g.vol = db(s.vol, g.vol);
    g.open = flag(s.open, g.open);
  }
}

// 位置の測定が済んだ印。ブラウザが新しくなったら測り直す
const CHECKED = 'henkyoku:checked';
export const isChecked = () => { try { return localStorage.getItem(CHECKED) === navigator.userAgent; } catch { return false; } };
export const setChecked = () => { try { localStorage.setItem(CHECKED, navigator.userAgent); } catch { /* 次も測るだけ */ } };

// ---- 音源の保存（IndexedDB） ----
const wrap = (req) => new Promise((ok, ng) => { req.onsuccess = () => ok(req.result); req.onerror = () => ng(req.error); });
let dbp;
function db() {
  dbp ??= new Promise((ok) => {
    // まれに応答が返らないブラウザがあるので、待ちすぎない
    const timer = setTimeout(() => ok(null), 3000);
    const done = (v) => { clearTimeout(timer); ok(v); };
    try {
      const r = indexedDB.open('henkyoku-audio', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('files');
      r.onsuccess = () => done(r.result);
      r.onerror = r.onblocked = () => done(null);
    } catch { done(null); }
  });
  return dbp;
}
async function run(mode, fn, fallback) {
  try {
    const d = await db();
    return d ? await wrap(fn(d.transaction('files', mode).objectStore('files'))) : fallback;
  } catch { return fallback; }
}
export const audioGet = (key) => run('readonly', (s) => s.get(key));
export const audioPut = (key, bytes) => run('readwrite', (s) => s.put(bytes, key));
export const audioKeys = () => run('readonly', (s) => s.getAllKeys(), []);
export const audioDelete = (key) => run('readwrite', (s) => s.delete(key));
