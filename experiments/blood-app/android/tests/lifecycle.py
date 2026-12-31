"""With only Peek Blood and replay.ts. No recording, screenshot or log access."""
import time
from measure_phone import adb, host, tap

package = "dev.peek.blood"
saved = adb("shell", "settings get system accelerometer_rotation; settings get system user_rotation").split()


def resume():
    adb("shell", f"am start -W -n {package}/.MainActivity")
    time.sleep(.85)


def connected():
    for _ in range(50):
        state = host()
        if state["connected"] and state["events"].get("ack"):
            return state["opens"]
        time.sleep(.05)
    raise RuntimeError("no picture")


try:
    adb("shell", f"am force-stop {package}; settings put system accelerometer_rotation 0; settings put system user_rotation 0")
    adb("shell", "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
    host("still")
    resume()
    tap(package, "tap 500 700")
    opened = connected()
    adb("shell", "settings put system user_rotation 1")
    time.sleep(1)
    tap(package, "tap 1100 500")
    time.sleep(.3)
    assert host()["events"]["b"] == 2
    adb("shell", "settings put system user_rotation 0")
    time.sleep(1)
    tap(package, "keyevent KEYCODE_HOME")
    time.sleep(.6)
    assert host()["events"]["visible"] == 0
    host("close?code=4100")
    time.sleep(.85)
    assert not host()["connected"] and host()["opens"] == opened
    resume()
    assert connected() == opened + 1
    host("close?code=4100")
    time.sleep(.6)
    assert connected() == opened + 2
    print("rotation, pause, deferred and foreground reconnect passed")
    for code in (4401,4403,4426):
        n = connected()
        host("close?code="+str(code))
        time.sleep(.8)
        assert not host()["connected"] and host()["opens"] == n
        tap(package, "keyevent KEYCODE_BACK")
        time.sleep(.45)
        tap(package, "tap 500 700")
        assert connected() == n + 1
        print(code, "stayed closed until explicit reopen")
finally:
    adb("shell", f"am force-stop {package}; settings put system accelerometer_rotation {saved[0]}; settings put system user_rotation {saved[1]}")
