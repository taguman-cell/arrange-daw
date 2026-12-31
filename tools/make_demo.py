"""動作確認用の仮の30トラックと song.json を作る。本番の音源を取り込んだら要らなくなる。"""
import json
import tempfile
from pathlib import Path

import numpy as np

from common import AUDIO, ROOT, to_mp3, write_files_json
from make_check import SR, write_wav

BPM, BARS = 150, 16
BEAT = 60 / BPM
N = round((BARS + 1) * 4 * BEAT * SR)  # 余韻の1小節を含む
rng = np.random.default_rng(1)
CHORDS = [(65, [65, 69, 72, 76]), (67, [67, 71, 74]), (64, [64, 67, 71, 74]), (69, [69, 72, 76])] * 4  # F G Em Am
hz = lambda m: 440 * 2 ** ((m - 69) / 12)


def tone(m, sec, kind="saw", a=0.005, d=0.4, partials=12):
    t = np.arange(int(sec * SR)) / SR
    f = hz(m)
    if kind == "sine":
        x = np.sin(2 * np.pi * f * t)
    else:
        ks = range(1, partials + 1, 2 if kind == "square" else 1)
        x = sum(np.sin(2 * np.pi * f * k * t) / k for k in ks if f * k < 16000)
    env = np.minimum(1, t / a) * np.exp(-t / d) * np.minimum(1, (sec - t) / 0.02)
    return x * env


def add(out, x, beat):
    i = round(beat * BEAT * SR)
    x = x[:max(0, N - i)]
    out[i:i + len(x)] += x


def chords(kind, hits, d, octave=0, length=0.5, pick=None, strum=0.0):
    out = np.zeros(N)
    for b, (_, notes) in enumerate(CHORDS):
        for h in hits:
            for j, m in enumerate(notes if pick is None else [notes[pick(h) % len(notes)]]):
                add(out, tone(m + 12 * octave, length * BEAT * 4, kind, d=d), b * 4 + h + j * strum)
    return out


def line(seq, kind, d=0.5, octave=0):
    out = np.zeros(N)
    beat = 0
    for m, dur in seq * 2:
        if m:
            add(out, tone(m + 12 * octave, dur * BEAT + 0.05, kind, a=0.01, d=d), beat)
        beat += dur
    return out


def noise(sec, d, bright=True):
    x = rng.standard_normal(int(sec * SR))
    if bright:
        x = np.diff(x, prepend=0)
    return x * np.exp(-np.arange(len(x)) / SR / d)


def hits(make, beats):
    out = np.zeros(N)
    for b in range(BARS):
        for h in beats:
            add(out, make(), b * 4 + h)
    return out


def wide(x, ms=12):
    """左右の内容が違うステレオにする。"""
    return np.column_stack([x, np.roll(x, int(ms / 1000 * SR)) * 0.9])


MEL = [(76, 1.5), (74, .5), (72, 1), (74, 1), (74, 1.5), (72, .5), (71, 2), (71, 1), (72, 1), (74, 1), (79, 1), (76, 3), (0, 1),
       (81, 1.5), (79, .5), (76, 1), (74, 1), (74, 1), (76, 1), (79, 2), (76, 1.5), (74, .5), (71, 1), (74, 1), (72, 3), (0, 1)]
HAR = [(m and m - (4 if m in (76, 81, 71) else 3), d) for m, d in MEL]


def drums():
    t = np.arange(int(.3 * SR)) / SR
    kick = np.sin(2 * np.pi * (50 * t + 8 * (1 - np.exp(-t * 30)))) * np.exp(-t / .1)
    out = hits(lambda: kick, [0, 1.5, 2]) * 1.2
    out += hits(lambda: noise(.25, .06) * .35, [1, 3])
    return out + hits(lambda: noise(.06, .015) * .15, np.arange(0, 4, .5))


def bass():
    out = np.zeros(N)
    for b, (r, _) in enumerate(CHORDS):
        for h in np.arange(0, 4, .5):
            add(out, tone(r - 24, .45 * BEAT, "saw", d=.3, partials=6), b * 4 + h)
    return out


E8, Q = np.arange(0, 4, .5), [0, 1, 2, 3]
SPEC = [  # グループ, 音, ステレオか, 必須か
    ("melody", line(MEL, "square"), False, True),
    ("melody", line(HAR, "square"), False, True),
    ("rhythm", bass(), False, True),
    ("rhythm", drums(), True, True),
    ("perc", hits(lambda: noise(.05, .012) * .4, np.arange(0, 4, .25)), False, False),
    ("perc", hits(lambda: noise(.12, .03) * .4, [1, 3]), False, False),
    ("perc", hits(lambda: tone(88, .1, "sine", d=.03), [0, .75, 1.5, 2.5, 3]), False, False),
    ("perc", hits(lambda: tone(60, .2, "sine", d=.08), [1.5, 1.75, 3, 3.5]), True, False),
    ("guitar", chords("saw", E8, .12), True, False),
    ("guitar", chords("saw", [0, 1.5, 3], .5, strum=.04), True, False),
    ("guitar", chords("square", [.5, 1.5, 2.5, 3.5], .06, 1), False, False),
    ("guitar", chords("saw", E8, .3, 0, pick=lambda h: int(h * 2)), False, False),
    ("guitar", chords("saw", [0], 2.0, -1, 1), True, False),
    ("keys", chords("sine", Q, .4), True, False),
    ("keys", chords("sine", [0], 2.0, 0, 1), True, False),
    ("keys", chords("sine", E8, .3, 1, pick=lambda h: int(h * 2)), True, False),
    ("keys", chords("square", [0, 1.5, 2.5], .2), True, False),
    ("keys", chords("square", [1, 3], .1), False, False),
    ("synth", chords("saw", np.arange(0, 4, .25), .08, 1, .1, pick=lambda h: int(h * 4)), True, False),
    ("synth", chords("saw", [0], 3.0, 0, 1), True, False),
    ("synth", chords("square", E8, .1, 2, .1, pick=lambda h: 3 - int(h * 2)), True, False),
    ("synth", chords("sine", [0, 2], .8, 2, .5, pick=lambda h: int(h)), False, False),
    ("synth", chords("saw", [0, .75, 1.5, 2.25, 3], .1, 0), True, False),
    ("strings", chords("saw", [0], 4.0, 1, 1), True, False),
    ("strings", chords("saw", Q, .1, 1, .1), True, False),
    ("strings", chords("saw", [0, 2], 1.5, 1, .5, pick=lambda h: int(h)), False, False),
    ("strings", chords("saw", [0], 4.0, -1, 1, pick=lambda h: 0), False, False),
    ("chorus", chords("sine", [0], 5.0, 0, 1), True, False),
    ("chorus", line(MEL, "sine", 1, 1), False, False),
    ("chorus", line(HAR, "sine", 1, -1), False, False),
]
GROUPS = [("melody", "仮メロ・ハモ"), ("rhythm", "仮リズム"), ("perc", "仮パーカッション"), ("guitar", "仮ギター"),
          ("keys", "仮鍵盤"), ("synth", "仮シンセ"), ("strings", "仮ストリングス"), ("chorus", "仮コーラス")]
FIXED = ["仮メロ", "仮ハモ", "仮ベース", "仮ドラム"]

if __name__ == "__main__":
    names, tracks, count = dict(GROUPS), [], {}
    with tempfile.TemporaryDirectory() as d:
        for i, (g, x, stereo, req) in enumerate(SPEC, 1):
            tid = f"t{i:02d}"
            x = x / np.abs(x).max() * (.5 if req else .22)
            wav = Path(d) / f"{tid}.wav"
            write_wav(wav, wide(x) if stereo else x)
            to_mp3(wav, AUDIO / f"{tid}.mp3", 160 if i == 4 else 128 if stereo else 80)
            count[g] = count.get(g, 0) + 1
            tracks.append({"id": tid, "name": FIXED[i - 1] if req else f"{names[g]}{count[g]}", "group": g,
                           "file": f"audio/{tid}.mp3", "required": req, "volumeDb": 0, "pan": 0})
    at = next(i for i, t in enumerate(tracks) if t["group"] == "guitar")
    tracks.insert(at, {"id": "gt-cons", "name": "Gt Cons", "group": "guitar", "file": "audio/gt-cons-{回}.wav", "startBar": 0,
                       "required": True, "liveUpdate": True, "volumeDb": 0, "pan": 0})
    row = lambda o: "    " + json.dumps(o, ensure_ascii=False)
    (ROOT / "song.json").write_text(
        '{\n  "id": "demo",\n  "title": "動作確認用の曲（仮）",\n'
        f'  "bpm": {BPM},\n  "beatsPerBar": 4,\n  "bars": {BARS},\n  "preBars": 1,\n  "postBars": 1,\n  "masterTrimDb": -6,\n  "sessions": ["1回目", "2回目"],\n  "groups": [\n'
        + ",\n".join(row({"id": a, "name": b}) for a, b in GROUPS) + '\n  ],\n  "tracks": [\n'
        + ",\n".join(map(row, tracks)) + "\n  ]\n}\n", encoding="utf-8")
    total = sum(f["bytes"] for f in write_files_json().values())
    print(f"{len(SPEC)}トラック、合計 {total / 1e6:.1f}MB")
