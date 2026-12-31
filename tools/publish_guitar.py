#!/usr/bin/env python3
"""講座で録ったギターのWAVを確認し、決まった名前にしてGitHubに送る。

使い方:
  python3 tools/publish_guitar.py 1 ~/Desktop/guitar.wav      （1回目のギター。2回目は 2）
  python3 tools/publish_guitar.py 1 ~/Desktop/guitar.wav --check      （確認だけ。送らない）
  python3 tools/publish_guitar.py 1 ~/Desktop/guitar.wav --url 公開先のURL  （公開されるまでの時間も測る）
"""
import argparse
import array
import json
import math
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class Bad(Exception):
    pass


def read_wav(data):
    if data[:4] not in (b"RIFF", b"RF64") or data[8:12] != b"WAVE":
        raise Bad("WAVファイルではありません。CubaseでWAVを選んで書き出してください。")
    fmt = body = None
    i = 12
    while i + 8 <= len(data):
        name, size = data[i:i + 4], struct.unpack("<I", data[i + 4:i + 8])[0]
        part = data[i + 8:i + 8 + size]
        if name == b"fmt ":
            fmt = part
        elif name == b"data":
            body = part
        i += 8 + size + size % 2
    if not fmt or not body:
        raise Bad("WAVの中に音のデータが見つかりません。書き出し直してください。")
    kind, ch, rate, _, _, bits = struct.unpack("<HHIIHH", fmt[:16])
    if kind == 0xFFFE and len(fmt) >= 26:
        kind = struct.unpack("<H", fmt[24:26])[0]
    if (kind, bits) not in ((1, 16), (1, 24), (1, 32), (3, 32)):
        raise Bad(f"この形式（{bits}ビット）には対応していません。16ビットか24ビットで書き出してください。")
    if ch not in (1, 2):
        raise Bad(f"{ch}チャンネルです。モノラルかステレオで書き出してください。")
    n = bits // 8
    body = body[:len(body) - len(body) % (n * ch)]
    if bits == 24:  # 上位16ビットだけで大きさを見る
        hi = bytearray(len(body) // 3 * 2)
        hi[0::2], hi[1::2] = body[1::3], body[2::3]
        body16, full = bytes(hi), 32768
        a = array.array("h", body16)
    else:
        a = array.array({(1, 16): "h", (1, 32): "i", (3, 32): "f"}[(kind, bits)], body)
        full = 1 if kind == 3 else 2 ** (bits - 1)
    if sys.byteorder == "big":
        a.byteswap()
    peak = max(max(a), -min(a)) / full if a else 0
    return {"rate": rate, "ch": ch, "bits": bits, "sec": len(a) / ch / rate, "peak": 20 * math.log10(peak) if peak else -math.inf}


def check(info, song):
    """気になる点を並べて返す。"""
    bar = song["beatsPerBar"] * 60 / song["bpm"]
    first = next(t for t in song["tracks"] if t.get("liveUpdate")).get("startBar", 1)
    last = song["bars"] + song.get("postBars", 0)
    want = (last - first + 1) * bar
    rate = song.get("sampleRate", 44100)
    out = []
    if info["sec"] < want - 0.05:
        out.append(f"予定の長さ（{first}小節目の頭から{last}小節目の終わりまで、{want:.1f}秒）より{want - info['sec']:.1f}秒短いです。書き出す範囲と、BPMの設定（{song['bpm']}）は合っていますか？")
    if info["sec"] > want + 15:
        out.append(f"予定の長さ（{want:.1f}秒）より{info['sec'] - want:.1f}秒長いです。書き出す範囲は合っていますか？")
    if info["rate"] != rate:
        out.append(f"サンプルレートが{info['rate']}Hzで、曲の設定（{rate}Hz）と違います。鳴りますが、そろえるのがおすすめです。")
    if info["peak"] < -40:
        out.append("ほとんど無音です。別のトラックを書き出していませんか？")
    elif info["peak"] >= -0.01:
        out.append("音量が上限に達しています。音が割れていないか確かめてください。")
    return out


def target(song, session):
    """何回目かから、ファイルの置き場所と、その回の名前を決める。"""
    names = song["sessions"]
    if not 1 <= session <= len(names):
        raise Bad(f"最初の数字は、1〜{len(names)} の何回目かにしてください（今は {session}）。")
    track = next(t for t in song["tracks"] if t.get("liveUpdate"))
    return track["file"].replace("{回}", str(session)), names[session - 1]


def git(*args):
    r = subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True)
    if r.returncode:
        raise Bad(f"git {args[0]} に失敗しました。\n{(r.stderr or r.stdout).strip()}")
    return r.stdout.strip()


def publish(data, dest, name):
    (ROOT / dest).write_bytes(data)
    git("add", dest)
    if not git("status", "--porcelain", "--", dest):
        print("前に送ったギターと同じ内容です。")
    else:
        git("commit", "-m", f"{name}のギターを更新", "--", dest)
    branch = git("rev-parse", "--abbrev-ref", "HEAD")
    try:
        git("push", "origin", f"HEAD:{branch}")
    except Bad:  # GitHubの画面で直した分などが先にあるときは、取り込んでから送る
        git("pull", "--rebase", "--autostash", "origin", branch)
        git("push", "origin", f"HEAD:{branch}")
    return branch


def wait(url, data, dest, limit=900):
    start = time.time()
    target = url.rstrip("/") + "/" + dest
    print("公開されるのを待っています（最大15分。やめるときは Ctrl+C）")
    while time.time() - start < limit:
        try:
            req = urllib.request.Request(f"{target}?t={time.time()}", headers={"Cache-Control": "no-cache"})
            if urllib.request.urlopen(req, timeout=30).read() == data:
                print(f"公開されました。かかった時間：{time.time() - start:.0f}秒")
                return
        except (urllib.error.URLError, OSError):
            pass
        time.sleep(5)
    raise Bad("15分待っても公開されませんでした。GitHubの Actions の画面を確かめてください。")


def main():
    p = argparse.ArgumentParser(description="講座で録ったギターのWAVを確認して、GitHubに送ります。")
    p.add_argument("session", type=int, help="何回目の講座か（1 か 2）")
    p.add_argument("wav", help="WAVファイル（ターミナルにドラッグすると場所が入ります）")
    p.add_argument("--check", action="store_true", help="確認だけして、送らない")
    p.add_argument("--yes", action="store_true", help="気になる点があっても、聞かずに進める")
    p.add_argument("--url", help="公開先のURL。公開されるまでの時間を測る")
    a = p.parse_args()
    try:
        song = json.loads((ROOT / "song.json").read_text(encoding="utf-8"))
        dest, name = target(song, a.session)
        src = Path(a.wav).expanduser()
        if not src.is_file():
            raise Bad(f"ファイルが見つかりません：{src}")
        data = src.read_bytes()
        if len(data) > 95 * 1024 * 1024:
            raise Bad("ファイルが大きすぎます（95MBまで）。書き出す範囲を確かめてください。")
        info = read_wav(data)
        print(f"{name}のギター：{info['sec']:.2f}秒 / {info['rate']}Hz / {info['bits']}ビット / {'モノラル' if info['ch'] == 1 else 'ステレオ'} / "
              f"最大 {info['peak']:.1f}dB / {len(data) / 1e6:.1f}MB")
        notes = check(info, song)
        old = ROOT / dest
        if old.exists() and old.read_bytes() != data:
            notes.append(f"{name}のギターは、もうあります。送ると入れ替わります。")
        for n in notes:
            print(f"注意：{n}")
        if a.check:
            print("確認だけで終わりました。まだ送っていません。")
            return
        if notes and not a.yes and input("このまま送りますか？ [y/N] ").strip().lower() != "y":
            print("送らずに終わりました。")
            return
        print(f"送りました（{publish(data, dest, name)}）。公開されたら、アプリの「更新」で届きます。")
        if a.url:
            wait(a.url, data, dest)
    except Bad as e:
        sys.exit(f"エラー：{e}")
    except KeyboardInterrupt:
        sys.exit("\nやめました。")


if __name__ == "__main__":
    main()
