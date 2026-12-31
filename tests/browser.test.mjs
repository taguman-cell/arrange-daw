// 実際のブラウザで、画面の操作と音を確かめる。実行：node tests/browser.test.mjs
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { serve } from './server.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const song = JSON.parse(readFileSync(new URL('../song.json', import.meta.url)));
const browser = await chromium.launch({ args: ['--autoplay-policy=user-gesture-required'] });
const results = [], tmp = mkdtempSync(join(tmpdir(), 'daw-'));
// 一度に走らせるのは5つまで。多すぎると、音源の展開が重なって時間切れになる
let busy = 0; const queue = [];
async function run(name, fn, { override = {}, ...ctxOpt } = {}) {
  if (process.argv[2] && !name.includes(process.argv[2])) return; // 名前の一部を付けて実行すると、それだけ走る
  if (busy >= 5) await new Promise((r) => queue.push(r)); else busy++;
  const log = [], s = await serve(0, override, log), ctx = await browser.newContext(ctxOpt), page = await ctx.newPage();
  page.setDefaultTimeout(15000); const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  try { const note = await fn(page, s.url, { log, override, ctx }); assert.deepEqual(errs, []); results.push(`合格  ${name}${note ? ` … ${note}` : ''}`); }
  catch (e) { results.push(`不合格 ${name}\n${e.stack}`); process.exitCode = 1; }
  await ctx.close(); s.srv.close();
  if (queue.length) queue.shift()(); else busy--;
}
// 回を選んで、音源を読み込む
const begin = async (page, n = 1) => { await page.locator('#session-list button').nth(n - 1).click(); await page.click('#load-btn'); };
const load = async (page, url) => { await page.goto(url); await begin(page); await page.waitForSelector('#play:not([disabled])', { timeout: 60000 }); };
const row = (page, name) => page.locator('.t').filter({ has: page.getByRole('button', { name: `${name}のミュート`, exact: true }) });
const pos = (page) => page.locator('#time').textContent().then((t) => { const m = /^(−?)(\d+):(\d+)/.exec(t); return (m[1] ? -1 : 1) * (m[2] * 60 + +m[3]); });
const playing = (page) => page.locator('#play').getAttribute('aria-pressed').then((x) => x === 'true');

await Promise.all([
  run('MP3とWAVのずれが5ミリ秒以内', async (page, url) => {
    await page.goto(`${url}check.html`); await page.click('#go');
    await page.getByText(/^結果/).waitFor();
    const t = await page.locator('#out').innerText();
    assert.match(t, /結果：合格/);
    return t.match(/[\d.-]+ミリ秒/g).join(' / ');
  }),

  run('頭の無音の長さがファイルごとに違う端末でも、補正でそろう', async (page, url, { override }) => {
    // iPhoneで起きた、MP3の種類によって576サンプル（13.1ミリ秒）ずれる状態を作る
    const raw = (f, ch, k, extra) => execFileSync('ffmpeg', ['-v', 'error', '-i', fileURLToPath(new URL(`../audio/check/${f}`, import.meta.url)),
      '-af', `adelay=${extra}S:all=1`, '-ac', ch, '-b:a', `${k}k`, '-write_xing', '0', '-f', 'mp3', '-'].map(String));
    override['/audio/check/mono80.mp3'] = raw('mono80.mp3', 1, 80, 0);
    override['/audio/check/stereo128.mp3'] = raw('stereo128.mp3', 2, 128, 576);
    override['/audio/check/stereo160.mp3'] = raw('stereo160.mp3', 2, 160, 100);
    await page.goto(`${url}check.html`); await page.click('#go');
    await page.getByText(/^結果/).waitFor();
    const t = await page.locator('#out').innerText();
    assert.match(t, /結果：合格/);
    const before = [...t.matchAll(/補正前 ([\d.-]+)/g)].map((m) => +m[1]);
    assert.ok(Math.abs(before[1] - before[0] - 13.06) < 0.1, t);
    return t.match(/[\d.-]+ミリ秒/g).join(' / ');
  }),

  run('30トラックを10分間（24周）ループしても、ずれない', async (page, url) => {
    await page.goto(`${url}check.html`);
    const r = await page.evaluate(async (song) => {
      const { Loader } = await import('./js/loader.js');
      const l = new Loader(song, {}), N = l.loopFrames, sr = l.rate, loops = 24;
      const mk = () => { const b = new AudioBuffer({ length: N + sr, sampleRate: sr }); b.getChannelData(0)[1000] = 1; return b; };
      const c = new OfflineAudioContext(1, N * loops, sr);
      for (let i = 0; i < 30; i++) { const s = new AudioBufferSourceNode(c, { buffer: mk(), loop: true, loopEnd: N / sr }); s.connect(c.destination); s.start(0, 0); }
      const d = (await c.startRendering()).getChannelData(0);
      const bad = []; let hits = 0;
      for (let i = 0; i < d.length; i++) if (d[i] !== 0) { hits++; if (i % N !== 1000 || Math.abs(d[i] - 30) > 0.01) bad.push([i, d[i]]); }
      return { hits, bad: bad.slice(0, 5), sec: d.length / sr };
    }, song);
    assert.equal(r.hits, 24); assert.deepEqual(r.bad, []);
    return `${r.sec}秒`;
  }),

  run('再生中の移動・サイクル範囲の変更・停止の後も、ずれない', async (page, url) => {
    await page.goto(`${url}check.html`);
    // 同じ雑音と、その上下を逆にしたものを重ねる。ずれがなければ、ずっと無音になる。
    await page.evaluate(async () => {
      const { Engine } = await import('./js/engine.js');
      const song = { masterTrimDb: 0, groups: [{ id: 'g' }], tracks: ['a', 'b', 'ref'].map((id) => ({ id, group: 'g' })) };
      const N = 44100 * 2, e = new Engine(song, 44100, N);
      const a = new AudioBuffer({ length: N + 9000, sampleRate: 44100 }), b = new AudioBuffer({ length: N, sampleRate: 44100 });
      for (let i = 0; i < N; i++) { const x = Math.random() * 0.4 - 0.2; a.getChannelData(0)[i] = x; b.getChannelData(0)[i] = -x; }
      e.setBuffer('a', a); e.setBuffer('b', b);
      const mix = (a, b) => e.apply({ master: 1, groups: { g: 1 }, tracks: { a: { gain: a, pan: 0 }, b: { gain: b, pan: 0 }, ref: { gain: 0, pan: 0 } } });
      mix(1, 1);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.go = async () => {
        await e.play();
        const an = new AnalyserNode(e.ctx, { fftSize: 32768 }); e.nodes.master.connect(an);
        const buf = new Float32Array(32768); let max = 0;
        const look = () => { an.getFloatTimeDomainData(buf); for (const x of buf) max = Math.max(max, Math.abs(x)); };
        const timer = setInterval(look, 300);
        await wait(2600); e.seek(30001); await wait(300); e.setCycle({ on: false, from: 0, to: N }); await wait(200);
        // 範囲（0.2〜0.5秒）の手前から再生し、範囲の中を繰り返すこと
        e.setCycle({ on: true, from: 8820, to: 22050 }); e.seek(1000); await wait(900);
        const inside = [];
        for (let i = 0; i < 30; i++) { inside.push(e.position()); await wait(17); }
        e.stop(); const back = e.position(); await wait(100);
        // 範囲より後ろから始めると繰り返さず、最後まで行くと始めた位置に戻る
        e.seek(N - 9000); await e.play(); await wait(700); e.tick(); const ended = [e.playing, e.position()];
        e.setCycle({ on: true, from: 0, to: N }); await e.play();
        e.stop(); await wait(100); await e.play(); await wait(200);
        for (let i = 0; i < 5; i++) { e.seek(i * 7919); await wait(60); }
        await wait(2200); look(); const synced = max;
        clearInterval(timer);
        max = 0; mix(1, 0); await wait(800); look(); // 片方だけなら鳴る（測り方が正しいことの確認）
        return { synced, alone: max, min: Math.min(...inside), max: Math.max(...inside), back, ended };
      };
      document.getElementById('go').onclick = () => { window.res = window.go(); };
    });
    await page.click('#go');
    const r = await page.evaluate(() => window.res);
    assert.ok(r.synced < 1e-5, JSON.stringify(r)); assert.ok(r.alone > 0.1, JSON.stringify(r));
    assert.ok(r.min >= 8820 && r.max < 22050 && r.max - r.min > 8000, JSON.stringify(r));
    assert.equal(r.back, 1000); assert.deepEqual(r.ended, [false, 88200 - 9000]);
    return `残った音 ${r.synced}`;
  }),

  run('モノラルもステレオも元の大きさで鳴る。リミッターは普段働かない', async (page, url) => {
    await page.goto(`${url}check.html`);
    const r = await page.evaluate(async () => {
      const { buildMixer, trackGain } = await import('./js/engine.js');
      const out = {};
      for (const ch of [1, 2]) for (const amp of [0.05, 0.7, 6]) {
        const c = new OfflineAudioContext(2, 44100, 44100), song = { masterTrimDb: 0, groups: [{ id: 'g' }], tracks: [{ id: 't', group: 'g' }] };
        const m = buildMixer(c, song), b = new AudioBuffer({ length: 44100, sampleRate: 44100, numberOfChannels: ch });
        for (let k = 0; k < ch; k++) b.getChannelData(k).forEach((_, i, d) => { d[i] = amp * Math.sin(i * 0.06); });
        m.tracks.t.gain.gain.value = trackGain(0, true, b);
        const s = new AudioBufferSourceNode(c, { buffer: b }); s.connect(m.tracks.t.gain); s.start();
        const o = await c.startRendering();
        out[`${ch}ch/${amp}`] = [0, 1].map((k) => Math.max(...o.getChannelData(k).subarray(22050)));
      }
      return out;
    });
    for (const ch of [1, 2]) {
      for (const amp of [0.05, 0.7]) for (const p of r[`${ch}ch/${amp}`]) assert.ok(Math.abs(20 * Math.log10(p / amp)) < 0.05, JSON.stringify(r));
      for (const p of r[`${ch}ch/6`]) assert.ok(p <= 1, JSON.stringify(r));
    }
    return JSON.stringify(r);
  }),

  run('初回の表示、M/S、保存、2回目は通信しない', async (page, url, { log }) => {
    await page.goto(url); await page.waitForSelector('#load-btn:visible');
    await page.waitForTimeout(300);
    assert.ok(!log.some((p) => /\.(mp3|wav)$/.test(p)), '開いただけで音源を読み込んでいる');
    assert.match(await page.locator('#load-text').textContent(), /11\.0MB/);
    await begin(page); await page.waitForSelector('#play:not([disabled])', { timeout: 60000 });
    assert.deepEqual(await page.locator('#adopted-list li').allTextContents(), ['仮メロ', '仮ハモ', '仮ベース', '仮ドラム']);
    assert.equal(await page.locator('.t:visible').count(), 0, '最初は閉じている');

    await page.getByRole('button', { name: /^仮ギター \d/ }).click();
    assert.match(await row(page, 'Gt Cons').innerText(), /録音待ち/);
    const g1 = row(page, '仮ギター1');
    await g1.locator('.s').click(); await g1.locator('.name').click(); assert.match(await page.locator('#info').innerText(), /ソロで試聴中（未採用/);
    await page.click('#play'); await page.waitForTimeout(2300);
    assert.notEqual(await page.locator('.c-peak').textContent(), '−∞', 'メーターが動く');
    assert.equal(await playing(page), true); assert.ok(await pos(page) >= 1, '再生位置が進む');
    await g1.locator('.s').click(); await g1.locator('.m').click();
    assert.match(await page.locator('.fold').nth(4).innerText(), /1\/6/);
    // どのボタンを選んでいても、スペースは再生と一時停止だけ
    await page.keyboard.press('Space'); assert.equal(await playing(page), false);
    await page.waitForFunction(() => document.getElementById('bar').textContent.startsWith('1. 1. 1. '), null, { timeout: 1000 });
    assert.match(await g1.innerText(), /採用中/);
    const w = g1.locator('.lane'), bb = await w.boundingBox();
    await w.click({ position: { x: bb.width * (9.32 / 18), y: 10 } });
    await page.waitForFunction(() => document.getElementById('bar').textContent.startsWith('9. '));

    // サイクル範囲：5〜9小節目の頭までを描く → 端を縮める → 保存される
    const cb = await page.locator('#cycle').boundingBox(), cx = (bar) => cb.x + (cb.width * bar) / 18, cy = cb.y + 8;
    const drag = async (a, b) => { await page.mouse.move(cx(a), cy); await page.mouse.down(); await page.mouse.move(cx(b), cy, { steps: 5 }); await page.mouse.up(); };
    const range = () => page.locator('#range i').evaluateAll((l) => l.map((n) => +n.getAttribute('aria-valuenow')));
    await drag(5.1, 8.9); assert.deepEqual(await range(), [20, 36]);
    await drag(9, 7); assert.deepEqual(await range(), [20, 28]);
    await drag(6, 8); assert.deepEqual(await range(), [28, 36]);
    await page.mouse.click(cx(8), cy); assert.equal(await page.locator('#loop').getAttribute('aria-pressed'), 'false');
    await page.click('#loop'); assert.equal(await page.locator('#loop').getAttribute('aria-pressed'), 'true');

    const vol = g1.getByRole('slider', { name: '仮ギター1の音量', exact: true }), out = g1.locator('.vol output');
    const vb = await vol.boundingBox();
    await page.mouse.click(vb.x + 25, vb.y + 9); let moved = await out.textContent(); assert.notEqual(moved, '0.0 dB');
    // 左のチャンネルのフェーダーは、選んだトラックとつながっている
    await g1.locator('.name').click();
    const fader = page.locator('#channel .vol .slider'), fb = await fader.boundingBox();
    assert.equal(await page.locator('#channel .vol output').textContent() + ' dB', moved);
    await page.mouse.click(fb.x + 20, fb.y + fb.height - 70); assert.notEqual(await out.textContent(), moved);
    moved = await out.textContent();
    await page.waitForTimeout(400);
    const n = log.length; await page.reload(); await page.waitForSelector('#load-btn:visible');
    assert.match(await page.locator('#load-text').textContent(), /保存されています/);
    await begin(page); await page.waitForSelector('#play:not([disabled])', { timeout: 60000 });
    assert.deepEqual(log.slice(n).filter((p) => p.endsWith('.mp3')), []);
    assert.equal(await out.textContent(), moved); assert.match(await g1.innerText(), /採用中/);
    assert.deepEqual(await range(), [28, 36]);
    await page.mouse.dblclick(cx(8), cy); assert.deepEqual(await range(), [4, 68]);
    await vol.dblclick({ position: { x: 40, y: 9 } }); assert.equal(await out.textContent(), '0.0 dB');

    await page.click('#reset'); await page.click('#reset-no'); assert.equal(await page.locator('#adopted-n').textContent(), '5');
    await page.click('#reset'); await page.click('#reset-yes'); assert.equal(await page.locator('#adopted-n').textContent(), '4');
  }, { viewport: { width: 1280, height: 900 } }),

  run('カーソルは拍の頭だけに置ける。横に拡大でき、再生に合わせて表示が動く', async (page, url) => {
    await load(page, url);
    await page.locator('.fold').nth(1).click();
    const lane = row(page, '仮メロ').locator('.lane'), width = () => lane.evaluate((n) => n.offsetWidth);
    const tick = () => page.locator('#bar').textContent();
    const click = async (loc, x) => { const b = await loc.boundingBox(); await page.mouse.click(b.x + x, b.y + b.height / 2); await page.waitForTimeout(60); return tick(); };
    const w = await width(), beat = w / 72;
    assert.match(await click(lane, beat * 13.3), /^3\. 2\. 1\. +0$|^3\. 2\. 1\.\s+\u2007*0$/);
    assert.match(await click(page.locator('#seek'), beat * 10.7), /^2\. 4\. 1\./);
    await page.locator('#seek').press('ArrowRight'); await page.waitForTimeout(60); assert.match(await tick(), /^3\. 1\. 1\./);
    await page.click('#to-head');
    for (let i = 0; i < 4; i++) await page.click('#zoom-in');
    const z = await width(); assert.ok(z > w * 3, `${w} → ${z}`);
    assert.equal((await row(page, '仮メロ').locator('.h').boundingBox()).x, (await page.locator('#corner').boundingBox()).x);
    assert.match(await click(lane, (z / 72) * 14.2), /^3\. 3\. 1\./);
    const left = () => page.evaluate(() => document.getElementById('scroll').scrollLeft);
    await page.click('#to-head'); await page.waitForTimeout(60); assert.match(await tick(), /^1\. 1\. 1\./);
    await page.click('#to-head'); await page.waitForTimeout(60); assert.match(await tick(), /^0\. 1\. 1\./); assert.equal(await page.locator('#time').textContent(), '−0:02 / 0:25'); assert.equal(await left(), 0);
    // 画面の右端の少し手前から再生すると、はみ出す所で表示が送られ、止めると戻る
    const view = w; await click(lane, view - 60);
    await page.keyboard.press('Space'); await page.waitForTimeout(1200); assert.ok(await left() > view * 0.5, '表示が送られない');
    // 見出しは左に残る
    assert.equal((await row(page, '仮メロ').locator('.h').boundingBox()).x, (await page.locator('#corner').boundingBox()).x);
    await page.keyboard.press('Space'); await page.waitForTimeout(200);
    assert.ok(await page.evaluate(() => { const c = document.getElementById('seek-head').getBoundingClientRect(), s = document.getElementById('scroll').getBoundingClientRect(); return c.left > s.left && c.left < s.right; }));
    for (let i = 0; i < 9; i++) await page.keyboard.press('g');
    assert.equal(await width(), w); assert.equal(await left(), 0);
  }, { viewport: { width: 1280, height: 800 } }),

  run('読み込みの後に位置を自動で測り、ずれる端末だけに知らせる', async (page, url, { override }) => {
    await load(page, url);
    await page.waitForFunction(() => localStorage.getItem('henkyoku:checked'));
    assert.equal(await page.locator('#notice').isVisible(), false);
    // Gt ConsにあたるWAVだけが20ミリ秒遅れた状態を作る
    const wav = Buffer.from(readFileSync(new URL('../audio/check/click.wav', import.meta.url)));
    override['/audio/check/click.wav'] = Buffer.concat([wav.subarray(0, 44), Buffer.alloc(882 * 2), wav.subarray(44, wav.length - 882 * 2)]);
    await page.evaluate(() => localStorage.clear()); await page.reload();
    await begin(page); await page.locator('#notice').waitFor();
    assert.match(await page.locator('#notice').textContent(), /20\.0ミリ秒ずれる/);
  }),

  run('iPhoneでは、再生中に無音の音声も鳴らす（マナーモード対策）', async (page, url) => {
    await load(page, url); await page.click('#play');
    await page.waitForFunction(() => { const a = document.getElementById('silent'); return a && !a.paused && a.currentTime > 0.1; });
    assert.equal(await playing(page), true);
  }, { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1' }),

  run('仮の30トラックは、どれも曲の頭がそろっている。印の音は残らない', async (page, url) => {
    await page.goto(`${url}check.html`);
    const r = await page.evaluate(async (song) => {
      const { Loader, fetchBytes, musicStart, expectedStart } = await import('./js/loader.js');
      const l = new Loader(song, {}), out = [];
      for (const t of song.tracks.filter((x) => !x.liveUpdate)) out.push(musicStart(await l.decode(await fetchBytes(t.file))) - expectedStart(l.rate));
      return out;
    }, song);
    assert.equal(r.length, 30); assert.ok(r.every((x) => Math.abs(x) <= 1), r.join());
  }),

  run('「更新」でギターが加わり、差し替えもでき、設定は変わらない。ネットが切れても端末のWAVを使える', async (page, url, { override, ctx }) => {
    const click = readFileSync(new URL('../audio/check/click.wav', import.meta.url));
    const later = Buffer.concat([click.subarray(0, 44), Buffer.alloc(20000), click.subarray(44)]); // 中身の違う録り直し
    const F = '/audio/gt-cons-1.wav', upd = page.getByRole('button', { name: 'Gt Consを更新' });
    const press = async (re) => { await upd.click(); await page.locator('#live').waitFor(); assert.match(await page.locator('#live-text').textContent(), re); await page.click('#live-close'); };
    const peakAt = () => page.locator('.t').filter({ hasText: 'Gt Cons' }).locator('canvas').evaluate((c) => { const d = c.getContext('2d').getImageData(0, 4, c.width, 1).data; for (let i = 0; i < c.width; i++) if (d[i * 4 + 3]) return i / c.width; return -1; });
    await page.goto(url); assert.equal(await upd.isDisabled(), true);
    await begin(page); await page.waitForSelector('#play:not([disabled])');
    await press(/まだ届いていません/);
    await page.locator('.fold').nth(4).click();
    await row(page, 'Gt Cons').locator('.vol .slider').click({ position: { x: 25, y: 9 } });
    const vol = await row(page, 'Gt Cons').locator('.vol output').textContent(); assert.notEqual(vol, '0.0 dB');
    await row(page, '仮ギター1').locator('.m').click(); await page.click('#play');
    override[F] = click; await press(/ギターを追加しました/);
    assert.equal(await playing(page), true, '更新しても再生は続く');
    assert.equal(await page.locator('#adopted-n').textContent(), '6');
    const a = await peakAt();
    await press(/まだ新しい音は届いていません/);
    override[F] = later; await press(/新しいギターに入れ替えました/);
    const b = await peakAt(); assert.ok(b > a && a > 0, `${a} → ${b}`);
    assert.equal(await row(page, 'Gt Cons').locator('.vol output').textContent(), vol);
    override[F] = 404; await press(/まだ届いていません/); assert.equal(await page.locator('#adopted-n').textContent(), '6', '前のギターは残る');

    await ctx.setOffline(true);
    await upd.click(); await page.locator('#live').waitFor(); assert.match(await page.locator('#live-text').textContent(), /受け取れませんでした/);
    const pickFile = async (file) => { const [c] = await Promise.all([page.waitForEvent('filechooser'), page.click('#live-file')]); await c.setFiles(file); await page.waitForFunction(() => !document.getElementById('live').hidden); return page.locator('#live-text').textContent(); };
    assert.match(await pickFile({ name: 'メモ.wav', mimeType: 'audio/wav', buffer: Buffer.from('これは音ではない') }), /開けませんでした/);
    assert.match(await pickFile({ name: 'ギター 録音.wav', mimeType: 'audio/wav', buffer: click }), /「ギター 録音.wav」を読み込みました/);
    assert.equal(await peakAt(), a); assert.equal(await row(page, 'Gt Cons').locator('.vol output').textContent(), vol);
  }, { viewport: { width: 1280, height: 900 } }),

  run('スマホのQRコードを前のパソコンのカメラで読むと、同じ編曲が鳴る。作業中の編曲は残る', async (page, url, { ctx }) => {
    // スマホの側
    await load(page, url);
    await page.locator('.fold').nth(4).tap(); await row(page, '仮ギター2').locator('.m').tap(); await row(page, '仮ギター2').locator('.name').tap();
    await page.locator('#channel .vol .slider').press('ArrowDown'); await page.locator('#channel .pan .slider').press('ArrowLeft');
    await row(page, '仮ギター3').locator('.s').tap();
    await page.tap('#present'); await page.tap('#give'); assert.ok(await page.locator('#give-solo').isVisible());
    await page.fill('#give-name', '3班 たなか'); await page.getByText('QRコードを作る').tap();
    const link = await page.inputValue('#give-url'), png = join(tmp, 'qr.png'), cam = join(tmp, 'cam.mjpeg');
    await page.locator('#give-qr').screenshot({ path: png });
    const mods = await page.locator('#give-qr').evaluate((c) => c.width / 8), wide = (await page.locator('#give-qr').boundingBox()).width;
    assert.ok(wide / mods >= 4, `1マスが${wide / mods}px`);
    // カメラに小さめ・斜め・少しぼけて映った状態を作る
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-i', png, '-vf', 'scale=400:400,rotate=0.12:ow=560:oh=560:c=gray,gblur=0.8,pad=1280:720:300:80:gray,format=yuvj420p', '-t', '1', '-r', '10', '-q:v', '4', cam]);

    // 前のパソコンの側
    const b2 = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${cam}`] });
    try {
      const pc = await b2.newPage({ viewport: { width: 1440, height: 860 } }); pc.setDefaultTimeout(10000);
      const errs = []; pc.on('pageerror', (e) => errs.push(e.message));
      await load(pc, url);
      await pc.locator('.fold').nth(3).click(); await pc.locator('.t:visible .m').first().click();
      const own = () => pc.evaluate(() => localStorage.getItem('henkyoku:' + Object.keys(localStorage).map((k) => /^henkyoku:(.+):shows$/.exec(k)?.[1]).find(Boolean)));
      await pc.click('#present'); await pc.click('#take');
      // 読み取ると小窓が閉じ、その編曲のアレンジウィンドウが出る
      await pc.locator('#show-title', { hasText: '3班 たなか' }).waitFor(); assert.equal(await pc.locator('#scan-dialog').isVisible(), false);
      assert.ok(await pc.locator('#stage').isVisible()); assert.equal(await pc.locator('#status').isVisible(), false);
      assert.equal(await row(pc, '仮ギター2').locator('.m').getAttribute('aria-pressed'), 'false'); assert.equal(await row(pc, '仮ギター2').locator('.vol output').textContent(), '−1.0 dB'); assert.equal(await row(pc, '仮ギター1').locator('.m').getAttribute('aria-pressed'), 'true');
      assert.equal(await pc.locator('.t:visible').count(), 10, '使っているフォルダだけが開く');
      // 説明のために触っても、一覧からもう一度押せば元に戻る
      await row(pc, '仮ギター2').locator('.m').click(); await pc.locator('#show-list .go').first().click(); assert.equal(await row(pc, '仮ギター2').locator('.m').getAttribute('aria-pressed'), 'false');
      await pc.waitForFunction(() => document.getElementById('scan-video').srcObject === null); // カメラが止まる
      const saved = await own(); assert.ok(saved);
      assert.equal(await pc.locator('#show-name').textContent(), '3班 たなか');
      const names = () => pc.locator('#show-tracks b').allTextContents();
      assert.deepEqual(await names(), ['仮メロ', '仮ハモ', '仮ベース', '仮ドラム', 'Gt Cons（録音待ち）', '仮ギター2']);
      await pc.click('#play'); await pc.waitForFunction(() => document.getElementById('time').textContent.startsWith('0:01'));

      // URLの貼り付け。鳴っていた発表は止まり、新しい編曲が出る
      await pc.click('#show-big'); assert.equal(await pc.locator('#stage').isVisible(), false); assert.ok(await pc.locator('#show-name').isVisible()); await pc.click('#show-big'); assert.ok(await pc.locator('#stage').isVisible());
      await page.tap('#give-back'); await page.fill('#give-name', ''); await page.getByText('QRコードを作る').tap(); const link2 = await page.inputValue('#give-url');
      await pc.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('カメラなし')); });
      await pc.click('#show-add'); await pc.fill('#scan-url', 'https://example.com/'); await pc.click('#scan-form button'); await pc.getByText('発表用のURLではありません').waitFor();
      await pc.fill('#scan-url', link2); await pc.click('#scan-form button'); await pc.locator('#show-title', { hasText: '名前なし' }).waitFor(); assert.equal(await playing(pc), false);
      await pc.locator('#show-list .go').nth(0).click(); await pc.click('#play'); await pc.waitForFunction(() => document.getElementById('time').textContent.startsWith('0:01'));
      await pc.locator('#show-list .go').nth(1).click(); assert.equal(await pc.locator('#show-name').textContent(), '名前なし');
      assert.equal(await playing(pc), true); assert.ok(await pos(pc) <= 1);
      await pc.click('#loop'); await pc.waitForTimeout(300); assert.equal(await own(), saved, '発表中に自分の編曲が書き換わった');

      // 戻ると、自分の編曲のまま。一覧は開き直しても残る
      await pc.click('#show-exit'); assert.equal(await playing(pc), false);
      assert.equal(await pc.locator('.t:visible .m').first().getAttribute('aria-pressed'), 'false'); assert.equal(await pc.locator('#adopted-n').textContent(), '5');
      assert.equal(await pc.locator('#loop').getAttribute('aria-pressed'), 'true');
      await load(pc, url); await pc.click('#present'); await pc.click('#take'); assert.equal(await pc.locator('#show-list li').count(), 2);
      await pc.locator('#show-list .del').first().click(); await pc.locator('#show-list .del').first().click(); assert.ok(await pc.locator('#stage').isVisible());

      // URLを開くだけでも発表になり、音量とパンも同じ
      await pc.goto('about:blank'); await load(pc, link); assert.equal(await pc.locator('#show-name').textContent(), '3班 たなか');
      const mix = await pc.evaluate(async (l) => { const [{ decodeMix }, song] = await Promise.all([import('./js/share.js'), fetch('song.json').then((r) => r.json())]); return decodeMix(song, l).mix.tracks[song.tracks.find((t) => t.name === '仮ギター2').id]; }, link);
      assert.deepEqual(mix, { mute: false, vol: -1, pan: -5, solo: false });
      await pc.click('#show-exit'); assert.equal(new URL(pc.url()).hash, ''); assert.equal(await pc.locator('#adopted-n').textContent(), '5');
      assert.deepEqual(errs, []);
    } finally { await b2.close(); }
    return `QRは${mods - 8}マス四方、360pxのスマホで1マス${(wide / mods).toFixed(1)}px`;
  }, { viewport: { width: 360, height: 700 }, hasTouch: true, isMobile: true }),

  run('1回目と2回目で、ギター、編曲、発表の一覧が分かれる', async (page, url, { override, log }) => {
    const click = readFileSync(new URL('../audio/check/click.wav', import.meta.url));
    override['/audio/gt-cons-1.wav'] = click;
    override['/audio/gt-cons-2.wav'] = Buffer.concat([click.subarray(0, 44), Buffer.alloc(20000), click.subarray(44)]);
    const wave = () => row(page, 'Gt Cons').locator('canvas').evaluate((c) => c.toDataURL());
    const code = async (name) => { await page.click('#present'); await page.click('#give'); await page.fill('#give-name', name); await page.getByText('QRコードを作る').click(); const v = await page.inputValue('#give-url'); await page.locator('#give-done [data-close]').click(); return v; };
    const paste = async (v) => { await page.fill('#scan-url', v); await page.click('#scan-form button'); };
    await page.goto(url); await page.waitForSelector('#load-btn:visible'); assert.equal(await page.locator('#load-btn').isDisabled(), true, '回を選ぶまで始められない');
    await begin(page, 1); await page.waitForSelector('#play:not([disabled])');
    assert.match(await page.locator('#title').textContent(), /1回目/); assert.ok(!log.includes('/audio/gt-cons-2.wav'));
    await page.locator('.fold').nth(4).click(); await row(page, '仮ギター1').locator('.m').click(); const w1 = await wave(), c1 = await code('一回目の班');
    await page.click('#present'); await page.click('#take'); await paste(c1); await page.click('#show-exit');

    // 開き直すと前の回が選ばれている。2回目に変えると、編曲も一覧も新しく始まる
    await page.reload(); await page.waitForSelector('#load-btn:not([disabled])'); assert.equal(await page.locator('#session-list [aria-pressed=true]').textContent(), '1回目');
    await begin(page, 2); await page.waitForSelector('#play:not([disabled])'); assert.equal(await page.locator('#adopted-n').textContent(), '5');
    await page.locator('.fold').nth(4).click(); assert.equal(await row(page, '仮ギター1').locator('.m').getAttribute('aria-pressed'), 'true'); assert.notEqual(await wave(), w1);
    await row(page, '仮ギター2').locator('.m').click(); await row(page, '仮ギター3').locator('.m').click();
    await page.click('#present'); await page.click('#take'); assert.equal(await page.locator('#show-list li').count(), 0);
    await paste(c1); await page.getByText('1回目の編曲です').waitFor(); assert.equal(await page.locator('#show-side').isVisible(), false); await page.locator('#scan-dialog [data-close]').click();

    // 1回目に戻ると、1回目の編曲のまま
    await page.reload(); await begin(page, 1); await page.waitForSelector('#play:not([disabled])'); assert.equal(await page.locator('#adopted-n').textContent(), '6'); assert.equal(await wave(), w1);
    // 発表用のURLを開いたときは、選ばなくてもその回になる
    await page.goto('about:blank'); await page.evaluate(() => 0); await page.goto(url); await page.locator('#session-list button').nth(1).click(); await page.goto('about:blank');
    await page.goto(c1); await page.click('#load-btn'); await page.waitForSelector('#play:not([disabled])'); assert.match(await page.locator('#title').textContent(), /1回目/); assert.equal(await page.locator('#show-name').textContent(), '一回目の班');
  }, { viewport: { width: 1280, height: 900 } }),

  run('1小節前から書き出したギターと、曲の頭から書き出したトラックの、1小節目がそろう', async (page, url, { override }) => {
    // 1.6秒（BPM150の1小節）の後、1小節目の頭にクリックが来るWAV。18小節ぶん
    const n = Math.round(44100 * 28.8), wav = Buffer.alloc(44 + n * 2);
    readFileSync(new URL('../audio/check/click.wav', import.meta.url)).copy(wav, 0, 0, 44);
    wav.writeUInt32LE(36 + n * 2, 4); wav.writeUInt32LE(n * 2, 40); wav.writeInt16LE(20000, 44 + 70560 * 2); wav.writeInt16LE(9000, 44 + 35280 * 2);
    override['/audio/gt-cons-1.wav'] = wav;
    await page.goto(`${url}check.html`);
    const r = await page.evaluate(async (song) => {
      const { Loader, fetchBytes, musicStart } = await import('./js/loader.js');
      const l = new Loader(song, {}), g = song.tracks.find((t) => t.liveUpdate), t = song.tracks[0];
      const gt = (await l.live({ ...g, file: 'audio/gt-cons-1.wav' })).getChannelData(0), raw = await l.decode(await fetchBytes(t.file)), tr = (await l.track(t)).getChannelData(0), at = musicStart(raw), d = raw.getChannelData(0);
      let same = true; for (let i = 0; i < 40000; i++) if (tr[l.head + i] !== d[at + i]) same = false;
      return { head: l.head, total: l.loopFrames, click: gt.indexOf(Math.max(...gt.subarray(60000, 80000))), pickup: gt[35280] > 0.2, same, quiet: tr.subarray(0, l.head).every((x) => x === 0) };
    }, song);
    assert.deepEqual(r, { head: 70560, total: 1270080, click: 70560, pickup: true, same: true, quiet: true });
    // 画面：ギターの帯は左端（0小節目）から、ほかは1小節目から
    await load(page, url); await page.locator('.fold').nth(4).click();
    const x = async (name) => { const a = await row(page, name).locator('.event').boundingBox(), b = await row(page, name).locator('.lane').boundingBox(); return Math.round(((a.x - b.x) / b.width) * 18 * 10) / 10; };
    assert.deepEqual([await x('Gt Cons'), await x('仮ギター1')], [0, 1]);
    assert.deepEqual(await page.locator('#seek-bars span').allTextContents(), Array.from({ length: 18 }, (_, i) => String(i)));
  }, { viewport: { width: 1280, height: 900 } }),

  run('途中から再生しても、その拍の音の立ち上がりが削れない', async (page, url) => {
    await page.goto(`${url}check.html`);
    await page.evaluate(async () => {
      const { Engine } = await import('./js/engine.js');
      const N = 44100, e = new Engine({ masterTrimDb: 0, groups: [{ id: 'g' }], tracks: [{ id: 'a', group: 'g' }] }, 44100, N);
      const b = new AudioBuffer({ length: N, sampleRate: 44100 }); b.getChannelData(0).fill(0.4, 22050, 22080); // 立ち上がりの0.7ミリ秒だけ音がある
      e.setBuffer('a', b); e.apply({ master: 1, groups: { g: 1 }, tracks: { a: { gain: Math.SQRT2, pan: 0 } } }); e.setCycle({ on: false, from: 0, to: N }); e.listen({ kind: 'master' }); e.seek(22050);
      document.body.innerHTML = '<button id="b">x</button>';
      let top = -Infinity; window.top_ = () => top;
      document.getElementById('b').onclick = async () => { await e.play(); setInterval(() => { top = Math.max(top, e.level('out')); }, 5); };
    });
    await page.click('#b'); await page.waitForTimeout(400);
    const db = await page.evaluate(() => window.top_()); assert.ok(Math.abs(db - 20 * Math.log10(0.4)) < 0.3, `${db}dB`);
  }),

  run('一部の失敗と再試行、名前の変更、長い名前', async (page, url, { override }) => {
    const long = 'とても長い名前'.repeat(8) + 'VeryLongTrackNameWithoutAnySpaces_0123456789';
    const s = structuredClone(song); s.tracks[1].name = long;
    override['/song.json'] = JSON.stringify(s); override['/audio/t02.mp3'] = 500;
    await load(page, url);
    assert.match(await page.locator('#notice').textContent(), /1トラックを読み込めません/);
    delete override['/audio/t02.mp3'];
    await page.getByRole('button', { name: '再試行' }).locator('visible=true').click();
    await page.waitForFunction(() => document.getElementById('adopted-n').textContent === '4');
    assert.equal(await page.locator('.t:visible .name').nth(1).evaluate((n) => n.firstChild.data), long);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '横にはみ出している');
  }, { viewport: { width: 360, height: 640 } }),

  run('Gt Cons（WAV）があれば必須として鳴る。song.jsonの誤りは画面に出る', async (page, url, { override }) => {
    override['/audio/gt-cons-1.wav'] = readFileSync(new URL('../audio/check/click.wav', import.meta.url));
    await load(page, url);
    assert.equal(await page.locator('#adopted-n').textContent(), '5');
    override['/song.json'] = '{\n "id": "x"\n "title": "y"}';
    await page.reload(); await page.locator('#errors').waitFor();
    assert.match(await page.locator('#errors').textContent(), /2行目/);
  }),

  run('スマホの横向きや拡大表示でも、「発表」「更新」が見え、発表の画面が収まる', async (page, url) => {
    await load(page, url);
    const see = async (...ids) => {
      const { width, height } = page.viewportSize();
      for (const id of ids) { const b = await page.locator(id).boundingBox(); assert.ok(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height, `${width}×${height} ${id} ${JSON.stringify(b)}`); }
    };
    const sizes = [[667, 375], [800, 434], [360, 480], [900, 480], [360, 640]], room = 90; // トラックが2段ほど見える高さ
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height }); await page.waitForTimeout(60);
      await see('#present', '.pill.live button', '#reset', '#play', '#stage');
      const h = await page.evaluate(() => document.getElementById('scroll').clientHeight - document.querySelector('#scroll').firstElementChild.firstElementChild.offsetHeight);
      assert.ok(h >= room, `${width}×${height} トラックの場所 ${h}`);
    }
    await page.click('#present'); await page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('カメラなし')); });
    await page.locator('dialog[open]').getByText('発表を読み込む').first().click();
    await page.fill('#scan-url', `${url}#p1.demo.-W-8AQnjg4bjgrnjg4gAAACSSSSSSSSSSSSQ`); await page.click('#scan-form button'); await page.locator('#show-title').waitFor();
    for (const [width, height] of sizes) { await page.setViewportSize({ width, height }); await page.waitForTimeout(60); await see('#show-title', '#show-add', '#show-exit', '#play', '#stage'); }
   
  }, { viewport: { width: 667, height: 375 }, hasTouch: true, isMobile: true }),
  run('指で縦にスクロールしても、つまみが動かない。ボタンは44px以上', async (page, url, { ctx }) => {
    await load(page, url);
    await page.locator('.fold').nth(4).tap();
    const small = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => [b.textContent, b.offsetWidth, b.offsetHeight]).filter(([, w, h]) => w < 44 || h < 44));
    assert.deepEqual(small, []);
    assert.equal(await page.locator('.f .ms').count(), 0, 'フォルダにM/Sはない');
    const cdp = await ctx.newCDPSession(page);
    const swipe = async (loc, dx, dy) => {
      const b = await loc.boundingBox(), x = b.x + b.width * 0.7, y = b.y + b.height / 2;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / 10, y: y + dy * i / 10 }] }); await page.waitForTimeout(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await page.waitForTimeout(100);
    };
    const before = await page.evaluate(() => [localStorage.length, document.getElementById('scroll').scrollTop]);
    await swipe(row(page, '仮ギター1').locator('.ms'), 4, -150);
    assert.ok(await page.evaluate(() => document.getElementById('scroll').scrollTop) > before[1] + 50, 'スクロールしていない');
    assert.equal(await row(page, '仮ギター1').locator('.m').getAttribute('aria-pressed'), 'true');
    await row(page, '仮ギター1').locator('.name').tap();
    const fader = page.locator('#channel .vol .slider'), out = page.locator('#channel .vol output');
    await swipe(fader, 6, -100); assert.equal(await out.textContent(), '0.0 dB', '縦の動きでつまみが動いた');
    await swipe(fader, -60, 3); assert.notEqual(await out.textContent(), '0.0 dB');
    assert.ok(await page.locator('#play').isVisible());
  }, { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true }),
]);
await browser.close(); rmSync(tmp, { recursive: true });
console.log(results.join('\n'));
