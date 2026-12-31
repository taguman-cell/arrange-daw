#!/usr/bin/env python3
"""Cubaseから書き出したWAVのフォルダを取り込み、配信用のMP3と song.json の下書きを作る。

使い方:
  python3 tools/import_tracks.py ~/Desktop/書き出し --check   （調べるだけ。何も変えない）
  python3 tools/import_tracks.py ~/Desktop/書き出し

2回目からは、song.json の "source"（元のファイル名）を見て、同じ名前のWAVの音だけを差し替える。
付けた名前、グループ分け、並び順、音量などは変えない。新しいWAVは最後に足す。
ffmpeg が必要。
"""
import argparse
import array
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from common import AUDIO, ROOT, probe, to_mp3, write_files_json

SONG = ROOT / "song.json"
GUITAR = {"id": "gt-cons", "name": "Gt Cons", "group": "g1", "file": "audio/gt-cons-{回}.wav", "startBar": 0,
          "required": True, "liveUpdate": True, "volumeDb": 0, "pan": 0}


class Bad(Exception):
    pass


def norm(s):  # Macの「か＋゛」のような分かれた文字も、同じ名前として扱う
    return unicodedata.normalize("NFC", s)


def samples(src, *filters):
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", str(src), "-af", ",".join(filters), "-f", "f32le", "-"],
                       check=True, capture_output=True)
    a = array.array("f", r.stdout)
    if sys.byteorder == "big":
        a.byteswap()
    return a


def peak(a):
    return max(max(a), -min(a)) if a else 0


def look(src):
    """1つのWAVを調べる。"""
    try:
        rate, ch = probe(src)
        if ch > 2:
            raise Bad(f"{src.name}：{ch}チャンネルです。モノラルかステレオで書き出してください。")
        left = samples(src, "pan=mono|c0=c0")
        p, same = peak(left), False
        if ch == 2:
            # 書き出しのときに加わる、ごく小さなノイズの違いは同じとみなす（−80dB未満）
            same = peak(samples(src, "pan=mono|c0=c0-c1")) < 1e-4
            p = max(p, peak(samples(src, "pan=mono|c0=c1")))
    except (subprocess.CalledProcessError, IndexError, KeyError, ValueError):
        raise Bad(f"{src.name}：音のファイルとして開けません。書き出し直してください。")
    return {"src": src, "name": norm(src.name), "rate": rate, "ch": ch, "frames": len(left), "peak": p, "same": same}


def report(infos, song, start):
    """気になる点を並べて返す。"""
    out = []
    most = lambda key: Counter(i[key] for i in infos).most_common(1)[0][0]
    rate, frames = most("rate"), most("frames")
    for i in infos:
        if i["rate"] != rate:
            out.append(f"{i['name']}：サンプルレートが {i['rate']}Hz です（ほかは {rate}Hz）")
        elif abs(i["frames"] - frames) > 1:
            out.append(f"{i['name']}：長さが {i['frames'] / i['rate']:.3f}秒です（ほかは {frames / rate:.3f}秒）")
        if i["peak"] < 0.001:
            out.append(f"{i['name']}：ほとんど無音です")
    if len(infos) >= 4 and len({i["ch"] for i in infos}) > 1:
        few = Counter(i["ch"] for i in infos).most_common()[-1][0]
        names = [i["name"] for i in infos if i["ch"] == few]
        out.append(f"{'モノラル' if few == 1 else 'ステレオ'}は次の{len(names)}つだけです（意図どおりなら、このままで構いません）：{'、'.join(names)}")
    # 前の小節から書き出すときは、後ろの小節まで入っているはず。1小節目からなら、余韻はなくてもよい
    last = song["bars"] + (song.get("postBars", 0) if start < 1 else 0)
    want = (last + 1 - start) * song["beatsPerBar"] * 60 / song["bpm"]
    if frames / rate < want - 0.01:
        out.append(f"曲の設定（{start}小節目の頭から{last}小節目の終わりまで、BPM{song['bpm']}＝{want:.2f}秒）より、音源（{frames / rate:.2f}秒）が短いです。小節数かBPMを確かめてください")
    if song.get("sampleRate", 44100) != min(rate, 48000):
        out.append(f"song.json の sampleRate を {min(rate, 48000)} にしてください（今は {song.get('sampleRate', 44100)}）")
    return out


def kbps(info):
    if info["ch"] == 1 or info["same"]:
        return 80
    return 160 if re.search(r"ドラム|drum", info["name"], re.I) else 128


def convert(info, dst):
    fix = []
    if info["same"]:
        fix.append("pan=mono|c0=c0")
    if info["rate"] > 48000:  # MP3は48000Hzまで
        fix.append("aresample=48000")
    src = info["src"]
    if fix:
        src = dst.with_suffix(".wav")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(info["src"]), "-af", ",".join(fix), "-c:a", "pcm_f32le", str(src)], check=True)
    to_mp3(src, dst, kbps(info))


def dump(song):
    row = lambda o: "    " + json.dumps(o, ensure_ascii=False)
    out = []
    for k, v in song.items():
        if k in ("groups", "tracks"):
            out.append(f'  "{k}": [\n' + ",\n".join(map(row, v)) + "\n  ]")
        else:
            out.append(f'  "{k}": {json.dumps(v, ensure_ascii=False)}')
    return "{\n" + ",\n".join(out) + "\n}\n"


def draft(a, infos):
    rate = min(48000, Counter(i["rate"] for i in infos).most_common(1)[0][0])
    song = {"id": a.id, "title": "曲名（仮）", "bpm": a.bpm, "beatsPerBar": 4, "bars": a.bars, "preBars": 1, "postBars": 1, "masterTrimDb": -6, "sessions": ["1回目", "2回目"]}
    if rate != 44100:
        song["sampleRate"] = rate
    return {**song, "groups": [{"id": "g1", "name": "グループ1（仮）"}], "tracks": [dict(GUITAR)]}


def run(a):
    folder = Path(a.folder).expanduser()
    if not folder.is_dir():
        raise Bad(f"フォルダが見つかりません：{folder}")
    if not shutil.which("ffmpeg"):
        raise Bad("ffmpeg が入っていません。Macなら brew install ffmpeg で入ります。")
    files = sorted((f for f in folder.iterdir() if f.suffix.lower() == ".wav" and not f.name.startswith(".")),
                   key=lambda f: [int(x) if x.isdigit() else x for x in re.split(r"(\d+)", norm(f.name).lower())])
    if not files:
        raise Bad("フォルダの中にWAVがありません。")
    with ThreadPoolExecutor(4) as pool:
        infos = list(pool.map(look, files))

    old = None
    if SONG.exists():
        try:
            old = json.loads(SONG.read_text(encoding="utf-8-sig"))
        except ValueError:
            raise Bad("今の song.json に書き間違いがあります。直してから、もう一度実行してください。")
    new = a.new or old is None or old["id"] == "demo"  # 動作確認用の曲は、残さず入れ替える
    song = draft(a, infos) if new else old

    by_source = {norm(t["source"]): t for t in song["tracks"] if "source" in t}
    used = {t["id"] for t in song["tracks"]}
    jobs, added, n = [], [], 0
    for i in infos:
        t = by_source.get(i["name"])
        if not t:
            while (tid := f"t{(n := n + 1):02d}") in used:
                pass
            used.add(tid)
            t = {"id": tid, "name": norm(i["src"].stem), "group": song["groups"][-1]["id"], "file": f"audio/{tid}.mp3",
                 "required": False, "volumeDb": 0, "pan": 0, "source": i["name"]}
            if a.start_bar != 1:
                t["startBar"] = a.start_bar
            song["tracks"].append(t)
            added.append(t)
        jobs.append((i, t))

    for i, t in jobs:
        kind = "モノラル" if i["ch"] == 1 else "ステレオ→モノラル（左右が同じ）" if i["same"] else "ステレオ"
        print(f"{t['id']}  {i['frames'] / i['rate']:7.2f}秒  {i['rate']}Hz  {kbps(i)}kbps  {kind}  {i['name']}{'  ＊新しい' if t in added and not new else ''}")
    notes = report(infos, song, a.start_bar)
    moved = [t["name"] for i, t in jobs if t.get("startBar", 1) != a.start_bar]
    if moved:
        notes.append(f"song.json の startBar が、今回の始まり（{a.start_bar}小節目）と違うトラックがあります。位置がずれるので、どちらかにそろえてください：{'、'.join(moved)}")
    here = {i["name"] for i in infos}
    gone = [t for s, t in by_source.items() if s not in here]
    if gone:
        notes.append("今回のフォルダに、次のトラックのWAVがありません（前の音のまま残します）：" + "、".join(f"{t['name']}（{t['source']}）" for t in gone))
    if len(song["tracks"]) > 40:
        notes.append(f"トラックが{len(song['tracks'])}あります。このアプリは40トラックまでを想定しています")
    print()
    for x in notes:
        print(f"注意：{x}")
    if a.check:
        print("確認だけで終わりました。何も変えていません。")
        return

    # 全部の変換が済んでから入れ替える。途中で失敗しても、今の音源は壊れない
    with tempfile.TemporaryDirectory() as d:
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda j: convert(j[0], Path(d) / f"{j[1]['id']}.mp3"), jobs))
        if new:
            for f in AUDIO.glob("t[0-9]*.mp3"):  # 前の曲の音源
                f.unlink()
        for _, t in jobs:
            shutil.copyfile(Path(d) / f"{t['id']}.mp3", ROOT / t["file"])
    if added:
        SONG.write_text(dump(song), encoding="utf-8")
    total = sum(f["bytes"] for f in write_files_json().values())
    print(f"{len(jobs)}トラックを取り込みました。音源の合計は {total / 1e6:.1f}MBです。")
    if new:
        print("song.json の下書きを作りました。曲名、トラックの名前、グループ、並び順と、必須のトラック（\"required\": true）を書き込んでください。")
    elif added:
        print(f"新しい{len(added)}トラックを song.json の最後に足しました。名前とグループを書き込んでください。")
    else:
        print("音だけを差し替えました。song.json は変えていません。")


def main():
    p = argparse.ArgumentParser(description="WAVのフォルダを取り込み、配信用のMP3と song.json の下書きを作ります。")
    p.add_argument("folder", help="WAVを書き出したフォルダ（ターミナルにドラッグすると場所が入ります）")
    p.add_argument("--check", action="store_true", help="調べるだけで、何も変えない")
    p.add_argument("--new", action="store_true", help="今の song.json と音源を捨てて、新しい曲として作り直す")
    p.add_argument("--id", default="seminar-2027-02", help="曲のID（新しく作るとき。半角の英数字と - _）")
    p.add_argument("--bpm", type=float, default=150, help="新しく作るときのBPM")
    p.add_argument("--bars", type=int, default=16, help="新しく作るときの小節数")
    p.add_argument("--start-bar", type=int, default=0, help="WAVが何小節目の頭から始まるか。初期値は0（曲の1小節前）。曲の頭から書き出したときは 1")
    a = p.parse_args()
    a.bpm = int(a.bpm) if a.bpm == int(a.bpm) else a.bpm
    try:
        if not re.fullmatch(r"[A-Za-z0-9_-]+", a.id):
            raise Bad("--id は、半角の英数字と - _ だけにしてください。")
        run(a)
    except Bad as e:
        sys.exit(f"エラー：{e}")
    except subprocess.CalledProcessError as e:
        sys.exit(f"エラー：変換に失敗しました。今の音源は変えていません。\n{(e.stderr or b'').decode(errors='replace')[-500:]}")


if __name__ == "__main__":
    main()
