import { parseSong, SongError, preBars, spanBars } from './song.js';
import { initialState, makeRules, songRange } from './rules.js';
import { saveMix, restoreMix, getSession, setSession, isChecked, setChecked } from './store.js';
import { Loader, HttpError, peaks } from './loader.js';
import { Engine, dbToGain, trackGain } from './engine.js';
import { slider, kinds } from './slider.js';
import { makePresent } from './present.js';
import { runCheck, measure, LIMIT_MS } from './check.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const setText = (n, s) => { if (n.textContent !== s) n.textContent = s; };
const press = (b, on) => b.setAttribute('aria-pressed', on);
const mb = (n) => `${(n / 1e6).toFixed(1)}MB`;

let song, state, rules, loader, engine;
let session = 0;         // 講座の何回目か。0は、まだ選んでいないか、回を分けない曲
let opened = false;      // 音源の読み込みを始めたか
let dragPos = null, lastPos = -1;
const status = {};      // トラックごとの音源の状態：idle / loading / ready / waiting（録音待ち）/ error
const views = {};       // トラックごとの画面部品
const groupViews = {};
const info = {};        // 情報の行と、状態の行の表示欄
let master;             // 全体（Stereo Out）の行
let picked;             // 選んでいるもの { kind: 'track' | 'group' | 'master', id }
let present;            // 発表
let channel;            // チャンネルの部品

// 広い画面ではチャンネルを左に縦で置き、狭い画面では下に横で置く
const wide = matchMedia('(min-width: 900px) and (min-height: 480px)');

// フォルダごとの波形の色
const COLORS = ['#8fabbd', '#bda67f', '#95ad84', '#bd918b', '#a39cc4', '#80ada6', '#b896af', '#aeac83'];
const ICON = {
  wave: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 11h2v2H2zM6 8h2v8H6zM10 3h2v18h-2zM14 7h2v10h-2zM18 10h2v4h-2zM21 11h2v2h-2z"/></svg>',
  folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 5h8l2 3h10v12H2z"/></svg>',
  out: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h5l6-5v16l-6-5H3zM17 8l1.5-1.5a8 8 0 0 1 0 11L17 16a6 6 0 0 0 0-8z"/></svg>',
};

async function boot() {
  layout();
  inAppNotice();
  if (location.hash === '#check') {
    $('check').hidden = false;
    $('check-btn').onclick = () => runCheck($('check-btn'), $('check-out'));
  }
  try {
    const res = await fetch('song.json', { cache: 'no-cache' });
    if (!res.ok) throw new SongError([res.status === 404 ? 'song.json が見つかりません' : `song.json を読み込めませんでした（${res.status}）`]);
    song = parseSong(await res.text());
  } catch (e) {
    $('title').textContent = '曲の設定を読み込めませんでした';
    $('errors').hidden = false;
    $('errors').lastElementChild.textContent = e instanceof SongError
      ? `song.json に誤りがあります。\n\n${e.list.map((s) => `・${s}`).join('\n')}`
      : 'ネットにつながっているかを確かめて、ページを開き直してください。';
    return;
  }
  const files = await fetch('audio/files.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));

  document.title = song.title;
  drawTitle();
  for (const t of song.tracks) status[t.id] = 'idle';
  state = initialState(song);
  if (!song.sessions) restoreMix(song, state);
  rules = makeRules(song, state, (id) => status[id] === 'waiting' || status[id] === 'error');
  loader = new Loader(song, files);
  engine = new Engine(song, loader.rate, loader.loopFrames);
  engine.seek(loader.head);
  engine.addEventListener('change', drawTransport);
  engine.addEventListener('lost', () => notice('音が止まりました。再生ボタンを押すと、続きから鳴ります。'));

  applyCycle();
  buildStatus();
  buildRows();
  buildTransport();
  for (const id of ['status', 'info', 'stage', 'transport']) $(id).hidden = false;
  pick('group', song.groups[0].id);
  wide.addEventListener('change', () => { layout(); buildChannel(); refresh(); });
  setZoom(1);
  present = makePresent({ song, state, rules, engine, status, notice, refresh, saveNow, applyCycle, colors: COLORS, session: () => session, offerSession: (n) => { if (!opened && n !== session) chooseSession(n); } });
  if (song.sessions) buildSessions(); else present.reload();
  present.openHash();
  await offerLoad();
}

const drawTitle = () => { $('title').textContent = `プロジェクト - ${song.title}${session ? `［${song.sessions[session - 1]}］` : ''}`; };

// ---------------- 講座の回 ----------------
// 回ごとに別のギターを録るので、ギター、編曲の保存、発表の一覧を回ごとに分ける。選ぶのは音源を読み込む前だけ
const liveFiles = new Map(); // {回} の入った、もとのファイル名
function buildSessions() {
  for (const t of song.tracks) if (t.liveUpdate) liveFiles.set(t, t.file);
  $('sessions').hidden = false;
  song.sessions.forEach((name, i) => {
    const b = el('button', '', name);
    b.onclick = () => { setSession(song, i + 1); if (session !== i + 1) chooseSession(i + 1); };
    $('session-list').append(b);
  });
  chooseSession(getSession(song));
}
function chooseSession(n) {
  present.leave();
  if (saveTimer) saveNow();
  session = n;
  for (const [t, file] of liveFiles) t.file = file.replace('{回}', n);
  resetState();
  if (n) restoreMix(song, state, n);
  applyCycle();
  present.reload();
  [...$('session-list').children].forEach((b, i) => press(b, i + 1 === n));
  $('load-btn').disabled = !n;
  drawTitle(); refresh();
}
function resetState() {
  const first = initialState(song);
  state.master = first.master;
  Object.assign(state.cycle, first.cycle);
  for (const id in first.tracks) Object.assign(state.tracks[id], first.tracks[id]);
  for (const id in first.groups) Object.assign(state.groups[id], first.groups[id]);
}

const layout = () => document.body.classList.toggle('wide', wide.matches);

function notice(text) {
  const n = $('notice');
  n.firstElementChild.textContent = text; n.hidden = !text;
  n.lastElementChild.onclick = () => { n.hidden = true; };
}

function inAppNotice() {
  if (/\bLine\/|FBAN|FBAV|Instagram|MicroMessenger/i.test(navigator.userAgent)) {
    notice('アプリの中の画面で開いています。音が出ないなどうまく動かないときは、メニューから「ブラウザで開く」を選び、SafariかChromeで開いてください。');
  }
}

// ---------------- 音源の読み込み ----------------
async function offerLoad() {
  const have = await loader.cachedKeys();
  const size = (list) => list.reduce((n, t) => n + (loader.info(t.file)?.bytes ?? 0), 0);
  const fixed = song.tracks.filter((t) => !t.liveUpdate);
  const need = size(fixed.filter((t) => !have.has(loader.key(t.file))));
  $('load').hidden = false;
  $('load-text').textContent = need
    ? `音源は合計 約${mb(size(fixed))}です。${need < size(fixed) ? `このうち約${mb(need)}を新しく受け取ります。` : ''}Wi-Fiでの読み込みをおすすめします。`
    : '音源はこの端末に保存されています。用意ができたら、すぐに始められます。';
  $('load-btn').textContent = need ? '音源を読み込む' : '編曲を始める';
  $('load-btn').onclick = loadAll;
}

async function loadAll() {
  opened = true;
  $('sessions').hidden = true;
  $('load-btn').hidden = true;
  $('load-bar').hidden = false;
  const total = song.tracks.reduce((n, t) => n + (t.liveUpdate ? 0 : loader.info(t.file)?.bytes ?? 0), 0) || 1;
  const got = {};
  let done = 0;
  const show = () => {
    // 受け取りを8割、展開を2割として進み具合を出す
    const bytes = Object.values(got).reduce((a, b) => a + b, 0);
    $('load-progress').value = 0.8 * Math.min(1, bytes / total) + 0.2 * (done / song.tracks.length);
    $('load-count').textContent = `${done} / ${song.tracks.length} トラック`;
  };
  show();
  const list = [...song.tracks];
  const worker = async () => {
    for (let t; (t = list.shift());) {
      await loadTrack(t, t.liveUpdate ? undefined : (n) => { got[t.id] = n; show(); });
      done++; show();
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  $('load').hidden = true;
  const failed = song.tracks.filter((t) => status[t.id] === 'error');
  if (failed.length) {
    notice(`${failed.length}トラックを読み込めませんでした。トラックの「再試行」を押してください。`);
    for (const t of failed) state.groups[t.group].open = true;
  }
  refresh();
  loader.clean(song);
  if (!failed.length) await checkDevice();
}

// 端末ごとに一度だけ、MP3とWAVの位置がそろうかを裏で測る。知らせるのは問題があるときだけ
async function checkDevice() {
  if (isChecked()) return;
  try {
    const { worst } = await measure();
    if (worst <= LIMIT_MS) setChecked();
    else notice(`この端末では、${song.tracks.find((t) => t.liveUpdate)?.name ?? 'WAVのトラック'}とほかの音が${worst.toFixed(1)}ミリ秒ずれるおそれがあります。この画面を写真に撮って、先生に見せてください。`);
  } catch (e) {
    console.error(e);
    notice('この端末で音の位置がそろうかを、確かめられませんでした。ページを開き直すと、もう一度確かめます。');
  }
}

async function loadTrack(t, onBytes) {
  status[t.id] = 'loading'; refresh();
  try {
    setAudio(t, t.liveUpdate ? await loader.live(t) : await loader.track(t, onBytes));
  } catch (e) {
    // ギターは「更新」で取り直せるので、受け取れなくても録音待ちのままにする
    status[t.id] = t.liveUpdate ? 'waiting' : 'error';
    if (status[t.id] === 'error') { console.error(t.id, e); views[t.id].why = e.message.includes('印') ? e.message : ''; }
  }
  refresh();
  drawWave(t.id);
}

function setAudio(t, buf) {
  views[t.id].peaks = peaks(buf, Math.max(0, loader.lead(t)), loader.loopFrames);
  status[t.id] = 'ready';
  engine.setBuffer(t.id, buf); // 再生中なら、今の位置から加わる
}

// ---------------- 当日に録るギター（仕様書 5章） ----------------
let liveBusy = false;
function liveWindow(t, text) {
  $('live-title').textContent = t.name; $('live-text').textContent = text; $('live').hidden = false;
}

// 音源だけを入れ替える。音量・パン・ミュートには触らない
async function swapLive(t, get, done) {
  if (liveBusy) return;
  liveBusy = true;
  const had = status[t.id] === 'ready';
  info.update.disabled = true; setText(info.update, '確認中');
  $('live').hidden = true;
  try {
    const buf = await get();
    if (buf) { setAudio(t, buf); liveWindow(t, done(had)); }
    else liveWindow(t, 'まだ新しい音は届いていません。今の音が最新です。');
  } catch (e) {
    console.error(e);
    const missing = e instanceof HttpError && (e.status === 404 || e.status === 403);
    liveWindow(t, missing ? 'まだ届いていません。少し待ってから、もう一度「更新」を押してください。'
      : e.name === 'EncodingError' ? '音のファイルとして開けませんでした。WAVで書き出したファイルか、確かめてください。'
        : '受け取れませんでした。ネットにつながっているかを確かめて、もう一度「更新」を押してください。');
  }
  liveBusy = false;
  info.update.disabled = false; setText(info.update, '更新');
  refresh(); drawWave(t.id);
}

function buildLive(t) {
  info.update = el('button', '', '更新');
  info.update.setAttribute('aria-label', `${t.name}を更新`);
  info.update.onclick = () => swapLive(t, () => loader.live(t), (had) => (had ? '新しいギターに入れ替えました。' : 'ギターを追加しました。'));
  $('live-close').onclick = () => { $('live').hidden = true; };
  // ネットが使えないときの備え：端末のWAVを、その端末だけで使う
  $('live-file').onclick = () => $('live-input').click();
  $('live-input').onchange = () => {
    const f = $('live-input').files[0];
    $('live-input').value = '';
    if (f) swapLive(t, async () => loader.toBuffer(await f.arrayBuffer(), false, t), () => `「${f.name}」を読み込みました。この端末だけで使われます。`);
  };
  return info.update;
}

// ---------------- 状態の行と情報の行 ----------------
function buildStatus() {
  const pill = (key, label, cls = '') => {
    const p = el('div', `pill ${cls}`);
    p.append(el('span', '', label), info[key] = el('b'));
    $('pills').append(p);
    return p;
  };
  pill('audio', '音源', 'more');
  const live = song.tracks.find((t) => t.liveUpdate);
  if (live) pill('live', live.name, 'live').append(buildLive(live));
  pill('length', '長さ', 'more'); pill('rate', '再生形式', 'more');
  info.length.textContent = `${song.bars}小節`;
  info.rate.textContent = `${loader.rate / 1000} kHz`;

  for (const [key, label, cls] of [['no', '番号'], ['name', '名前', 'long'], ['state', '状態', 'long'], ['vol', '音量'], ['pan', 'パン']]) {
    const d = el('div', cls);
    d.append(el('dt', '', label), info[key] = el('dd'));
    $('info').append(d);
  }
  $('total-n').textContent = song.tracks.length;
  document.addEventListener('click', (e) => { if (!$('adopted').contains(e.target)) $('adopted').open = false; });

  $('reset').onclick = () => $('reset-dialog').showModal();
  $('reset-no').onclick = () => $('reset-dialog').close();
  $('reset-yes').onclick = () => {
    $('reset-dialog').close();
    resetState(); applyCycle();
    changed();
  };
}

// ---------------- トラックリスト ----------------
function makeRow(cls, icon, no) {
  const row = el('div', `r ${cls}`), h = el('div', 'h'), strip = el('div', 'strip'), lane = el('div', 'lane'), cursor = el('i');
  strip.innerHTML = icon;
  if (no) strip.append(el('span', '', String(no)));
  h.append(strip); lane.append(cursor); row.append(h, lane);
  return { row, h, lane, cursor };
}

function buildRows() {
  $('scroll').style.setProperty('--bars', spanBars(song));
  $('scroll').style.setProperty('--pre', preBars(song));
  $('scroll').style.setProperty('--song', song.bars);
  const out = makeRow('f slim', ICON.out), outName = el('button', 'fold');
  outName.append(el('span', 'arrow none'), el('span', '', 'Stereo Out'), el('span', 'n', '全体'));
  outName.onclick = () => pick('master');
  out.h.append(outName);
  master = out;
  $('rows').append(out.row);

  let no = 0;
  song.groups.forEach((g, i) => {
    const s = state.groups[g.id], v = makeRow('f slim', ICON.folder), body = el('div');
    const fold = el('button', 'fold'), arrow = el('span', 'arrow'), n = el('span', 'n');
    fold.append(arrow, el('span', '', g.name), n);
    body.id = `g-${g.id}`; fold.setAttribute('aria-controls', body.id);
    fold.onclick = () => { s.open = !s.open; pick('group', g.id); changed(); };
    v.h.append(fold);
    for (const x of [v.row, body]) x.style.setProperty('--c', COLORS[i % COLORS.length]);
    // 閉じたままでも中の様子が分かるよう、トラックを細い線で並べる
    const part = el('div', 'part'), line = {};
    for (const t of rules.inGroup[g.id]) { part.append(line[t.id] = el('b')); body.append(trackRow(t, ++no)); }
    v.lane.prepend(part);
    $('rows').append(v.row, body);
    groupViews[g.id] = { ...v, arrow, n, body, fold, line };
  });
  new ResizeObserver(() => setZoom(zoom)).observe($('scroll'));
  buildZoom();
}

function msButtons(name, get) {
  const make = (text, cls, word, key) => {
    const b = el('button', cls, text);
    b.setAttribute('aria-label', `${name}の${word}`);
    b.title = word;
    b.onclick = () => { const s = get(); s[key] = !s[key]; changed(); };
    return b;
  };
  const box = el('div', 'ms'), m = make('M', 'm', 'ミュート', 'mute'), s = make('S', 's', 'ソロ', 'solo');
  box.append(m, s);
  return { box, m, s };
}

function trackRow(t, no) {
  const s = state.tracks[t.id], v = makeRow('t', ICON.wave, no);
  const ms = msButtons(t.name, () => s), name = el('button', 'name', t.name), fields = el('div', 'fields');
  if (t.required) name.append(' ', el('span', 'req', '必須'));
  name.onclick = () => pick('track', t.id);
  // 見出しの空いた所を押しても選べるようにする
  v.h.onclick = (e) => { if (!e.target.closest('button,.slider')) pick('track', t.id); };
  const vol = slider(kinds.volume, t.name, t.volumeDb ?? 0, (x) => { s.vol = x; changed(); });
  const pan = slider(kinds.pan, t.name, t.pan ?? 0, (x) => { s.pan = x; changed(); });
  const st = el('span', 'state');
  fields.append(vol.row, pan.row, st);
  v.h.append(ms.box, name, el('div', 'chip'), fields);

  const event = el('div', 'event'), canvas = el('canvas'), msg = el('div', 'msg'), msgText = el('span'), retry = el('button', '', '再試行');
  event.style.left = `${Math.max(0, loader.lead(t) / loader.loopFrames) * 100}%`; // 音源が始まる小節から
  event.append(canvas, el('span', '', t.name));
  msg.append(msgText, retry);
  v.lane.prepend(event, msg);
  v.lane.onclick = (e) => {
    if (status[t.id] !== 'ready' || !ready()) return;
    const r = v.lane.getBoundingClientRect();
    engine.seek(beatFrame((e.clientX - r.left) / r.width));
  };
  retry.onclick = (e) => {
    e.stopPropagation();
    loadTrack(t).then(() => { if (!song.tracks.some((x) => status[x.id] === 'error')) notice(''); });
  };
  views[t.id] = { ...v, no, m: ms.m, s: ms.s, vol, pan, st, name, event, canvas, msg, msgText, retry };
  return v.row;
}

// ---------------- チャンネル ----------------
function pick(kind, id) {
  if (picked?.kind === kind && picked.id === id) return;
  picked = { kind, id };
  engine.listen(picked);
  buildChannel();
  refresh();
}

const pickedState = () => (picked.kind === 'track' ? state.tracks[picked.id] : picked.kind === 'group' ? state.groups[picked.id] : null);

// 初期値がトラックごとに違うので、選ぶたびに作り直す
function buildChannel() {
  const { kind, id } = picked, c = $('channel'), look = wide.matches ? 'vertical' : 'hfader';
  const item = kind === 'track' ? song.tracks.find((t) => t.id === id) : kind === 'group' ? song.groups.find((g) => g.id === id) : { name: 'Stereo Out（全体）' };
  const label = `チャンネル（${item.name}）`;
  const top = el('div', 'c-top'), st = el('span', 'state');
  top.append(el('span', 'c-name', item.name), st);
  c.replaceChildren(el('h2', '', 'チャンネル'), top);
  channel = { name: item.name, st, peak: -Infinity, shown: -Infinity };

  const fader = el('div', 'c-fader');
  channel.vol = slider(kinds.volume, label, item.volumeDb ?? 0, (v) => {
    if (kind === 'master') state.master = v; else pickedState().vol = v;
    changed();
  }, { look });
  const meter = el('div', 'c-meter');
  meter.append(channel.meter = el('i'));
  fader.append(channel.vol.row, meter, channel.peakText = el('div', 'c-peak', '−∞'));

  if (kind === 'track') {
    channel.ms = msButtons(label, pickedState);
    channel.pan = slider(kinds.pan, label, item.pan ?? 0, (v) => { pickedState().pan = v; changed(); }, { look: wide.matches ? 'field' : 'hfader' });
    c.append(channel.ms.box);
    if (wide.matches) c.append(channel.pan.row, fader); else c.append(fader, channel.pan.row);
  } else {
    fader.classList.add('alone');
    c.append(fader);
  }
  c.append(el('div', 'c-foot', item.name));
}

function refreshChannel() {
  const s = pickedState(), vol = s ? s.vol : state.master;
  channel.vol.show(vol);
  let text = '全体の音量';
  if (picked.kind === 'group') text = `${rules.inGroup[picked.id].length}トラック中${rules.adoptedIn(picked.id)}トラックを採用`;
  if (picked.kind === 'track') {
    channel.pan.show(s.pan);
    press(channel.ms.m, s.mute); press(channel.ms.s, s.solo);
    channel.ms.s.disabled = views[picked.id].s.disabled;
    text = views[picked.id].text;
  }
  setText(channel.st, text);
  setText(info.no, picked.kind === 'track' ? String(views[picked.id].no) : '-');
  setText(info.name, channel.name);
  setText(info.state, text);
  setText(info.vol, kinds.volume.text(vol));
  setText(info.pan, picked.kind === 'track' ? kinds.pan.text(s.pan) : '-');
}

const meterPos = (db) => (db === -Infinity ? 0 : Math.max(0, Math.min(1, kinds.volume.toPos(db))));
let outShown = -Infinity;
function drawMeters() {
  if (!wide.matches || (!engine.playing && channel.shown === -Infinity && outShown === -Infinity)) return;
  // 上がるのは速く、下がるのはゆっくり
  const fall = (now, was) => { const v = Math.max(now, was - 1.2); return v < -60 ? -Infinity : v; };
  const now = engine.level('channel');
  channel.shown = fall(now, channel.shown);
  outShown = fall(engine.level('out'), outShown);
  channel.meter.style.clipPath = `inset(${(1 - meterPos(channel.shown)) * 100}% 0 0 0)`;
  $('out-meter').firstElementChild.style.clipPath = `inset(0 ${(1 - meterPos(outShown)) * 100}% 0 0)`;
  if (now > channel.peak) { channel.peak = now; setText(channel.peakText, now < -60 ? '−∞' : kinds.volume.text(now).replace(' dB', '')); }
}

// ---------------- 反映 ----------------
let saveTimer;
// 発表中は、人の編曲で自分の保存を上書きしない
const saveNow = () => { clearTimeout(saveTimer); saveTimer = 0; if (!present?.active && (session || !song.sessions)) saveMix(song, state, session); };
function changed() {
  refresh();
  if (!saveTimer) saveTimer = setTimeout(saveNow, 200);
}
addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) saveNow(); });

// state の内容を、画面と音の両方に反映する
function refresh() {
  rules.tidy();
  const solo = rules.anySolo();
  const mix = { master: dbToGain(state.master), groups: {}, tracks: {} };
  const isPicked = (kind, id) => picked?.kind === kind && picked.id === id;
  master.row.classList.toggle('pick', isPicked('master'));

  for (const g of song.groups) {
    const s = state.groups[g.id], v = groupViews[g.id], list = rules.inGroup[g.id], n = rules.adoptedIn(g.id);
    mix.groups[g.id] = dbToGain(s.vol);
    setText(v.n, `${n}/${list.length}`);
    v.fold.setAttribute('aria-expanded', s.open);
    v.fold.setAttribute('aria-label', `${g.name} ${list.length}トラック中${n}トラックを採用中`);
    v.row.classList.toggle('pick', isPicked('group', g.id));
    for (const t of list) v.line[t.id].classList.toggle('on', rules.adopted(t));
    const opened = v.body.hidden && s.open;
    v.body.hidden = !s.open;
    if (opened) { lastPos = -1; for (const t of list) drawWave(t.id); }
  }

  const names = [];
  for (const t of song.tracks) {
    const s = state.tracks[t.id], v = views[t.id], now = status[t.id], audible = rules.audible(t, solo), on = rules.adopted(t);
    mix.tracks[t.id] = { gain: trackGain(s.vol, audible, engine.buffers[t.id]), pan: s.pan / 100 };
    if (on) names.push(t.name);
    const none = now === 'waiting' || now === 'error';
    v.text = now === 'waiting' ? '録音待ち' : now === 'error' ? '読み込み失敗'
      : s.solo ? (on ? 'ソロ中・採用中' : 'ソロで試聴中（未採用）')
        : s.mute ? 'ミュート中' : audible ? '採用中' : '採用中（ソロで休み）';
    setText(v.st, now === 'waiting' ? '録音待ち' : now === 'error' ? '失敗' : s.solo ? 'ソロ中' : s.mute ? 'ミュート中' : '採用中');
    v.row.classList.toggle('off', !audible);
    v.row.classList.toggle('pick', isPicked('track', t.id));
    v.name.setAttribute('aria-pressed', isPicked('track', t.id));
    press(v.m, s.mute); press(v.s, s.solo);
    v.s.disabled = none;
    v.vol.show(s.vol); v.pan.show(s.pan);
    v.event.hidden = now !== 'ready';
    v.msg.hidden = now === 'ready' || now === 'idle';
    v.retry.hidden = now !== 'error';
    setText(v.msgText, { loading: '読み込み中…', waiting: '録音待ち', error: v.why || '読み込めませんでした' }[now] ?? '');
    if (t.liveUpdate) setText(info.live, { ready: '届きました', waiting: '録音待ち', error: '読み込み失敗', loading: '読み込み中' }[now] ?? '未読み込み');
  }
  if (info.update && !liveBusy) info.update.disabled = !ready();
  const all = Object.values(status);
  setText(info.audio, all.includes('loading') ? '読み込み中' : all.includes('idle') ? '未読み込み' : all.includes('error') ? '一部失敗' : '読み込み済み');
  setText($('adopted-n'), `${names.length}`);
  $('adopted-list').replaceChildren(...names.map((x) => el('li', '', x)));
  if (channel) refreshChannel();
  present?.draw();
  engine.apply(mix);
  drawTransport();
}

function drawWave(id) {
  const v = views[id], c = v.canvas, w = c.clientWidth, h = c.clientHeight;
  if (!v.peaks || !w) return;
  // 大きく拡大したときは、メモリを使いすぎないよう描く細かさに上限を付ける
  const dpr = Math.min(2, devicePixelRatio || 1), W = Math.min(4096, Math.round(w * dpr)), H = Math.round(h * dpr);
  if (c.width === W && c.height === H && v.drawn === v.peaks) return;
  v.drawn = v.peaks; c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#14181a';
  for (let x = 0; x < W; x++) {
    let p = 0;
    for (let i = Math.floor((x / W) * v.peaks.length), end = Math.max(i + 1, Math.floor(((x + 1) / W) * v.peaks.length)); i < end; i++) if (v.peaks[i] > p) p = v.peaks[i];
    const a = Math.max(1, p * (H - 4));
    g.fillRect(x, (H - a) / 2, 1, a);
  }
}

// ---------------- 再生 ----------------
const ready = () => Object.keys(engine.buffers).length > 0 && $('load').hidden;
function play() {
  if (!ready() || engine.playing) return;
  if ($('notice').textContent.includes('音が止まり')) notice('');
  follow.on = true;
  channel.peak = -Infinity;
  engine.play();
}
const toggle = () => (engine.playing ? engine.stop() : play());

const beats = () => spanBars(song) * song.beatsPerBar;
// 前後の小節を除いた、曲の全体が範囲に入っている
const isWhole = ({ from, to }) => { const w = songRange(song); return from <= w.from && to >= w.to; };
// 再生カーソルを置けるのは拍の頭だけ。x は曲全体を0〜1とした位置
const beatFrame = (x) => Math.round((Math.max(0, Math.min(beats() - 1, Math.round(x * beats()))) / beats()) * loader.loopFrames);
function applyCycle() {
  const { on, from, to } = state.cycle, f = (b) => Math.round((b / beats()) * loader.loopFrames);
  engine.setCycle({ on, from: f(from), to: f(to) });
}
function setCycle(c) { Object.assign(state.cycle, c); applyCycle(); changed(); }

function drawCycle({ on, from, to } = state.cycle) {
  const r = $('range'), all = beats();
  r.style.left = `${(from / all) * 100}%`; r.style.width = `${((to - from) / all) * 100}%`;
  r.classList.toggle('on', on);
  r.classList.toggle('whole', isWhole({ from, to }));
  [from, to].forEach((b, i) => {
    const n = r.children[i];
    n.setAttribute('aria-valuemin', 0); n.setAttribute('aria-valuemax', all); n.setAttribute('aria-valuenow', b);
    n.setAttribute('aria-valuetext', `${Math.floor(b / song.beatsPerBar) + 1 - preBars(song)}小節目 ${(b % song.beatsPerBar) + 1}拍`);
  });
}

// 帯の端：伸び縮み　帯の中：移動　帯の外（または全体が範囲のとき）：新しく描く
function buildCycle() {
  const band = $('cycle'), all = beats();
  let drag = null, lastTap = 0;
  // 拍で区切る。拍の幅が指やマウスで狙えないほど狭ければ、小節で区切る
  const unit = () => (band.clientWidth / all >= 9 ? 1 : song.beatsPerBar);
  const raw = (e) => { const r = band.getBoundingClientRect(); return Math.max(0, Math.min(all, ((e.clientX - r.left) / r.width) * all)); };
  const snap = (b, how = Math.round) => Math.max(0, Math.min(all, how(b / unit()) * unit()));
  band.addEventListener('pointerdown', (e) => {
    if (e.button || drag) return;
    band.setPointerCapture(e.pointerId);
    const { from, to } = state.cycle, px = band.clientWidth / all, x = raw(e);
    const grip = Math.min(e.pointerType === 'mouse' ? 7 : 20, ((to - from) * px) / 3);
    const near = (b) => Math.abs(x - b) * px <= grip;
    const mode = near(from) ? 'from' : near(to) ? 'to' : x > from && x < to && !isWhole(state.cycle) ? 'move' : 'new';
    drag = { id: e.pointerId, x, px: e.clientX, mode, from, to, next: null };
  });
  band.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id || (!drag.next && Math.abs(e.clientX - drag.px) < 4)) return;
    const u = unit(), x = raw(e);
    let { from, to } = drag;
    if (drag.mode === 'from') from = Math.min(snap(x), to - Math.min(u, to));
    else if (drag.mode === 'to') to = Math.max(snap(x), from + Math.min(u, all - from));
    else if (drag.mode === 'move') { const d = Math.max(-from, Math.min(all - to, Math.round((x - drag.x) / u) * u)); from += d; to += d; }
    else { from = snap(Math.min(x, drag.x), Math.floor); to = Math.max(from + u, snap(Math.max(x, drag.x), Math.ceil)); if (to > all) { to = all; from = Math.min(from, all - u); } }
    drag.next = { on: true, from, to };
    drawCycle(drag.next);
  });
  band.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { next } = drag; drag = null;
    if (next) { lastTap = 0; setCycle(next); return; }
    if (e.timeStamp - lastTap < 400) { lastTap = 0; setCycle({ on: true, ...songRange(song) }); return; }
    lastTap = e.timeStamp;
    setCycle({ on: !state.cycle.on });
  });
  band.addEventListener('pointercancel', () => { drag = null; drawCycle(); });
  [...$('range').children].forEach((n, i) => n.addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const { from, to } = state.cycle;
    setCycle(i ? { to: Math.max(from + 1, Math.min(all, to + d)) } : { from: Math.max(0, Math.min(to - 1, from + d)) });
  }));
}

function buildTransport() {
  $('tempo').append(el('span', '', `♩ ${song.bpm.toFixed(3)}`), el('span', '', `${song.beatsPerBar}/4`));
  for (let i = 1 - preBars(song); i <= spanBars(song) - preBars(song); i++) {
    const inside = i >= 1 && i <= song.bars;
    $('seek-bars').append(el('span', inside ? (i % 4 === 1 ? 'big' : '') : 'out', String(i)));
  }
  $('play').onclick = play;
  $('stop').onclick = () => engine.stop();
  // 1小節目へ。もう一度押すか、発表中なら、その前の小節の頭へ
  $('to-head').onclick = () => engine.seek(present.active || engine.position() === loader.head ? 0 : loader.head);
  $('loop').onclick = () => setCycle({ on: !state.cycle.on });
  buildCycle();

  const seek = $('seek');
  seek.setAttribute('aria-valuemin', 1 - preBars(song)); seek.setAttribute('aria-valuemax', spanBars(song) - preBars(song));
  let held = null;
  const at = (e) => { const r = seek.getBoundingClientRect(); return beatFrame((e.clientX - r.left) / r.width); };
  seek.addEventListener('pointerdown', (e) => { if (!ready() || e.button) return; seek.setPointerCapture(e.pointerId); dragPos = held = at(e); });
  seek.addEventListener('pointermove', (e) => { if (held !== null) dragPos = held = at(e); });
  seek.addEventListener('pointerup', () => { if (held !== null) engine.seek(held); held = dragPos = null; });
  seek.addEventListener('pointercancel', () => { held = dragPos = null; });
  seek.addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (!d || !ready()) return;
    e.preventDefault();
    engine.seek(beatFrame(engine.position() / loader.loopFrames + d / beats()));
  });

  // スペースキーは、どのボタンを選んでいても再生と一時停止に使う
  const isSpace = (e) => e.code === 'Space' && !e.target.closest?.('dialog');
  addEventListener('keydown', (e) => { if (isSpace(e)) { e.preventDefault(); if (!e.repeat) toggle(); } });
  addEventListener('keyup', (e) => { if (isSpace(e)) e.preventDefault(); });

  const frame = () => { drawPosition(); drawMeters(); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  setInterval(() => engine.tick(), 200);
}

// ---------------- 横の拡大 ----------------
let zoom = 1, laneW = 0, redraw;
const follow = { on: true, left: 0 }; // カーソルが画面から出たら、表示を送る
const viewW = () => $('scroll').clientWidth - $('corner').offsetWidth;
const maxZoom = () => Math.max(1, Math.min(8, 4800 / viewW()));
const cursorX = () => Math.min(1, (dragPos ?? engine.heard()) / loader.loopFrames) * laneW;

// hold は、拡大しても動かさない位置（グリッドの左端からの幅）。無ければ再生カーソル、見えていなければ中央
function setZoom(z, hold) {
  const sc = $('scroll'), view = viewW();
  if (view <= 0) return;
  laneW ||= view;
  if (hold === undefined) { const c = cursorX() - sc.scrollLeft; hold = c >= 0 && c <= view ? c : view / 2; }
  const at = (sc.scrollLeft + hold) / laneW;
  zoom = Math.max(1, Math.min(maxZoom(), z));
  laneW = Math.round(view * zoom);
  const barW = laneW / spanBars(song), dense = barW < 26;
  sc.style.setProperty('--lw', `${laneW}px`);
  sc.style.setProperty('--tw', `${laneW + $('corner').offsetWidth}px`);
  // 線の細かさ：狭いときは4小節と1小節、広いときは小節と拍
  sc.style.setProperty('--g1', dense ? '400%' : '100%');
  sc.style.setProperty('--g2', dense ? '100%' : barW / song.beatsPerBar >= 12 ? `${100 / song.beatsPerBar}%` : '50%');
  sc.classList.toggle('dense', dense);
  sc.scrollLeft = at * laneW - hold;
  follow.left = sc.scrollLeft;
  lastPos = -1;
  $('zoom').value = maxZoom() > 1 ? Math.log(zoom) / Math.log(maxZoom()) : 0;
  $('zoom').setAttribute('aria-valuetext', `${zoom.toFixed(1)}倍`);
  $('zoom-out').disabled = zoom <= 1; $('zoom-in').disabled = zoom >= maxZoom() - 0.001;
  drawBar();
  clearTimeout(redraw);
  redraw = setTimeout(() => { for (const t of song.tracks) drawWave(t.id); }, 80);
}

function drawBar() {
  const sc = $('scroll'), bar = $('hbar'), thumb = bar.firstElementChild;
  bar.classList.toggle('whole', zoom <= 1);
  thumb.style.width = `${100 / zoom}%`;
  thumb.style.left = `${(sc.scrollLeft / laneW) * 100}%`;
}

function buildZoom() {
  const sc = $('scroll'), bar = $('hbar');
  $('zoom').oninput = () => setZoom(maxZoom() ** +$('zoom').value);
  $('zoom-in').onclick = () => setZoom(zoom * 1.4);
  $('zoom-out').onclick = () => setZoom(zoom / 1.4);
  // Cubaseと同じ G と H のキー
  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('dialog')) return;
    if (e.code === 'KeyG') setZoom(zoom / 1.4);
    if (e.code === 'KeyH') setZoom(zoom * 1.4);
  });
  const inView = (x) => x - sc.getBoundingClientRect().left - $('corner').offsetWidth;
  // Ctrl（Command）を押しながらのホイールと、トラックパッドのピンチ
  sc.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(zoom * Math.exp(-Math.max(-50, Math.min(50, e.deltaY)) * 0.01), Math.max(0, inView(e.clientX)));
  }, { passive: false });
  // 2本指のピンチ
  let pinch = null;
  const gap = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  sc.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2) return;
    if (e.cancelable) e.preventDefault();
    pinch ??= { gap: gap(e.touches), zoom };
    setZoom(pinch.zoom * (gap(e.touches) / pinch.gap), Math.max(0, inView((e.touches[0].clientX + e.touches[1].clientX) / 2)));
  }, { passive: false });
  for (const n of ['touchend', 'touchcancel']) sc.addEventListener(n, () => { pinch = null; });
  sc.addEventListener('gesturestart', (e) => e.preventDefault());

  sc.addEventListener('scroll', drawBar, { passive: true });
  let drag = null;
  bar.addEventListener('pointerdown', (e) => { bar.setPointerCapture(e.pointerId); drag = { x: e.clientX, left: sc.scrollLeft }; });
  bar.addEventListener('pointermove', (e) => { if (drag) sc.scrollLeft = drag.left + ((e.clientX - drag.x) / bar.clientWidth) * laneW; });
  for (const n of ['pointerup', 'pointercancel']) bar.addEventListener(n, () => { drag = null; });
}

// 再生カーソルが画面の外に出たら、続きが見えるように送る。自分で横に動かして離れている間は送らない
function followCursor() {
  const sc = $('scroll'), view = viewW(), x = cursorX();
  const seen = () => x >= sc.scrollLeft - 1 && x <= sc.scrollLeft + view;
  if (sc.scrollLeft !== follow.left) follow.on = seen();
  else if (seen()) follow.on = true;
  else if (follow.on && dragPos === null) sc.scrollLeft = x - view * 0.03;
  follow.left = sc.scrollLeft;
}

function drawTransport() {
  $('play').disabled = $('stop').disabled = !ready();
  $('play').classList.toggle('lit', engine.playing);
  $('stop').classList.toggle('lit', !engine.playing);
  press($('play'), engine.playing);
  press($('loop'), state.cycle.on);
  drawCycle();
}

const clock = (s) => (s < 0 ? `−${clock(Math.ceil(-s))}` : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
function drawPosition() {
  const p = dragPos ?? engine.heard();
  if (p === lastPos) return;
  lastPos = p;
  followCursor();
  const x = Math.min(1, p / loader.loopFrames);
  // 小節. 拍. 16分音符. ティック（16分音符＝120）
  const ticks = Math.min(beats() * 480 - 1, Math.floor(x * beats() * 480 + 1e-3));
  const beat = Math.floor(ticks / 480), bar = Math.floor(beat / song.beatsPerBar) + 1 - preBars(song);
  setText($('bar'), `${bar}. ${(beat % song.beatsPerBar) + 1}. ${Math.floor((ticks % 480) / 120) + 1}. ${String(ticks % 120).padStart(3, '\u2007')}`);
  setText($('time'), `${clock((p - loader.head) / loader.rate)} / ${clock(song.bars * loader.barFrames / loader.rate)}`);
  $('seek').setAttribute('aria-valuenow', bar);
  $('seek').setAttribute('aria-valuetext', `${bar}小節目`);
  // 目盛りとグリッドは、どの行も同じ幅で並んでいる
  const shift = `translateX(${x * (laneW - 1.5)}px)`;
  for (const n of [$('seek-head'), $('filler').querySelector('i'), master.cursor]) n.style.transform = shift;
  for (const g of song.groups) {
    groupViews[g.id].cursor.style.transform = shift;
    if (state.groups[g.id].open) for (const t of rules.inGroup[g.id]) views[t.id].cursor.style.transform = shift;
  }
}

boot();
