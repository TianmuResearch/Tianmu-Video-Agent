#!/usr/bin/env python3
"""分镜表提取管线：把一条样片拆成逐镜骨架 + 每镜参照图。

自动能拿准的只有「机械列」——镜号、起止、时长、参照图、以及镜头长度的统计特征。
景别/角度/运镜/演员/服装/道具/台词/备注 这些「手法列」必须看画面填，管线只负责留空位。

用法：
    python3 storyboard.py detect            # 全库扫一遍，只报镜数与时长分布
    python3 storyboard.py build <剧本名> <样片文件名>   # 生成骨架 JSON + 参照图
"""
import json, os, pathlib, re, subprocess, sys

ROOT = pathlib.Path(".")
HUB = ROOT / ".pi" / "skillhub"

# scdet 阈值：8 附近对带货短视频较稳（3 全是噪声，12 会漏切）。
# 仍会有误报/漏报，所以产出的是「候选」，最终以参照图目视校对为准。
SCDET_THRESHOLD = 8
# 两个切点靠得比这还近，认为是同一次转场被重复检出
MERGE_GAP = 0.35


def probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", str(path)],
        capture_output=True, text=True).stdout
    d = json.loads(out)
    v = next(s for s in d["streams"] if s["codec_type"] == "video")
    num, den = (v.get("r_frame_rate") or "30/1").split("/")
    return {
        "duration": round(float(d["format"]["duration"]), 2),
        "width": v["width"], "height": v["height"],
        "fps": round(float(num) / float(den), 2),
        "hasAudio": any(s["codec_type"] == "audio" for s in d["streams"]),
    }


def cuts(path):
    r = subprocess.run(
        ["ffmpeg", "-v", "info", "-i", str(path), "-filter:v", f"scdet=threshold={SCDET_THRESHOLD}", "-f", "null", "-"],
        capture_output=True, text=True)
    ts = [float(m) for m in re.findall(r"lavfi\.scd\.time:\s*([0-9.]+)", r.stderr)]
    merged = []
    for t in sorted(ts):
        if not merged or t - merged[-1] > MERGE_GAP:
            merged.append(t)
    return merged


def shots(path):
    m = probe(path)
    bounds = [0.0] + cuts(path) + [m["duration"]]
    out = []
    for i in range(len(bounds) - 1):
        s, e = bounds[i], bounds[i + 1]
        if e - s < 0.08:      # 不足 2-3 帧，判为检测抖动
            continue
        out.append({"no": len(out) + 1, "start": round(s, 2), "end": round(e, 2), "dur": round(e - s, 2)})
    return m, out


def still(path, t, dst):
    """取该镜中部一帧作参照图——起始帧常有转场残影"""
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{t}", "-i", str(path),
                    "-frames:v", "1", "-vf", "scale=-2:640", "-q:v", "3", "-update", "1", str(dst)],
                   capture_output=True)


def all_samples():
    for d in sorted(HUB.iterdir()):
        sd = d / "samples"
        if sd.is_dir():
            for f in sorted(sd.glob("*.mp4")):
                yield d.name, f


def cmd_detect():
    total_shots = 0
    rows = []
    for script, f in all_samples():
        m, sh = shots(f)
        total_shots += len(sh)
        avg = m["duration"] / len(sh) if sh else 0
        shortest = min((s["dur"] for s in sh), default=0)
        rows.append((script, f.name, m["duration"], len(sh), avg, shortest))
    print(f"{'剧本':32s} {'样片':30s} {'时长':>7s} {'镜数':>5s} {'均镜':>6s} {'最短':>6s}")
    for r in rows:
        print(f"{r[0]:32s} {r[1][:28]:30s} {r[2]:6.1f}s {r[3]:5d} {r[4]:5.1f}s {r[5]:5.2f}s")
    print(f"\n合计 {len(rows)} 条样片 / {total_shots} 个镜头")


def cmd_build(script, sample):
    src = HUB / script / "samples" / sample
    if not src.exists():
        sys.exit(f"找不到 {src}")
    m, sh = shots(src)
    sbdir = HUB / script / "storyboards"
    stills = sbdir / pathlib.Path(sample).stem
    stills.mkdir(parents=True, exist_ok=True)

    for s in sh:
        mid = s["start"] + s["dur"] / 2
        name = f"{s['no']:02d}.jpg"
        still(src, mid, stills / name)
        s.update({
            # ── 机械列：管线填 ──
            "still": f"{pathlib.Path(sample).stem}/{name}",
            # ── 手法列：留空待目视标注 ──
            "scene": "", "shootOrder": None, "mood": "", "location": "",
            "shotSize": "", "angle": "", "camera": "",
            "cast": "", "wardrobe": "", "props": "",
            "action": "", "line": "", "bgm": "", "note": "", "star": False,
        })

    doc = {
        "sample": sample,
        "meta": {**m, "shotCount": len(sh),
                 "avgShot": round(m["duration"] / len(sh), 2) if sh else 0},
        "annotated": False,          # 手法列是否已人工/目视填过
        "scenes": [],
        "shots": sh,
    }
    out = sbdir / f"{pathlib.Path(sample).stem}.json"
    out.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf8")
    print(f"{out}  —— {len(sh)} 镜，参照图 {stills}/")


if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] == "detect":
        cmd_detect()
    elif sys.argv[1] == "build":
        cmd_build(sys.argv[2], sys.argv[3])
