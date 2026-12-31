// 音源の取得・保存・展開と、MP3の頭の無音の補正（仕様書 7.2 と 7.4）
import { preBars, spanBars } from './song.js';
import { audioGet, audioPut, audioKeys, audioDelete } from './store.js';

// MP3の頭に入れてある「位置合わせの印」。tools/common.py と同じ値（秒）
const MARK = { up: 0.10, down: 0.15, music: 0.25 };

export class HttpError extends Error { constructor(s) { super(`HTTP ${s}`); this.status = s; } }

export async function fetchBytes(url, onBytes = () => { }, opts = {}) {
  const ac = new AbortController();
  let timer;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(), 20000); };
  alive();
  try {
    const res = await fetch(url, { ...opts, signal: ac.signal });
    if (!res.ok) throw new HttpError(res.status);
    if (!res.body) { const b = await res.arrayBuffer(); onBytes(b.byteLength); return b; }
    const parts = []; let n = 0;
    for (const r = res.body.getReader(); ;) {
      const { done, value } = await r.read();
      if (done) break;
      alive(); parts.push(value); n += value.length; onBytes(n);
    }
    const out = new Uint8Array(n);
    let p = 0;
    for (const a of parts) { out.set(a, p); p += a.length; }
    return out.buffer;
  } finally { clearTimeout(timer); }
}

// 印を探して、曲が始まる位置（サンプル数）を返す。
// 頭に付く無音の長さは、端末だけでなくファイルによっても違う（iPhoneで確認）ので、1本ずつ調べる。
export function musicStart(buffer) {
  const d = buffer.getChannelData(0), sr = buffer.sampleRate;
  let up = 0, down = 0;
  for (let i = 0; i < Math.min(d.length, Math.round(0.2 * sr)); i++) {
    if (d[i] > d[up]) up = i;
    if (d[i] < d[down]) down = i;
  }
  const gap = down - up - (MARK.down - MARK.up) * sr;
  if (d[up] < 0.3 || d[down] > -0.3 || Math.abs(gap) > 4) throw new Error('位置合わせの印がないMP3です。toolsのスクリプトで変換してください');
  return up + Math.round((MARK.music - MARK.up) * sr);
}
export const expectedStart = (rate) => Math.round(MARK.music * rate);

function fingerprint(bytes) {
  let h = 0x811c9dc5;
  for (const x of new Uint8Array(bytes)) h = Math.imul(h ^ x, 0x01000193);
  return `${bytes.byteLength}-${h >>> 0}`;
}

export class Loader {
  constructor(song, files) {
    this.files = files; // audio/files.json：ファイルごとの大きさと内容の印
    this.rate = song.sampleRate ?? 44100;
    // loopFrames は、画面に出す範囲の全体（曲の前後の小節を含む）
    this.pre = preBars(song);
    this.barFrames = (song.beatsPerBar * 60 / song.bpm) * this.rate;
    this.loopFrames = Math.round(spanBars(song) * this.barFrames);
    this.head = Math.round(this.pre * this.barFrames); // 1小節目の頭
    this.queue = Promise.resolve();
  }

  // 画面の左端から、そのトラックの音源が始まる所まで。startBar は音源が始まる小節で、書かなければ1小節目
  lead(t) { return Math.round(((t?.startBar ?? 1) - 1 + this.pre) * this.barFrames); }

  info(file) { return this.files[file.replace(/^audio\//, '')]; }
  key(file) { const i = this.info(file); return i ? `${file}?v=${i.hash}` : null; }

  async cachedKeys() { return new Set(await audioKeys()); }

  // 差し替え前の古い音源を端末から消す
  async clean(song) {
    const keep = new Set(song.tracks.map((t) => this.key(t.file)));
    for (const k of await audioKeys()) if (!keep.has(k)) await audioDelete(k);
  }

  async bytes(file, onBytes) {
    const key = this.key(file);
    if (key) {
      const hit = await audioGet(key);
      if (hit) { onBytes?.(hit.byteLength); return hit; }
    }
    const b = await fetchBytes(key ?? file, onBytes, key ? {} : { cache: 'no-store' });
    if (key) await audioPut(key, b);
    return b;
  }

  // 展開はメモリを使うので、1つずつ行う
  decode(bytes) {
    const p = this.queue.then(() => new OfflineAudioContext(1, 1, this.rate).decodeAudioData(bytes));
    this.queue = p.catch(() => { });
    return p;
  }

  async track(t, onBytes) {
    return this.toBuffer(await this.bytes(t.file, onBytes), /\.mp3$/i.test(t.file), t);
  }

  // 当日差し替える音源。端末の保存も、ブラウザや配信側に残った古い控えも使わず、必ず最新を取りに行く。
  // 前に受け取ったものと中身が同じなら null を返す
  async live(t) {
    const b = await fetchBytes(`${t.file}?t=${Date.now()}`, undefined, { cache: 'no-store' });
    const mark = fingerprint(b);
    if (mark === this.liveMark) return null;
    const buf = await this.toBuffer(b, /\.mp3$/i.test(t.file), t);
    this.liveMark = mark;
    return buf;
  }

  async toBuffer(bytes, isMp3, t) {
    const buf = await this.decode(bytes);
    return fit(buf, isMp3 ? musicStart(buf) : 0, t ? this.lead(t) : 0, this.loopFrames);
  }
}

// 音源の頭の skip を捨て（位置合わせの印が残らないように）、lead の分だけ無音を足し、少なくとも minFrames の長さにそろえる。
// 全トラックの頭と折り返し位置を同じサンプルにしておくと、何周してもずれない。
function fit(buf, skip, lead, minFrames) {
  if (lead < 0) { skip -= lead; lead = 0; } // 画面の左端より前から始まる分は、使わない
  if (skip === 0 && lead === 0 && buf.length >= minFrames) return buf;
  const out = new AudioBuffer({ length: Math.max(minFrames, lead + buf.length - skip), numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate });
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(skip), c, lead);
  return out;
}

// from から frames までの波形
export function peaks(buf, from, frames, bins = 4096) {
  const out = new Float32Array(bins);
  let top = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let b = 0; b < bins; b++) {
      const end = from + Math.floor(((b + 1) * (frames - from)) / bins);
      let m = out[b];
      for (let i = from + Math.floor((b * (frames - from)) / bins); i < end; i++) { const a = d[i] < 0 ? -d[i] : d[i]; if (a > m) m = a; }
      out[b] = m; if (m > top) top = m;
    }
  }
  if (top > 0) for (let b = 0; b < bins; b++) out[b] /= top;
  return out;
}
