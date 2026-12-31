// song.json の読み込みと、書き間違いの検査（仕様書 4.2）

// 画面に出す範囲。曲の頭を1小節目と数え、その前に preBars、後ろに postBars を足す
export const preBars = (song) => song.preBars ?? 0;
export const spanBars = (song) => preBars(song) + song.bars + (song.postBars ?? 0);

export class SongError extends Error {
  constructor(list) { super(list.join('\n')); this.list = list; }
}

export function parseSong(text) {
  text = text.replace(/^\uFEFF/, '');
  let data;
  try { data = JSON.parse(text); } catch { throw new SongError([syntaxMessage(text)]); }
  const errors = check(data);
  if (errors.length) throw new SongError(errors);
  return data;
}

// ブラウザによってJSONのエラー文が違い、場所が出ないこともあるので、自分で場所を探す。
function syntaxMessage(s) {
  let i = 0;
  const fail = (msg, at = i) => { throw { msg, at }; };
  const ws = () => { while (/[ \t\r\n]/.test(s[i] ?? '')) i++; };
  const lastEnd = () => { let j = i - 1; while (j > 0 && /\s/.test(s[j])) j--; return j; };
  const string = () => {
    const start = i++;
    for (; ; i++) {
      if (i >= s.length || s[i] === '\n') fail('文字列を閉じる " がありません', start);
      if (s[i] === '\\') {
        if (!/^\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/.test(s.slice(i, i + 6))) fail('\\ の使い方が正しくありません（\\ そのものは \\\\ と書きます）');
        i++;
      } else if (s[i] === '"') { i++; return; }
      else if (s[i] < ' ') fail('文字列の中に、タブなどの使えない文字があります');
    }
  };
  const value = () => {
    ws();
    const c = s[i];
    if (c === undefined) fail('途中で終わっています。} や ] が足りないかもしれません');
    if (c === '"') return string();
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      i++; ws();
      if (s[i] === close) { i++; return; }
      for (; ;) {
        ws();
        if (c === '{') {
          if (s[i] === close) fail(`最後の項目の後ろに、余分な , があります`, lastEnd());
          if (s[i] === undefined) fail('途中で終わっています。} が足りないかもしれません');
          if (s[i] !== '"') fail(/[“”＂]/.test(s[i]) ? '全角の " が使われています。半角の " にしてください' : '項目名は半角の " で囲んでください');
          string(); ws();
          if (s[i] !== ':') fail(s[i] === '：' ? '全角の ： が使われています。半角の : にしてください' : '項目名の後ろに : がありません');
          i++;
        } else if (s[i] === close) fail('最後の項目の後ろに、余分な , があります', lastEnd());
        value(); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === close) { i++; return; }
        if (s[i] === undefined) fail(`途中で終わっています。${close} が足りないかもしれません`);
        if (/[，、]/.test(s[i])) fail('全角の区切りが使われています。半角の , にしてください');
        fail('項目の後ろに , がありません', lastEnd());
      }
    }
    const m = /^(-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null)(?![\w.+-])/.exec(s.slice(i, i + 40));
    if (!m) fail(/[“”＂]/.test(c) ? '全角の " が使われています。半角の " にしてください' : '値の書き方が正しくありません（文字は " で囲み、数字は半角。+ は付けません）');
    i += m[0].length;
  };
  try {
    value(); ws();
    if (i < s.length) fail('最後の } の後ろに、余分な文字があります');
  } catch (e) {
    if (e.at === undefined) throw e;
    const before = s.slice(0, e.at).split('\n');
    const line = s.split('\n')[before.length - 1].trim().slice(0, 60);
    return `${before.length}行目：${e.msg}${line ? `\n　→ ${line}` : ''}`;
  }
  return '書き方に誤りがあります';
}

function check(d) {
  const e = [];
  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  const isStr = (x) => typeof x === 'string' && x.trim() !== '';
  if (!isObj(d)) return ['全体を { } で囲んでください'];
  const num = (o, key, where, min, max, { optional = false, int = false } = {}) => {
    const v = o[key];
    if (v === undefined && optional) return;
    if (typeof v !== 'number') e.push(`${where}「${key}」に数字を書いてください${typeof v === 'string' ? '（" で囲まない）' : ''}`);
    else if (v < min || v > max) e.push(`${where}「${key}」は ${min}〜${max} にしてください（今は ${v}）`);
    else if (int && !Number.isInteger(v)) e.push(`${where}「${key}」は整数にしてください（今は ${v}）`);
  };
  const bool = (o, key, where) => {
    if (o[key] !== undefined && typeof o[key] !== 'boolean') e.push(`${where}「${key}」は true か false にしてください（" で囲まない）`);
  };
  const idOk = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);

  if (!idOk(d.id)) e.push('「id」に、半角の英数字と - _ だけで曲のIDを書いてください');
  if (!isStr(d.title)) e.push('「title」に曲名を書いてください');
  num(d, 'bpm', '', 20, 400);
  num(d, 'beatsPerBar', '', 1, 16, { int: true });
  num(d, 'bars', '', 1, 400, { int: true });
  num(d, 'preBars', '', 0, 8, { optional: true, int: true });
  num(d, 'postBars', '', 0, 8, { optional: true, int: true });
  num(d, 'masterTrimDb', '', -60, 0, { optional: true });
  num(d, 'sampleRate', '', 22050, 96000, { optional: true, int: true });

  // 講座の回。回ごとに別のギターを使うときに書く
  const many = d.sessions !== undefined;
  if (many && !(Array.isArray(d.sessions) && d.sessions.length && d.sessions.length < 100 && d.sessions.every(isStr))) e.push('「sessions」は ["1回目", "2回目"] のように書いてください');

  const groups = new Set();
  if (!Array.isArray(d.groups) || !d.groups.length) e.push('「groups」にグループを1つ以上書いてください');
  else d.groups.forEach((g, i) => {
    const w = `グループの${i + 1}番目：`;
    if (!isObj(g)) return e.push(`${w}{ } で囲んでください`);
    if (!idOk(g.id)) e.push(`${w}「id」に、半角の英数字と - _ だけでIDを書いてください`);
    else if (groups.has(g.id)) e.push(`${w}「id」の ${g.id} が、ほかのグループと重なっています`);
    else groups.add(g.id);
    if (!isStr(g.name)) e.push(`${w}「name」に名前を書いてください`);
  });

  const ids = new Set();
  if (!Array.isArray(d.tracks) || !d.tracks.length) e.push('「tracks」にトラックを1つ以上書いてください');
  else d.tracks.forEach((t, i) => {
    if (!isObj(t)) return e.push(`トラックの${i + 1}番目：{ } で囲んでください`);
    const w = `トラックの${i + 1}番目${isStr(t.name) ? `（${t.name}）` : ''}：`;
    if (!idOk(t.id)) e.push(`${w}「id」に、半角の英数字と - _ だけでIDを書いてください`);
    else if (ids.has(t.id)) e.push(`${w}「id」の ${t.id} が、ほかのトラックと重なっています`);
    else ids.add(t.id);
    if (!isStr(t.name)) e.push(`${w}「name」に名前を書いてください`);
    if (!groups.has(t.group)) e.push(`${w}「group」の ${t.group ?? '（空欄）'} が、「groups」にありません`);
    if (!isStr(t.file)) e.push(`${w}「file」に音源の場所を書いてください`);
    else if (!/\.(mp3|wav)$/i.test(t.file)) e.push(`${w}「file」は .mp3 か .wav にしてください（今は ${t.file}）`);
    else if (t.file.includes('{回}') !== (many && t.liveUpdate === true)) {
      e.push(many && t.liveUpdate ? `${w}「file」に {回} を入れてください（例：audio/gt-cons-{回}.wav）` : `${w}「file」の {回} は、「sessions」があるときの「liveUpdate」のトラックだけで使えます`);
    }
    num(t, 'startBar', w, -8, 400, { optional: true, int: true });
    num(t, 'volumeDb', w, -60, 6, { optional: true });
    num(t, 'pan', w, -100, 100, { optional: true });
    bool(t, 'required', w);
    bool(t, 'liveUpdate', w);
  });
  return e;
}
