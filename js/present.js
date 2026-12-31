// 発表（仕様書 6章）。学生の側は「発表用に出す」、前のパソコンの側は「発表を読み込む」。
import { encodeMix, decodeMix, hasMix, cleanName, NAME_MAX, ShareError } from './share.js';
import { songRange } from './rules.js';
import { mixKey } from './store.js';
import { qrcode } from '../lib/qrcode.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };

// app：main.js から借りるもの
export function makePresent(app) {
  const { song, state, rules, engine } = app;
  const key = () => `${mixKey(song, app.session())}:shows`;
  const shows = [];        // 読み込んだ編曲 { name, mix, code }
  let now = null;          // 表示中の編曲
  let mine = null;         // 退避した、この端末で作業中の編曲

  // ---- 学生の側 ----
  function drawCode() {
    const url = `${location.href.split('#')[0]}#${encodeMix(song, state, $('give-name').value, app.session())}`;
    const qr = qrcode(0, 'L');
    qr.addData(url); qr.make();
    const n = qr.getModuleCount(), px = 8, c = $('give-qr'), g = c.getContext('2d');
    c.width = c.height = (n + 8) * px; // まわりに4マスの余白が要る
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#000';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) g.fillRect((x + 4) * px, (y + 4) * px, px, px);
    $('give-url').value = url;
    $('give-title').textContent = cleanName($('give-name').value) || '名前なし';
  }
  const step = (made) => { $('give-form').hidden = made; $('give-done').hidden = !made; $('give-copied').textContent = ''; };

  $('give-name').maxLength = NAME_MAX;
  $('give').onclick = () => {
    $('present-dialog').close();
    $('give-solo').hidden = !rules.anySolo();
    step(false); $('give-dialog').showModal();
  };
  $('give-form').onsubmit = (e) => { e.preventDefault(); drawCode(); step(true); };
  $('give-back').onclick = () => step(false);
  $('give-copy').onclick = async () => {
    try { await navigator.clipboard.writeText($('give-url').value); $('give-copied').textContent = 'コピーしました。'; }
    catch { $('give-url').focus(); $('give-url').select(); $('give-copied').textContent = '自動でコピーできませんでした。選ばれているURLを、自分でコピーしてください。'; }
  };

  // ---- 前のパソコンの側：一覧と表示 ----
  const store = () => { try { localStorage.setItem(key(), JSON.stringify(shows.map((s) => s.code))); } catch { /* 保存できなくても使える */ } };
  // 一覧も回ごとに分ける。回を選んだときに呼ばれる
  function reload() {
    shows.length = 0;
    try {
      for (const code of JSON.parse(localStorage.getItem(key())) ?? []) {
        try { shows.push(decodeMix(song, code)); } catch { /* 曲の設定が変わって読めなくなったもの */ }
      }
    } catch { /* 保存なし */ }
  }

  function put(from) {
    state.master = from.master;
    for (const id in from.groups) Object.assign(state.groups[id], from.groups[id]);
    for (const id in from.tracks) Object.assign(state.tracks[id], from.tracks[id]);
    if (from.cycle) Object.assign(state.cycle, from.cycle);
    app.applyCycle();
  }

  function show(item) {
    if (!mine) {
      app.saveNow(); // 作業中の編曲を保存してから退避する。発表中は保存しない
      mine = structuredClone(state);
      engine.stop();
    }
    now = item;
    document.body.classList.add('showing');
    put({ ...item.mix, cycle: { on: true, ...songRange(song) } });
    // 使っているトラックのあるフォルダだけを開く
    for (const g of song.groups) state.groups[g.id].open = rules.inGroup[g.id].some((t) => !state.tracks[t.id].mute);
    $('scroll').scrollTop = 0;
    engine.seek(0); // 1小節前から。鳴らしている途中なら、次の編曲が頭から続けて鳴る
    app.refresh();
  }

  // 名前と採用したトラックの名前だけを、大きく出す
  function big(on) { document.body.classList.toggle('big', on); $('show-big').setAttribute('aria-pressed', on); $('show-big').textContent = on ? 'アレンジウィンドウを出す' : 'トラック名を大きく出す'; }
  $('show-big').onclick = () => big(!document.body.classList.contains('big'));

  function leave() {
    if (!mine) return;
    engine.stop();
    put(mine);
    mine = now = null;
    document.body.classList.remove('showing'); big(false);
    if (hasMix(location.hash)) { try { history.replaceState(null, '', location.href.split('#')[0]); } catch { /* 残っても、開き直したときにまた出るだけ */ } }
    app.refresh();
  }

  // 一覧に加える。同じものが既にあれば、それを返す
  function add(text) {
    const item = decodeMix(song, text);
    // 回が違うと別のギターで鳴ってしまうので、混ぜない
    if (item.session !== app.session()) {
      const name = song.sessions?.[item.session - 1];
      throw new ShareError(name ? `${name}の編曲です。今は${song.sessions[app.session() - 1]}を開いています。ページを開き直して、${name}を選んでから読み込んでください。` : '講座の回が分からない編曲です。学生の画面を開き直して、もう一度「発表用に出す」を押してください。');
    }
    const old = shows.find((s) => s.code === item.code);
    if (old) return { item: old };
    shows.push(item); store();
    return { item };
  }
  function remove(item) {
    const i = shows.indexOf(item);
    shows.splice(i, 1); store();
    if (item !== now) draw();
    else if (shows.length) show(shows[Math.min(i, shows.length - 1)]);
    else leave();
  }

  function draw() {
    if (!now) return;
    $('show-name').textContent = $('show-title').textContent = now.name || '名前なし';
    let count = 0;
    $('show-tracks').replaceChildren(...song.groups.flatMap((g, i) => {
      const list = rules.inGroup[g.id].filter((t) => !state.tracks[t.id].mute);
      if (!list.length) return [];
      const box = el('li'), names = el('div');
      box.style.setProperty('--c', app.colors[i % app.colors.length]);
      for (const t of list) {
        const on = rules.adopted(t);
        if (on) count++;
        names.append(el('b', on ? '' : 'none', on ? t.name : `${t.name}（${app.status[t.id] === 'waiting' ? '録音待ち' : '読み込み失敗'}）`));
      }
      box.append(el('span', '', g.name), names);
      return [box];
    }));
    $('show-count').textContent = `採用したトラック ${count}`;
    $('show-tracks').className = count > 20 ? 'many' : count > 12 ? 'some' : '';
    $('show-list').replaceChildren(...shows.map((s, i) => {
      const li = el('li'), b = el('button', 'go'), x = el('button', 'del', '×');
      b.append(el('span', '', String(i + 1)), el('span', '', s.name || '名前なし'));
      if (s === now) b.setAttribute('aria-current', 'true');
      b.onclick = () => show(s); // 表示中のものを押すと、読み込んだときの状態に戻る
      x.setAttribute('aria-label', `${s.name || '名前なし'}を一覧から消す`);
      x.onclick = () => remove(s);
      li.append(b, x);
      return li;
    }));
  }

  // ---- 前のパソコンの側：カメラとURLでの読み込み ----
  const video = $('scan-video');
  let stream = null, turn = 0, last = '';
  const say = (s) => { $('scan-msg').textContent = s; };

  function take(text) {
    try {
      const { item } = add(text);
      // すぐにその編曲のアレンジウィンドウを出す。前の発表が鳴っていれば止める
      engine.stop();
      show(item);
      $('scan-dialog').close();
      return true;
    } catch (e) {
      if (!(e instanceof ShareError)) throw e;
      say(e.message);
      return false;
    }
  }

  async function startCamera() {
    const my = ++turn;
    video.hidden = true; last = ''; say('カメラを準備しています…');
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera');
      const [s] = await Promise.all([
        navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } } }),
        import('../lib/jsQR.js'),
      ]);
      if (my !== turn) { for (const t of s.getTracks()) t.stop(); return; } // 待つ間に閉じられた
      stream = s;
      // 前のパソコンのカメラは、鏡のように映すと位置を合わせやすい
      video.classList.toggle('mirror', s.getVideoTracks()[0].getSettings().facingMode !== 'environment');
      video.srcObject = s; video.hidden = false;
      await video.play();
      say('スマホのQRコードを、カメラに映してください。');
      scan(my);
    } catch (e) {
      if (my !== turn) return;
      console.warn(e);
      stopCamera();
      say(e.name === 'NotAllowedError' ? 'カメラの使用が許可されていません。ブラウザの設定で許可するか、下の欄にURLを貼り付けてください。'
        : 'カメラを使えませんでした。下の欄にURLを貼り付けてください。');
    }
  }
  function stopCamera() {
    turn++;
    for (const t of stream?.getTracks() ?? []) t.stop();
    stream = null; video.srcObject = null; video.hidden = true;
  }
  const canvas = document.createElement('canvas'), g = canvas.getContext('2d', { willReadFrequently: true });
  function scan(my) {
    if (my !== turn) return;
    const k = Math.min(1, 1000 / Math.max(video.videoWidth, video.videoHeight, 1));
    const w = Math.round(video.videoWidth * k), h = Math.round(video.videoHeight * k);
    if (w && h) {
      canvas.width = w; canvas.height = h;
      g.drawImage(video, 0, 0, w, h);
      const hit = self.jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data;
      if (hit && hit !== last) { last = hit; take(hit); }
    }
    setTimeout(scan, 150, my);
  }

  function openScan() {
    $('scan-url').value = '';
    $('scan-dialog').showModal();
    startCamera();
  }
  $('scan-dialog').addEventListener('close', stopCamera);
  $('scan-form').onsubmit = (e) => { e.preventDefault(); if (take($('scan-url').value)) $('scan-url').value = ''; };
  $('show-add').onclick = openScan;
  $('show-exit').onclick = leave;
  $('take').onclick = () => {
    $('present-dialog').close();
    if (shows.length) show(shows[0]); else openScan();
  };
  $('present').onclick = () => $('present-dialog').showModal();
  for (const b of document.querySelectorAll('dialog [data-close]')) b.onclick = () => b.closest('dialog').close();

  // 発表用のURLを開いたとき
  function openHash() {
    if (!hasMix(location.hash)) return;
    try {
      const { session } = decodeMix(song, location.hash);
      if (song.sessions?.[session - 1]) app.offerSession(session); // 読み込む前なら、URLの回に合わせる
      show(add(location.hash).item);
    } catch (e) { if (!(e instanceof ShareError)) throw e; app.notice(e.message); }
  }
  addEventListener('hashchange', openHash);

  return { get active() { return !!mine; }, draw, openHash, reload, leave };
}
