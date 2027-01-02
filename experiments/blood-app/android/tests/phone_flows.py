"""POCO portrait, one synthetic pairing. No install, permission prompts or clipboard.
Run against tests/replay.ts via adb reverse. Only test packages may receive input.
"""
import time
from measure_phone import adb, host, tap

APP = "dev.peek.blood"
BASE = "https://peek.peculiarnewbie.com/"
PAIR = BASE + "pair?host=peek.test%3A19321#code=ABCD-EFGH-2345"


def launch(action):
    adb("shell", f"am start -W -n {APP}/.MainActivity -a " + action + " >/dev/null")
    time.sleep(.6)


def expect(label, predicate):
    for _ in range(50):
        if predicate(host()):
            print(label, flush=True)
            return
        time.sleep(.06)
    raise RuntimeError(label + " failed")


def press(value):
    tap(APP, value)
    time.sleep(.4)


def picture(s):
    return s["connected"] and s["events"].get("ack", 0) > 0


if __name__ == "__main__":
    saved = adb("shell", "settings get system accelerometer_rotation; settings get system user_rotation").split()
    try:
        host("plain")
        host("still")
        adb("shell", f"am force-stop {APP}; settings put system accelerometer_rotation 0; settings put system user_rotation 0")
        adb("shell", "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
        launch("android.intent.action.MAIN")
        # Only the local fixture's shared pairing code may open this connection.
        launch(f'android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT "{PAIR}"')
        expect("pair from shared text", picture)
        press("keyboard keyevent KEYCODE_TAB")
        expect("hardware Tab down and up", lambda s: s["events"].get("k") == 2)
        press("mouse tap 470 1000")
        expect("mouse down and up", lambda s: s["events"].get("b") == 2)
        press("tap 535 175")
        press("tap 350 175")
        expect("paused", lambda s: s["events"].get("visible") == 0)
        press("tap 495 1510")
        expect("resumed on tap", lambda s: s["events"].get("visible") == 1)
        press("tap 813 175")
        press("keyevent KEYCODE_BACK")
        expect("back from fullscreen", picture)
        launch("android.intent.action.VIEW -d " + BASE + "plugins")
        expect("leave desktop for Plugins", lambda s: not s["connected"])
        host("rich")
        launch("android.intent.action.VIEW -d " + BASE + "screen/cafecafe00001111/files")
        expect("provider handshake", lambda s: s["pageReply"])
    finally:
        adb("shell", f"am force-stop {APP}; settings put system accelerometer_rotation {saved[0]}; settings put system user_rotation {saved[1]}")
        host("plain")
