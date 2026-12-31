"""取り込みスクリプトのテスト。仮のフォルダにコピーして動かすので、本物の song.json と音源には触らない。
実行：python3 tests/test_import.py"""
import array
import json
import math
import random
import shutil
import subprocess
import tempfile
import unicodedata
import unittest
import wave
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent


def write(path, ch=1, rate=44100, sec=25.6, right="same", amp=9000):
    n = round(sec * rate)
    left = [int(amp * math.sin(i * 0.05)) for i in range(n)]
    a = array.array("h", left)
    if ch == 2:
        r = {"same": left, "other": left[::-1], "dither": [x + random.choice((0, 0, 1)) for x in left]}[right]
        a = array.array("h", [x for p in zip(left, r) for x in p])
    with wave.open(str(path), "wb") as f:
        f.setnchannels(ch); f.setsampwidth(2); f.setframerate(rate); f.writeframes(a.tobytes())


class Import(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo, self.dir = Path(self.tmp.name) / "repo", Path(self.tmp.name) / "書き出し"
        for d in (self.repo / "tools", self.repo / "audio", self.dir):
            d.mkdir(parents=True)
        for f in ("import_tracks.py", "common.py"):
            shutil.copy(SRC / "tools" / f, self.repo / "tools")
        shutil.copy(SRC / "song.json", self.repo)
        (self.repo / "audio/t30.mp3").write_bytes(b"old")

    def tearDown(self):
        self.tmp.cleanup()

    def go(self, *a):
        r = subprocess.run(["python3", str(self.repo / "tools/import_tracks.py"), str(self.dir), *a], capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr

    def song(self):
        return json.loads((self.repo / "song.json").read_text())

    def info(self, tid):
        r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=channels,bit_rate,sample_rate", "-of", "json",
                            str(self.repo / f"audio/{tid}.mp3")], check=True, capture_output=True)
        s = json.loads(r.stdout)["streams"][0]
        return s["channels"], int(s["bit_rate"]) // 1000, int(s["sample_rate"])

    def test_all(self):
        mac = unicodedata.normalize("NFD", "10 ギター.wav")
        write(self.dir / "1 ドラム.wav", 2, right="other"); write(self.dir / "2 Pad.wav", 2, right="other")
        write(self.dir / "3 Bass.wav", 2, right="dither"); write(self.dir / mac)
        before = (self.repo / "song.json").read_text()
        code, out = self.go("--check"); self.assertEqual(code, 0, out)
        self.assertEqual((self.repo / "song.json").read_text(), before); self.assertTrue((self.repo / "audio/t30.mp3").exists())

        code, out = self.go(); self.assertEqual(code, 0, out)
        s = self.song()
        self.assertEqual([t["name"] for t in s["tracks"]], ["Gt Cons", "1 ドラム", "2 Pad", "3 Bass", "10 ギター"])
        self.assertEqual([self.info(f"t0{i}") for i in range(1, 5)], [(2, 160, 44100), (2, 128, 44100), (1, 80, 44100), (1, 80, 44100)])
        self.assertFalse((self.repo / "audio/t30.mp3").exists())
        self.assertEqual(sorted(json.loads((self.repo / "audio/files.json").read_text())), ["t01.mp3", "t02.mp3", "t03.mp3", "t04.mp3"])
        # アプリの検査にも通る
        subprocess.run(["node", "--input-type=module", "-e", f"import {{parseSong}} from '{SRC}/js/song.js'; import fs from 'fs'; parseSong(fs.readFileSync('{self.repo}/song.json','utf8'))"], check=True)

        # 名前とグループと並び順を付けた後の、差し替えと追加
        s["tracks"][4].update(name="エレキ", group="gt", required=True); s["groups"].insert(0, {"id": "gt", "name": "ギター"}); s["tracks"].reverse(); s["memo"] = "残す"
        text = json.dumps(s, ensure_ascii=False, indent=3); (self.repo / "song.json").write_text(text)
        old = (self.repo / "audio/t04.mp3").read_bytes()
        (self.dir / "2 Pad.wav").unlink(); write(self.dir / mac, amp=3000)
        code, out = self.go(); self.assertEqual(code, 0, out); self.assertIn("2 Pad", out)
        self.assertEqual((self.repo / "song.json").read_text(), text); self.assertNotEqual((self.repo / "audio/t04.mp3").read_bytes(), old)
        self.assertTrue((self.repo / "audio/t02.mp3").exists())
        write(self.dir / "11 新.wav"); code, out = self.go(); self.assertEqual(code, 0, out)
        t = self.song(); self.assertEqual(t["tracks"][:-1], s["tracks"]); self.assertEqual(t["memo"], "残す"); self.assertEqual((t["tracks"][-1]["id"], t["tracks"][-1]["name"]), ("t05", "11 新"))

    def test_problems(self):
        write(self.dir / "a.wav", rate=48000); write(self.dir / "b.wav", rate=48000)
        write(self.dir / "c.wav", rate=44100); write(self.dir / "d.wav", rate=48000, sec=20); write(self.dir / "e.wav", rate=48000, amp=0)
        code, out = self.go("--check"); self.assertEqual(code, 0, out)
        for x in ("c.wav：サンプルレート", "d.wav：長さが 20.000秒", "e.wav：ほとんど無音"):
            self.assertIn(x, out)
        code, out = self.go("--check", "--bars", "32"); self.assertIn("短いです", out)
        self.assertIn("0小節目の頭から17小節目の終わりまで", self.go("--check")[1]); self.assertNotIn("短いです", self.go("--check", "--start-bar", "1")[1])
        code, out = self.go(); self.assertEqual(self.song()["sampleRate"], 48000)
        self.assertEqual([t.get("startBar") for t in self.song()["tracks"]], [0] * 6)
        self.assertNotIn("位置がずれる", self.go("--check")[1]); self.assertIn("位置がずれる", self.go("--check", "--start-bar", "1")[1])
        good = (self.repo / "song.json").read_text(), (self.repo / "audio/t01.mp3").read_bytes()
        (self.dir / "f.wav").write_bytes(b"x" * 100); code, out = self.go(); self.assertNotEqual(code, 0); self.assertIn("f.wav", out)
        self.assertEqual(good, ((self.repo / "song.json").read_text(), (self.repo / "audio/t01.mp3").read_bytes()))


if __name__ == "__main__":
    unittest.main()
