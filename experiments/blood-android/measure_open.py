#!/usr/bin/env python3
"""Time the way to a desktop in Peek Test and Peek Blood: the same connection and decoding code under both.

    bun host.ts & adb reverse tcp:19321 tcp:19321    # then pair Peek Test, and start Peek Blood with "--ez test true"
    measure_open.py ROUNDS [--video] [--out FILE.jsonl]

Each launch is cold. From one Perfetto trace, in ms:
  list    launch request until the buffer with the machine list is latched
  first   finger down on the machine until the first buffer with the desktop in it is latched
  again   the same a second time, after going back to the list
  drawn, drawn2    finger down until Pixels.java has drawn the desktop, for first and again
--video adds when a screen recording first shows each. The first round is thrown away.
"""
import json
from pathlib import Path
import re
import statistics
import subprocess
import sys
import tempfile
import time

from measure import CLIP, REMOTE, SIZE, adb, query, visible

# name: package, activity, layer with the list, which of its buffers has it, layer with the desktop
APPS = {
    "peek": ("dev.peek.app.test", "dev.peach.core.PeekActivity", "dev.peek.app.test/dev.peach.core.PeekActivity#%", 1,
             "dev.peek.app.test/dev.peach.core.PeekActivity#%"),
    "blood": ("dev.peek.blood", "dev.peek.blood.MainActivity", "%SurfaceView[dev.peek.blood%", 0,
              "dev.peek.blood/dev.peek.blood.MainActivity#%"),
}
CARD = "500 700"
CONFIG = """buffers { size_kb: 98304 fill_policy: DISCARD }
data_sources { config { name: "linux.ftrace" ftrace_config { atrace_categories: "am" } } }
data_sources { config { name: "android.surfaceflinger.frame" } }
duration_ms: 9500
"""


def run(name, video, work):
    package, activity, layer, nth, desktop = APPS[name]
    for other, *_ in APPS.values():
        adb("shell", "am", "force-stop", other)
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(0.8)
    if video:
        recorder = subprocess.Popen(["adb", "-d", "shell", "screenrecord", "--size", "%dx%d" % SIZE, "--bit-rate",
                                     "8M", "--time-limit", "9", CLIP], stdout=subprocess.DEVNULL)
        time.sleep(0.4)
    trace = subprocess.Popen(["adb", "-d", "shell", "perfetto -c - --txt -o " + REMOTE], stdin=subprocess.PIPE,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    trace.stdin.write(CONFIG.encode())
    trace.stdin.close()
    time.sleep(0.6)
    adb("logcat", "-c")
    adb("shell", f"am start -W -n {package}/{activity} >/dev/null; sleep 2; input tap {CARD}; sleep 1.5; "
                 f"input keyevent KEYCODE_BACK; sleep 1.2; input tap {CARD}")
    trace.wait()
    file = work / "trace"
    adb("pull", REMOTE, str(file))
    # Finger times are in uptime, which is the monotonic clock.
    [[start]] = query(file, f"select to_monotonic(ts) / 1e6 from slice where name = 'launching: {package}' order by ts limit 1;")
    start = float(start)
    latch = "select to_monotonic(ts) / 1e6 from frame_slice where name = 'Latch' and layer_name like '%s' order by ts;"
    page = [float(r[0]) for r in query(file, latch % layer)]
    # The desktop is in the first buffer begun after Pixels.java drew it. The next one shown can be older.
    window = [(float(a), float(b)) for a, b in query(file, f"""select to_monotonic(d.ts) / 1e6, to_monotonic(l.ts) / 1e6
        from frame_slice d join frame_slice l using (layer_name, frame_number)
        where d.name = 'Dequeue' and l.name = 'Latch' and layer_name like '{desktop}' order by d.ts;""")]
    # logcat has the wall clock, which the trace ties to the monotonic one.
    clocks = "select (select clock_value from clock_snapshot where clock_name = '%s' order by snapshot_id limit 1) / 1e6"
    [[wall]], [[mono]] = (query(file, clocks % c + ";") for c in ("REALTIME", "MONOTONIC"))
    said = []
    for line in adb("logcat", "-d", "-v", "epoch", "-v", "usec", "-s", "Peek").splitlines():
        found = re.match(r"\s*(\d+\.\d+) .* Peek\s*: ((?:down|frame) .*)", line)
        if found:
            said.append((float(found[1]) * 1000 - float(wall) + float(mono), found[2]))
    assert [m.split()[0] for _, m in said] == ["down", "frame"] * 2, said
    row = {"list": page[nth] - start}
    for tap, drawn, (_, down), (at, _) in (("first", "drawn", *said[:2]), ("again", "drawn2", *said[2:])):
        down = float(down.split()[1])
        row[tap] = next(shown for begun, shown in window if begun > at) - down
        row[drawn] = at - down
    if video:
        recorder.wait()
        clip = work / "clip.mp4"
        adb("pull", CLIP, str(clip))
        downs = [float(m.split()[1]) for _, m in said if m.startswith("down")]
        row["list_seen"] = visible(clip, start, downs[0])
        row["first_seen"] = visible(clip, downs[0], downs[0] + 1300)
        row["again_seen"] = visible(clip, downs[1], downs[1] + 1300)
    return {k: v and round(v, 1) for k, v in row.items()}


def main():
    out = open(sys.argv[sys.argv.index("--out") + 1], "a") if "--out" in sys.argv else None
    rows = []
    turn = adb("shell", "settings get system accelerometer_rotation; settings get system user_rotation").split()
    with tempfile.TemporaryDirectory() as directory:
        try:
            adb("shell", "settings put system accelerometer_rotation 0; settings put system user_rotation 0; "
                         "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
            for number in range(int(sys.argv[1]) + 1):
                names = list(APPS)[::1 if number % 2 else -1]
                row = {name: run(name, "--video" in sys.argv, Path(directory)) for name in names}
                if number:
                    rows.append(row)
                    print(json.dumps({n: row[n] for n in APPS}), file=out or sys.stdout, flush=True)
        finally:
            adb("shell", f"rm -f {REMOTE} {CLIP}; settings put system accelerometer_rotation {turn[0]}; "
                         f"settings put system user_rotation {turn[1]}")
    for name in APPS:
        for key in rows[0][name]:
            values = sorted(r[name][key] for r in rows if r[name][key] is not None)
            if values:
                print(f"{name:6} {key:11} {statistics.median(values):5.0f}  ({values[0]:.0f}-{values[-1]:.0f}, n={len(values)})")


if __name__ == "__main__":
    main()
