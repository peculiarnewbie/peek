"""Further checks for one paired Input recorder on the portrait POCO.
Run with replay.ts, the adb reverse and --test-host --instrument. Clipboard
round-trip is opt-in and only runs with an empty, focused clipboard.
"""
import sys
import time

from measure_phone import adb, host, tap

APP = 'dev.peek.blood'
COMPONENT = APP + '/.MainActivity'


def reset(action='android.intent.action.MAIN', options=''):
    adb('shell', f'am force-stop {APP}; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
    adb('shell', f'am start -W -n {COMPONENT} -a {action} {options} >/dev/null')
    time.sleep(1)


def press(*actions):
    for action in actions:
        tap(APP, action)
        time.sleep(.4)


def buttons(*pairs):
    press(*(f'tap {x} {y}' for x, y in pairs))


def probe(name):
    adb('shell', 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
    text = adb('shell', f'am instrument -w -e probe {name} {APP}/.InputTest')
    if 'INSTRUMENTATION_CODE: -1' not in text:
        raise RuntimeError(text)
    print(text.strip(), flush=True)
    if name == 'clipboard' and 'skipped' not in text:
        assert host()['events']['clip'] == host()['events']['image'] == 1


def timing():
    for _ in range(5):
        reset(options='--ez timing true')
        pid = adb('shell', 'pidof ' + APP).strip()
        buttons((535,700))
        time.sleep(.3)
        assert host()['events']['ack'] == 1
        marks = adb('logcat', '-d', '--pid=' + pid, '-s', 'Peek')
        print(next(line.split('microseconds ')[1] for line in marks.splitlines() if 'first microseconds' in line), flush=True)


def controls():
    host('exercise')
    reset()
    buttons((535,700), (58,2200))
    press('swipe 519 1870 519 1870 920')
    count = host()['events']['k']
    assert count >= 6
    time.sleep(.35)
    assert host()['events']['k'] == count
    print('held key and release', count, flush=True)
    press('keyevent KEYCODE_BACK')
    buttons((535,176), (450,176))
    press('swipe 521 1645 521 660 410')
    for monitor, x in [(1,771), (0,270)]:
        buttons((x,1969))
        assert host()['events']['monitor'] == monitor
    press('keyevent KEYCODE_BACK')
    host('block')
    time.sleep(.4)
    buttons((445,1425))
    assert host()['events'].get('b',0) == 0
    host('allow')
    time.sleep(.4)
    buttons((445,1425))
    assert host()['events']['b'] == 2
    buttons((352,177))
    assert host()['events']['visible'] == 0
    buttons((445,1425))
    assert host()['events']['visible'] == 1
    print('monitor, blocked input, pause and resume', flush=True)


def shortcuts():
    reset()
    buttons((490,224), (625,2180), (375,930), (365,1100), (363,1150), (363,1326))
    try:
        for slot in ['A','B']:
            n = host()['opens']
            reset(APP + '.' + slot)
            state = host()
            assert state['opens'] == n + 1 and state['events']['ack'] == 1
            print('shortcut', slot, flush=True)
    finally:
        reset()
        buttons((490,224), (625,2180), (375,930), (344,1020), (355,1150), (366,1242))


if __name__ == '__main__':
    rotation = adb('shell', 'settings get system accelerometer_rotation; settings get system user_rotation').split()
    try:
        adb('shell','settings put system accelerometer_rotation 0; settings put system user_rotation 0')
        host('plain')
        host('still')
        for check in sys.argv[1:]:
            if check in ('reader','clipboard','download'):
                probe(check)
            else:
                {'timing': timing, 'controls': controls, 'shortcuts': shortcuts}[check]()
    finally:
        adb('shell',f'am force-stop {APP}; settings put system accelerometer_rotation {rotation[0]}; settings put system user_rotation {rotation[1]}')
        host('plain')
