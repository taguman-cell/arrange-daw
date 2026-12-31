// 同時再生（仕様書 7章）
// 音の流れ：音源 → つなぎ目用 → トラック音量 → パン → グループ音量 → 全体音量 → 下げ幅 → リミッター

import { unmuteIOS, restIOS } from './silent.js';

export const dbToGain = (db) => (db === -Infinity ? 0 : 10 ** (db / 20));
const SMOOTH = 0.005; // 約15ミリ秒で目標の音量に届く
const FADE = 0.01;

// DynamicsCompressorNode は規格で決まった自動の持ち上げが入る。
// 普段の音量が変わらないように、その分を打ち消す。
const LIMIT = { threshold: -2, knee: 0, ratio: 20, attack: 0.001, release: 0.1 };
const MAKEUP_DB = 0.6 * (-LIMIT.threshold) * (1 - 1 / LIMIT.ratio);

export function buildMixer(ctx, song) {
  const limiter = new DynamicsCompressorNode(ctx, LIMIT);
  const undo = new GainNode(ctx, { gain: dbToGain(-MAKEUP_DB) });
  const trim = new GainNode(ctx, { gain: dbToGain(song.masterTrimDb ?? -6) });
  const master = new GainNode(ctx);
  master.connect(trim).connect(limiter).connect(undo).connect(ctx.destination);
  const groups = {}, tracks = {};
  for (const g of song.groups) { groups[g.id] = new GainNode(ctx); groups[g.id].connect(master); }
  for (const t of song.tracks) {
    const gain = new GainNode(ctx, { gain: 0 }), pan = new StereoPannerNode(ctx);
    gain.connect(pan).connect(groups[t.group]);
    tracks[t.id] = { gain, pan };
  }
  return { master, groups, tracks, out: undo };
}

// モノラルは StereoPanner の中央で約3dB下がるので、その分を戻す
export const trackGain = (vol, audible, buffer) =>
  (audible ? dbToGain(vol) * (buffer?.numberOfChannels === 1 ? Math.SQRT2 : 1) : 0);

export class Engine extends EventTarget {
  constructor(song, rate, loopFrames) {
    super();
    Object.assign(this, { song, rate, loopFrames });
    this.buffers = {};
    this.cycle = { on: true, from: 0, to: loopFrames }; // サイクル再生の範囲（サンプル数）
    this.began = 0;      // 再生を始めた位置。止めるとここに戻る
    this.playing = false;
    this.pos = 0;        // 止まっているときの位置（サンプル数）
    this.gen = null;     // 再生中の音源のまとまり
    document.addEventListener('visibilitychange', () => { if (document.hidden && !this.playing) restIOS(); });
    this.mix = null;     // { master, groups:{id}, tracks:{id:{gain,pan}} }
  }

  get endFrames() { return Math.max(this.loopFrames, ...Object.values(this.buffers).map((b) => b.length)); }

  // 操作の中から呼ぶこと（iPhoneでは、画面を押した処理の中でないと音が出ない）
  #open() {
    if (this.ctx && !this.broken) return;
    this.ctx?.close().catch(() => { });
    let ctx;
    try { ctx = new AudioContext({ sampleRate: this.rate, latencyHint: 'balanced' }); } catch { ctx = new AudioContext(); }
    this.ctx = ctx; this.broken = false; this.gen = null; this.tapped = null;
    this.nodes = buildMixer(ctx, this.song);
    ctx.onstatechange = () => { if (ctx === this.ctx && this.playing && ctx.state !== 'running') this.#lost(); };
    this.taps = { out: new AnalyserNode(ctx, { fftSize: 2048 }), channel: new AnalyserNode(ctx, { fftSize: 2048 }) };
    this.nodes.out.connect(this.taps.out);
    this.listen(this.source);
    this.apply(this.mix, true);
  }

  // チャンネルのメーターで見る場所を選ぶ。source = { kind: 'track' | 'group' | 'master', id }
  listen(source) {
    this.source = source;
    if (!this.nodes || !source) return;
    const n = this.nodes, node = source.kind === 'track' ? n.tracks[source.id].pan : source.kind === 'group' ? n.groups[source.id] : n.out;
    if (node === this.tapped) return;
    this.tapped?.disconnect(this.taps.channel);
    node.connect(this.taps.channel);
    this.tapped = node;
  }

  // いまの大きさ（dB）
  level(which) {
    if (!this.taps || !this.playing) return -Infinity;
    this.scope ??= new Float32Array(2048);
    this.taps[which].getFloatTimeDomainData(this.scope);
    let m = 0;
    for (const x of this.scope) { const a = x < 0 ? -x : x; if (a > m) m = a; }
    return 20 * Math.log10(m);
  }

  apply(mix, now = false) {
    this.mix = mix;
    if (!this.nodes || !mix) return;
    const t = this.ctx.currentTime;
    const set = (param, v) => {
      if (param.goal === v) return;
      param.goal = v;
      if (now) param.value = v; else param.setTargetAtTime(v, t, SMOOTH);
    };
    set(this.nodes.master.gain, mix.master);
    for (const id in mix.groups) set(this.nodes.groups[id].gain, mix.groups[id]);
    for (const id in mix.tracks) {
      set(this.nodes.tracks[id].gain.gain, mix.tracks[id].gain);
      set(this.nodes.tracks[id].pan.pan, mix.tracks[id].pan);
    }
  }

  async play() {
    if (this.playing || this.starting) return;
    this.starting = true;
    try {
      unmuteIOS();
      this.#open();
      const ctx = this.ctx;
      if (ctx.state !== 'running') {
        await Promise.race([ctx.resume().catch(() => { }), new Promise((r) => setTimeout(r, 1500))]);
        if (ctx.state !== 'running') { this.broken = true; this.#emit('lost'); return; }
      }
      if (this.pos >= this.endFrames) this.pos = 0;
      this.began = this.pos;
      this.playing = true;
      this.#start(this.pos, this.#next(), true);
      this.watch = { t: ctx.currentTime, at: performance.now() };
      this.#emit('change');
    } finally { this.starting = false; }
  }

  // 止めて、再生を始めた位置に戻る
  stop() {
    if (!this.playing) return;
    this.pos = this.began;
    this.playing = false;
    this.#stop(this.ctx.currentTime);
    this.#emit('change');
  }

  seek(frame) {
    frame = Math.max(0, Math.min(this.endFrames - 1, Math.round(frame)));
    this.pos = this.began = frame;
    if (this.playing) this.#start(frame, this.#next(), true);
    this.#emit('change');
  }

  setCycle(cycle) {
    this.cycle = cycle;
    if (this.playing) {
      // 鳴っている音源の、折り返しの設定だけを変えると、トラックごとに反映の時期が分かれるおそれがある。
      // 同じ位置から全トラックを予約し直し、短く重ねてつなぐ。
      const at = this.#next();
      this.#start(this.#frameAt(at), at);
    }
    this.#emit('change');
  }

  // 読み込めた音源を入れる。再生中なら、今の位置から途中参加させる。
  setBuffer(id, buffer) {
    this.buffers[id] = buffer;
    if (this.playing && this.gen) {
      const at = this.#next();
      this.#release(this.gen.sources.filter((s) => s.id === id), at);
      this.gen.sources = this.gen.sources.filter((s) => s.id !== id);
      this.#source(this.gen, id, this.#frameAt(at), at);
    }
  }

  position() { // 今の位置（サンプル数）
    if (!this.playing || !this.gen) return this.pos;
    return Math.min(this.#frameAt(Math.max(this.gen.at, this.ctx.currentTime)), this.endFrames);
  }

  // 耳に届いている音の位置（表示用）
  heard() {
    if (!this.playing || !this.gen) return this.pos;
    const t = this.ctx.currentTime - (this.ctx.outputLatency || this.ctx.baseLatency || 0);
    return Math.min(this.#frameAt(Math.max(this.gen.at, t)), this.endFrames);
  }

  // 画面の更新のたびに呼ぶ。曲の終わりと、音が止まったことに気づくため。
  tick() {
    if (!this.playing) return;
    if (!this.gen.loop && this.position() >= this.endFrames) {
      this.playing = false; this.pos = this.began; this.gen = null;
      this.#emit('change');
      return;
    }
    const now = performance.now(), t = this.ctx.currentTime;
    if (t !== this.watch.t || now - this.watch.seen > 1000) this.watch = { t, at: now };
    else if (now - this.watch.at > 2000) { this.broken = true; this.#lost(); }
    this.watch.seen = now;
  }

  #lost() {
    this.pos = this.position();
    this.playing = false;
    this.#stop(this.ctx.currentTime);
    this.#emit('change');
    this.#emit('lost');
  }

  #emit(type) { this.dispatchEvent(new Event(type)); }

  // 少し先の、サンプルの区切りぴったりの時刻。
  // リミッターは、作った直後の0.1秒ほど音を小さくする。最初の音が欠けないよう、落ち着くまで待つ
  #next() { return Math.ceil(Math.max(this.ctx.currentTime + 0.04, 0.25) * this.ctx.sampleRate) / this.ctx.sampleRate; }

  #frameAt(time) {
    const f = Math.round((time - this.gen.at) * this.rate) + this.gen.from;
    const { loop, a, b } = this.gen;
    return loop && f >= b ? a + ((f - b) % (b - a)) : f;
  }

  // exact：frame の音の立ち上がりを削らないよう、少し手前から鳴らし始め、frame に着くまでに音量を上げ切る
  #start(frame, at, exact = false) {
    const { on, from, to } = this.cycle;
    const old = this.gen;
    this.gen = {
      at, from: frame, a: from, b: to, sources: [],
      // Cubaseと同じ：範囲の手前から始めると範囲に入ってから繰り返し、範囲より後ろから始めると繰り返さない
      loop: on && frame < to,
    };
    const early = exact ? Math.min(frame, Math.round(FADE * this.rate)) : 0, sr = this.ctx.sampleRate;
    const go = Math.round((at - early / this.rate) * sr) / sr;
    if (old) this.#release(old.sources, go);
    for (const id in this.buffers) this.#source(this.gen, id, frame - early, go);
  }

  #source(gen, id, frame, at) {
    const buffer = this.buffers[id];
    if (!buffer || !this.nodes.tracks[id] || (!gen.loop && frame >= buffer.length)) return;
    const node = new AudioBufferSourceNode(this.ctx, { buffer, loop: gen.loop, loopStart: gen.a / this.rate, loopEnd: gen.b / this.rate });
    const edge = new GainNode(this.ctx);
    // 曲の頭から鳴らすときは、最初の音の立ち上がりを削らない
    if (frame > 0) { edge.gain.setValueAtTime(0, at); edge.gain.linearRampToValueAtTime(1, at + FADE); }
    node.connect(edge).connect(this.nodes.tracks[id].gain);
    node.onended = () => { node.disconnect(); edge.disconnect(); };
    node.start(at, frame / this.rate);
    gen.sources.push({ id, node, edge, at });
  }

  #release(sources, at) {
    for (const { node, edge, at: began } of sources) {
      try {
        if (began >= at) { node.stop(); edge.disconnect(); continue; }
        edge.gain.cancelScheduledValues(at);
        edge.gain.setValueAtTime(1, at);
        edge.gain.linearRampToValueAtTime(0, at + FADE);
        node.stop(at + FADE + 0.005);
      } catch { /* すでに終わった音 */ }
    }
  }

  #stop(at) {
    if (this.gen) this.#release(this.gen.sources, at + 0.005);
    this.gen = null;
  }
}
