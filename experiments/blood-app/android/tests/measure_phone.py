"""Cold launches or acknowledged replay against tests/replay.ts. No installs or screenshots."""
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "blood-android"))
from measure_open import APPS, CARD, CONFIG, adb, query

REMOTE = f"/data/misc/perfetto-traces/peek-blood-{os.getpid()}.pftrace"
NAMES = ["peek", "blood"] + (["vulkan"] if os.getenv("VULKAN") else [])


def host(path="state"):
    with urlopen(Request("http://127.0.0.1:19321/" + path, method="GET" if path == "state" else "POST")) as r:
        if path == "state":
            return json.load(r)


def tap(package, action):
    if package + "/" not in adb("shell", "dumpsys window | grep mCurrentFocus"):
        raise RuntimeError("test app lost focus")
    adb("shell", "input " + action)


def pss(package):
    text = adb("shell", "dumpsys meminfo " + package)
    return int(re.search(r"TOTAL PSS:\s*(\d+)", text)[1])


def motion(package, pid):
    def cpu():
        fields = adb("shell", "cat /proc/" + pid + "/stat").split(") ")[1].split()
        return (int(fields[11]) + int(fields[12])) * 1000 / hz
    hz = int(adb("shell", "getconf CLK_TCK"))
    before = host()
    assert before["connected"] and before["events"]["ack"] == 1, before
    start = cpu()
    host("play")
    for _ in range(300):
        time.sleep(.05)
        state = host()
        if before["opens"] != state["opens"] or not state["connected"]:
            raise RuntimeError("reconnected during replay")
        if state["events"]["ack"] == state["total"]:
            break
    else:
        raise RuntimeError("missing ACK")
    spent = cpu() - start
    n = state["total"] - 1
    time.sleep(.25)
    return dict(frames=n, mean=round(state["elapsed"]/n, 2), median=round(statistics.median(state["times"]), 2),
                cpu=round(spent/n, 2), pss=pss(package))


def start_trace(duration):
    trace = subprocess.Popen(["adb", "-d", "shell", "perfetto -c - --txt -o " + REMOTE],
                             stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    trace.stdin.write(CONFIG.replace("9500", str(duration)).encode())
    trace.stdin.close()
    time.sleep(.4)
    return trace


def launch(name, mode, work):
    vulkan = name == "vulkan"
    package, activity, layer, nth, desktop = APPS["blood" if vulkan else name]
    if vulkan:
        desktop = layer
        activity += " --ez vulkan true"
    for other, *_ in APPS.values():
        adb("shell", "am force-stop " + other)
    host(mode)
    adb("shell", "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
    time.sleep(.5)
    if mode == "still":
        trace = start_trace(6100)
    adb("shell", f"am start -W -n {package}/{activity}")
    time.sleep(1.15)
    pid = adb("shell", "pidof " + package).strip()
    tap(package, "tap " + CARD)
    time.sleep(.85)
    if mode != "still":
        if not os.getenv("CADENCE"):
            return motion(package, pid)
        # Separate trial: start tracing after the first frame and all UI
        # transitions. Count latched desktop buffers, independently of ACKs.
        time.sleep(.6)
        trace = start_trace(11000 if mode == "video" else 7000)
        row = motion(package, pid)
        trace.wait()
        file = work / "trace"
        adb("pull", REMOTE, str(file))
        times = [float(t) for t, in query(file, f"""select to_monotonic(ts) / 1e6 from frame_slice
            where name = 'Latch' and layer_name like '{desktop}' order by ts;""")]
        row["buffers"] = len(times)
        row["interval"] = round((times[-1]-times[0])/(len(times)-1), 2)
        return row
    tap(package, "keyevent KEYCODE_BACK")
    time.sleep(.75)
    tap(package, "tap " + CARD)
    trace.wait()
    file = work / "trace"
    adb("pull", REMOTE, str(file))
    [[start]] = query(file, f"select to_monotonic(ts) / 1e6 from slice where name = 'launching: {package}' order by ts limit 1;")
    latch = "select to_monotonic(ts) / 1e6 from frame_slice where name = 'Latch' and layer_name like '%s' order by ts;"
    page = [float(r[0]) for r in query(file, latch % layer)]
    # Same buffer correlation as measure_open.py. For the one-layer trial the
    # marker is just before Surface.show, which dequeues the Vulkan buffer.
    window = [(float(a), float(b)) for a,b in query(file, f"""select to_monotonic(d.ts) / 1e6, to_monotonic(l.ts) / 1e6
        from frame_slice d join frame_slice l using (layer_name, frame_number)
        where d.name = 'Dequeue' and l.name = 'Latch' and layer_name like '{desktop}' order by d.ts;""")]
    clocks = "select (select clock_value from clock_snapshot where clock_name = '%s' order by snapshot_id limit 1) / 1e6"
    [[wall]], [[mono]] = (query(file, clocks % c + ";") for c in ("REALTIME", "MONOTONIC"))
    said = []
    for line in adb("logcat", "-d", "--pid=" + pid, "-v", "epoch", "-v", "usec", "-s", "Peek").splitlines():
        found = re.match(r"\s*(\d+\.\d+) .* Peek\s*: ((?:down|frame) .*)", line)
        if found:
            at = float(found[1])*1000 - float(wall) + float(mono)
            if at >= float(start):
                said.append((at, found[2]))
    assert [m.split()[0] for _,m in said] == ["down","frame"]*2, said
    row = {"list":page[nth]-float(start)}
    for tap_name, (_, down), (at, _) in (("first", *said[:2]), ("again", *said[2:])):
        row[tap_name] = next(shown for begun, shown in window if begun > at) - float(down.split()[1])
    return {k:round(v,1) for k,v in row.items()}


if __name__ == "__main__":
    saved = adb("shell", "settings get system accelerometer_rotation; settings get system user_rotation").split()
    with tempfile.TemporaryDirectory() as tmp:
        try:
            adb("shell", "settings put system accelerometer_rotation 0; settings put system user_rotation 0")
            for mode in sys.argv[2:]:
                for i in range(int(sys.argv[1]) + int(mode == "still")):
                    for name in NAMES[i%len(NAMES):]+NAMES[:i%len(NAMES)]:
                        result = launch(name, mode, Path(tmp))
                        print(json.dumps(dict(mode=mode, run=i, name=name, **result)), flush=True)
        finally:
            adb("shell", f"rm -f {REMOTE}; settings put system accelerometer_rotation {saved[0]}; settings put system user_rotation {saved[1]}")
            for package, *_ in APPS.values():
                adb("shell", "am force-stop " + package)
