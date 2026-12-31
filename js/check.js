// この端末で、MP3とWAVの位置がそろうかを測る（仕様書 7.2 と 12章）
import { Loader, fetchBytes, musicStart, expectedStart } from './loader.js';

const CLICK_SEC = 0.5; // tools/make_check.py と同じ値
// いちばん大きい所が、本来のクリックの位置からどれだけずれているか（サンプル数）
function clickOffset(buffer) {
  const d = buffer.getChannelData(0);
  let at = 0;
  for (let i = 0; i < d.length; i++) if (Math.abs(d[i]) > Math.abs(d[at])) at = i;
  return at - Math.round(CLICK_SEC * buffer.sampleRate);
}

export const LIMIT_MS = 5;
const FILES = [['mono80.mp3', 'モノラル80kbps'], ['stereo128.mp3', 'ステレオ128kbps'], ['stereo160.mp3', 'ステレオ160kbps']];

export async function measure() {
  const l = new Loader({ bars: 1, beatsPerBar: 1, bpm: 60 }, {});
  const ms = (frames) => (frames / l.rate) * 1000;
  const get = (f) => fetchBytes(`audio/check/${f}`);
  const wav = clickOffset(await l.toBuffer(await get('click.wav'), false));
  const gaps = [];
  for (const [f, name] of FILES) {
    const bytes = await get(f);
    const head = ms(musicStart(await l.decode(bytes.slice(0))) - expectedStart(l.rate));
    gaps.push({ name, head, ms: Math.abs(ms(clickOffset(await l.toBuffer(bytes, true)) - wav)) });
  }
  return { gaps, worst: Math.max(...gaps.map((g) => g.ms)) };
}

// 画面に結果を書く（check.html と #check）
export async function runCheck(button, out) {
  button.disabled = true; out.replaceChildren();
  const say = (s) => { const p = document.createElement('p'); p.textContent = s; out.append(p); };
  try {
    const r = await measure();
    for (const g of r.gaps) say(`${g.name}とWAVのずれ：${g.ms.toFixed(2)}ミリ秒${g.ms <= LIMIT_MS ? '（合格）' : '（不合格）'}　補正前 ${g.head.toFixed(2)}ミリ秒`);
    say(r.worst <= LIMIT_MS ? '結果：合格です。' : '結果：不合格です。この画面を写真に撮って知らせてください。');
  } catch (e) { say(`測れませんでした：${e.message}`); }
  button.disabled = false;
}
