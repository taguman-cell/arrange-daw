// 実行：node --test tests/unit.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initialState, makeRules } from '../js/rules.js';
import { parseSong, SongError } from '../js/song.js';

import { encodeMix, decodeMix, ShareError } from '../js/share.js';

const text = readFileSync(new URL('../song.json', import.meta.url), 'utf8');
const mini = {
  groups: [{ id: 'a' }, { id: 'b' }],
  tracks: [{ id: 'a1', group: 'a', required: true }, { id: 'a2', group: 'a' }, { id: 'b1', group: 'b', required: true }, { id: 'b2', group: 'b' }],
};
const setup = (missing = () => false) => {
  const s = initialState(mini), r = makeRules(mini, s, missing);
  return { s, r, on: () => { r.tidy(); return mini.tracks.filter((t) => r.audible(t)).map((t) => t.id).join(); } };
};

test('最初は必須トラックだけが鳴る', () => assert.equal(setup().on(), 'a1,b1'));
test('ミュート中のトラックも、ソロなら鳴る。採用は変わらない', () => {
  const { s, r, on } = setup();
  s.tracks.a2.solo = true;
  assert.equal(on(), 'a2'); assert.equal(r.adoptedIn('a'), 1); assert.equal(r.adoptedIn('b'), 1);
  s.tracks.b1.solo = true;
  assert.equal(on(), 'a2,b1');
});
test('録音待ちのトラックは、鳴らず、採用にも数えない', () => {
  const { s, r, on } = setup((id) => id === 'a1');
  s.tracks.a1.solo = true;
  assert.equal(on(), 'b1'); assert.equal(r.adoptedIn('a'), 0);
});

const errorOf = (s) => { try { parseSong(s); } catch (e) { assert.ok(e instanceof SongError); return e.message; } assert.fail('誤りが見つかるはず'); };
test('今の song.json は正しい', () => assert.equal(parseSong(text).tracks.length, 31));
test('song.json の書き間違いは、行番号を付けて知らせる', () => {
  const line = (s) => +/^(\d+)行目/.exec(errorOf(s))[1];
  const m = (a, b) => { assert.ok(text.includes(a)); return text.replace(a, b); };
  assert.equal(line(m('"bpm": 150,', '"bpm": 150')), 4);
  assert.match(errorOf(m('"bpm": 150,', '"bpm": 150，')), /4行目.*全角/);
  assert.match(errorOf(m('"bpm":', '”bpm”:')), /4行目.*全角/);
  assert.match(errorOf(m('仮メロ"', '仮メロ')), /行目/);
  assert.match(errorOf(text.replace(/\}\n  \]\n\}/, '},\n  ]\n}')), /余分な ,/);
  assert.match(errorOf(text.trimEnd().slice(0, -1)), /足りない/);
});
test('song.json の中身の誤りは、どのトラックかを知らせる', () => {
  const d = JSON.parse(text);
  d.tracks[2].group = 'x'; d.tracks[3].pan = 120; d.tracks[5].id = 't01'; d.bars = '16';
  const e = errorOf(JSON.stringify(d));
  assert.match(e, /3番目（仮ベース）.*group/); assert.match(e, /4番目（仮ドラム）.*pan/);
  assert.match(e, /6番目.*重なって/);
  const f = (g) => { const x = JSON.parse(text); g(x, x.tracks.find((t) => t.liveUpdate)); return errorOf(JSON.stringify(x)); };
  assert.match(f((x) => { x.sessions = '1回目'; }), /sessions/); assert.match(f((x, t) => { t.file = 'audio/a.wav'; }), /Gt Cons.*\{回\} を入れて/); assert.match(f((x) => { delete x.sessions; }), /Gt Cons.*だけで使えます/); assert.match(e, /bars/);
});

test('サイクル範囲の初期値は、前後の小節を除いた曲の全体', () => {
  assert.deepEqual(initialState(parseSong(text)).cycle, { on: true, from: 4, to: 68 });
  const old = JSON.parse(text); delete old.preBars; delete old.postBars;
  assert.deepEqual(initialState(old).cycle, { on: true, from: 0, to: 64 });
});
test('発表用のデータは、設定をそのまま戻せる。ソロは入らない', () => {
  const song = parseSong(text);
  for (let n = 0; n < 200; n++) {
    const s = initialState(song), vol = () => [0, 6, -59.9, -Infinity, (Math.floor(Math.random() * 650) - 590) / 10][Math.floor(Math.random() * 5)];
    s.master = vol();
    for (const g of Object.values(s.groups)) g.vol = vol();
    for (const t of Object.values(s.tracks)) Object.assign(t, { vol: vol(), pan: Math.floor(Math.random() * 201) - 100, mute: Math.random() < 0.5, solo: Math.random() < 0.5 });
    const d = decodeMix(song, `https://example.com/a/#${encodeMix(song, s, '3班 🎸', 2)}`);
    assert.equal(d.session, 2);
    assert.equal(d.name, '3班 🎸'); assert.equal(d.mix.master, s.master);
    for (const id in s.groups) assert.equal(d.mix.groups[id].vol, s.groups[id].vol);
    for (const id in s.tracks) assert.deepEqual(d.mix.tracks[id], { ...s.tracks[id], solo: false });
  }
});
test('発表用のURLが違うときは、理由を知らせる。名前や並び順を変えても読める', () => {
  const song = parseSong(text), s = initialState(song), code = encodeMix(song, s, 'あ'), changed = (f) => { const x = structuredClone(song); f(x); return x; };
  const why = (sg, c, re) => assert.throws(() => decodeMix(sg, c), (e) => e instanceof ShareError && re.test(e.message));
  why(song, 'https://example.com/', /発表用のURLではありません/); why(song, '', /発表用のURLではありません/);
  why(song, code.replace('p1.', 'p2.'), /新しい形式/);
  for (let i = 1; i < 12; i++) why(song, code.slice(0, -i), /途中で切れて/);
  why(changed((x) => { x.id = 'other'; }), code, /別の曲/);
  why(changed((x) => { x.tracks.pop(); }), code, /トラックが変わって/);
  assert.equal(decodeMix(changed((x) => { x.tracks.reverse(); x.tracks[0].name = '別名'; }), code).mix.tracks.t01.mute, false);
  assert.equal(decodeMix(song, encodeMix(song, s, '  ')).name, '');
});
