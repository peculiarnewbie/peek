#!/usr/bin/env python3
"""Time cold launches of Peek and Peek Blood on the phone connected over adb, taking turns.

    measure.py ROUNDS [--video] [--out FILE.jsonl]

Milliseconds from Android's launch request until the first buffer with the page in it is latched
for display (its GPU work done), from a Perfetto trace. Peek's first buffer is blank and its page
is the second; Blood's page is the first buffer of its SurfaceView. --video checks that instead
from a screen recording: when the page as it ends up is first on the screen, launch animation and
all. The first round is thrown away. Installs nothing; both apps must be installed.
"""
import json
from pathlib import Path
import re
import statistics
import struct
import subprocess
import sys
import tempfile
import time

# name: package, activity, layer with the page, which of its buffers has the page
APPS = {
    "peek": ("dev.peek.app", "dev.peach.core.PeekActivity", "dev.peek.app/dev.peach.core.PeekActivity#%", 1),
    "blood": ("dev.peek.blood", ".MainActivity", "%SurfaceView[dev.peek.blood%", 0),
    "stock": ("dev.peek.blood", ".MainActivity --ez stock true", "%SurfaceView[dev.peek.blood%", 0),
    "blank": ("dev.peek.blood", ".BlankActivity", "dev.peek.blood/dev.peek.blood.BlankActivity#%", 0),
}
CONFIG = """buffers { size_kb: 65536 fill_policy: DISCARD }
data_sources { config { name: "linux.ftrace" ftrace_config {
  atrace_categories: "am" atrace_categories: "view" atrace_categories: "gfx" atrace_apps: "%s" } } }
data_sources { config { name: "android.surfaceflinger.frame" } }
data_sources { config { name: "linux.process_stats" process_stats_config { scan_all_processes_on_start: true } } }
duration_ms: 2600
"""
REMOTE = "/data/misc/perfetto-traces/peek-launch.pftrace"
CLIP = "/data/local/tmp/peek-launch.mp4"
PROCESSOR = next((Path.home() / ".local/share/perfetto/prebuilts").glob("trace_processor_shell-*"))
SIZE = (270, 600)


def adb(*command, **more):
    return subprocess.run(["adb", "-d", *command], check=True, capture_output=True, text=True, **more).stdout


def query(trace, sql):
    file = trace.with_suffix(".sql")
    file.write_text(sql)
    out = subprocess.run([PROCESSOR, "-q", file, trace], check=True, capture_output=True, text=True).stdout
    return [line.replace('"', "").split(",") for line in out.strip().splitlines()[1:]]


def visible(clip, launch, end=None):
    """When the recording first shows the page as it ends up (or as it is at `end`), below the status bar."""
    data = clip.read_bytes()
    at = data.rindex(b"#VV1NSC0PET1ME2#") + 16
    _version, _offset, count = struct.unpack_from("<iqi", data, at)
    stamps = struct.unpack_from(f"<{count}q", data, at + 16)
    w, h = SIZE
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", clip, "-fps_mode", "passthrough", "-f", "rawvideo",
                          "-pix_fmt", "gray", "-"], check=True, capture_output=True).stdout
    frames = [raw[i:i + w * h] for i in range(0, len(raw), w * h)]
    assert len(frames) == count, (len(frames), count)
    part = slice(w * h // 12, w * h * 11 // 12)
    last = frames[-1 if end is None else max(i for i, t in enumerate(stamps) if t / 1e6 < end)][part]
    ink = [i for i, p in enumerate(last) if p > 90]
    for frame, stamp in zip(frames, stamps):
        if stamp / 1e6 < launch:
            continue
        now = frame[part]
        # Most of the ink is there, at over half its strength.
        if sum(now[i] > last[i] * 0.6 for i in ink) > 0.9 * len(ink) and sum(now) < 1.3 * sum(last):
            return stamp / 1e6 - launch
    return None


def launch(name, video, work):
    package, activity, layer, nth = APPS[name]
    for other, *_ in APPS.values():
        adb("shell", "am", "force-stop", other)
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(0.8)
    recorder = None
    if video:
        recorder = subprocess.Popen(["adb", "-d", "shell", "screenrecord", "--size", "%dx%d" % SIZE, "--bit-rate",
                                     "6M", "--time-limit", "3", CLIP], stdout=subprocess.DEVNULL)
        time.sleep(0.4)
    trace = subprocess.Popen(["adb", "-d", "shell", "perfetto -c - --txt -o " + REMOTE], stdin=subprocess.PIPE,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    trace.stdin.write((CONFIG % package).encode())
    trace.stdin.close()
    time.sleep(0.6)
    result = dict(re.findall(r"^([A-Za-z]+):\s*(\S+)", adb("shell", "am", "start", "-W", "-n",
                                                         *f"{package}/{activity}".split()), re.M))
    assert result["LaunchState"] == "COLD", result
    trace.wait()
    file = work / "trace"
    adb("pull", REMOTE, str(file))
    [[start]] = query(file, f"select ts / 1e6 from slice where name = 'launching: {package}' order by ts limit 1;")
    start = float(start)
    latches = query(file, "select ts / 1e6 from frame_slice where name = 'Latch' and layer_name like "
                          f"'{layer}' order by ts;")
    row = {"am": int(result["TotalTime"]), "page": round(float(latches[nth][0]) - start, 1)}
    if recorder:
        recorder.wait()
        clip = work / "clip.mp4"
        adb("pull", CLIP, str(clip))
        seen = visible(clip, start)
        row["seen"] = seen and round(seen, 1)
    return row


def main():
    rounds = int(sys.argv[1])
    video = "--video" in sys.argv
    out = open(sys.argv[sys.argv.index("--out") + 1], "a") if "--out" in sys.argv else None
    names = sys.argv[sys.argv.index("--only") + 1].split(",") if "--only" in sys.argv else list(APPS)
    rows = []
    turn = adb("shell", "settings get system accelerometer_rotation; settings get system user_rotation").split()
    with tempfile.TemporaryDirectory() as directory:
        try:
            adb("shell", "settings put system accelerometer_rotation 0; settings put system user_rotation 0; "
                         "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
            for number in range(rounds + 1):
                order = names[number % len(names):] + names[:number % len(names)]
                row = {name: launch(name, video, Path(directory)) for name in order}
                if number:
                    rows.append(row)
                    print(json.dumps({n: row[n] for n in names}), file=out or sys.stdout, flush=True)
        finally:
            adb("shell", f"rm -f {REMOTE} {CLIP}; settings put system accelerometer_rotation {turn[0]}; "
                         f"settings put system user_rotation {turn[1]}")
    for name in names:
        line = {}
        for key in rows[0][name]:
            values = sorted(r[name][key] for r in rows if r[name][key] is not None)
            line[key] = f"{statistics.median(values):.0f} ({values[0]:.0f}-{values[-1]:.0f}, n={len(values)})" if values else "none"
        print(f"{name:6}", line)


if __name__ == "__main__":
    main()
