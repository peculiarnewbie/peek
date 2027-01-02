"""Compare the two POCO test apps against the same still replay and one pairing.
No other package may be tapped or captured. Imagery stays under .out.
"""
from pathlib import Path
import json
import subprocess as sp
import struct
import sys
import time

from measure_phone import adb, host, tap

ROOT = Path(__file__).resolve().parents[1] / '.out/look'
URL = 'https://peek.peculiarnewbie.com/'
PAIR = URL + 'pair?host=peek.test%3A19321#code=ABCD-EFGH-2345'


def validate(key, data):
    size = (2400, 1080) if key == 'landscape' else (1080, 2400)
    if data[:8] != b'\x89PNG\r\n\x1a\n' or struct.unpack('>II', data[16:24]) != size:
        raise ValueError(f'Unexpected display size for {key}, expected {size}')


def capture(name, fresh):
    shipping = name == 'shipping'
    package = 'dev.peek.app.test' if shipping else 'dev.peek.blood'
    component = package + ('/dev.peach.core.PeekActivity' if shipping else '/.MainActivity')
    out = ROOT / name
    out.mkdir(parents=True, exist_ok=True)

    def start(url=''):
        adb('shell', 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
        intent = f'-a android.intent.action.VIEW -d "{url}"' if url else '-a android.intent.action.MAIN'
        adb('shell', f'am start -W -n {component} {intent} >/dev/null')
        time.sleep(1.2)

    def reset():
        adb('shell', 'am force-stop ' + package)
        start()

    def shot(key):
        time.sleep(.45)
        if package + '/' not in adb('shell', 'dumpsys window | grep mCurrentFocus'):
            raise RuntimeError('test app lost focus')
        data = sp.check_output(['adb', '-d', 'exec-out', 'screencap', '-p'])
        validate(key, data)
        path = out / (key + '.png')
        path.write_bytes(data)
        sp.run(['magick', path, '-resize', '270x600', out / (key + '.small.png')], check=True)
        print(name, key, flush=True)

    def press(x, y=0):
        tap(package, f'tap {x} {y}' if y else 'keyevent KEYCODE_BACK')
        time.sleep(.42)

    old = name == 'before'
    saved = adb('shell', 'settings get system accelerometer_rotation; settings get system user_rotation').split()
    try:
        host('plain')
        host('still')
        adb('shell', 'settings put system accelerometer_rotation 0; settings put system user_rotation 0')
        reset()
        if fresh:
            shot('welcome')
            start(PAIR)
            time.sleep(.5)
            reset()
        if '--font' in sys.argv:
            if shipping:
                raise ValueError("font checks target only Peek Blood")
            original = adb('shell','settings get system font_scale').strip()
            try:
                for scale in ['1.3','2.0']:
                    adb('shell',f'settings put system font_scale {scale}')
                    time.sleep(.7)
                    reset()
                    shot('list-'+scale)
                    press(955,250)
                    shot('settings-'+scale)
                    press(270,2160)
                    shot('keyboard-'+scale)
            finally:
                adb('shell',f'settings put system font_scale {original}')
            return
        if '--extra' in sys.argv:
            press(339 if old else 370, 225)
            shot('add')
            reset()
            press(948 if old else 970, 694 if old else 790)
            shot('confirm')
            reset()
            if old:
                press(535, 974)
            else:
                press(160, 1020 if shipping else 1034)
            time.sleep(.65)
            shot('updates')
            reset()
            press(500,700)
            assert host()['connected']
            host('block')
            shot('blocked')
            host('allow')
            time.sleep(.5)
            host('beam')
            shot('beam')
            return
        shot('list')
        press(631 if old else 335, 353 if old else 378)
        shot('plugins')
        press(434 if old else 470, 225)
        shot('settings')
        for x, key in [(273,'keyboard'), (445,'general'), (620,'shortcuts'), (790,'manage'), (965,'machines')]:
            press(x, 2185)
            shot(key)
        reset()
        press(500, 700)
        assert host()['connected']
        shot('desktop')
        press(535, 176)
        shot('bar')
        press(535, 176)
        time.sleep(2)
        shot('stats')
        press(535, 176)
        press(350, 176)
        shot('paused')
        press(350, 176)
        press(634, 176)
        shot('keys')
        press(634, 176)
        press(60, 2190)
        shot('full')
        reset()
        adb('shell', 'settings put system user_rotation 1')
        time.sleep(1.3)
        shot('landscape')
        adb('shell', 'settings put system user_rotation 0')
        time.sleep(1.2)
        host('rich')
        start(URL+'screen/cafecafe00001111/files')
        shot('provider')
    finally:
        adb('shell', f'am force-stop {package}; settings put system accelerometer_rotation {saved[0]}; settings put system user_rotation {saved[1]}')
        host('plain')


def gallery(rows):
    """Inspect one aligned pair at a time on disk. Never upload screenshots."""
    buttons = ''.join(f'<option>{name}</option>' for name in rows)
    page = """<!doctype html><meta charset="utf-8"><title>Peek POCO comparisons</title>
<style>
body{font:16px system-ui;margin:1rem;background:#141413;color:#f0efec}
select,button{font:inherit;background:#2c2c2a;color:inherit;padding:.4rem}
main{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
figure{margin:0}figcaption{font-weight:600;margin:12px 0}img{width:100%;display:block}
figure a{display:block;overflow:hidden;aspect-ratio:1080/2144}
figure:not(:last-child) img{transform:translateY(-4.833333%)}
main.wide a{aspect-ratio:2}
main.wide figure:not(:last-child) img{width:111.111111%;transform:translateX(-5%)}
aside,p{color:#c3c2b7;line-height:1.4}section{overflow:auto}table{border-collapse:collapse}
th,td{text-align:right;padding:.4em 1em;border-bottom:1px solid #383835;font-variant-numeric:tabular-nums}
th:first-child,td:first-child{text-align:left}
</style>
<label>State <select id="state">OPTIONS</select></label>
<label>Blood <select id="version"><option>after</option><option>before</option></select></label>
<p id="score"></p><main></main>
<aside>Overlay takes red from Peek Test and green and blue from Blood. Red and cyan fringes show displaced edges.
Open an image to inspect original pixels. Scores exclude the system bars.</aside>
<section><table><thead><tr><th>State</th><th>Any difference before</th><th>After</th>
<th>Over 5% before</th><th>After</th></tr></thead><tbody></tbody></table></section>
<script>
const rows = DATA;
const state = document.querySelector('#state'), version = document.querySelector('#version');
function show() {
 const name = state.value, k = version.value, row = rows[name][k];
 document.querySelector('#score').textContent = row ? row['0%']+'% differ, '+row['5%']+'% by over 5% of at least one RGB channel' : 'Missing';
 document.querySelector('main').classList.toggle('wide', name === 'landscape');
 const boxes = [['shipping','Peek Test'], [k,'Peek Blood'],[k+'-overlay','Overlay']];
 document.querySelector('main').innerHTML = boxes.map(([folder,title])=>{
    const file = folder+'/'+name+'.png';
    return '<figure><figcaption>'+title+'</figcaption><a href="'+file+'"><img alt="'+title+'" src="'+file+'"></a></figure>';
 }).join('');
}
state.onchange = version.onchange = show;
document.querySelector('tbody').innerHTML = Object.entries(rows).map(([name,row])=>
    '<tr><td>'+name+'</td>'+['0%','5%'].flatMap(t=>['before','after'].map(k=>'<td>'+(row[k]?.[t]??'–')+'%</td>')).join('')+'</tr>').join('');
show();
</script>"""
    (ROOT / 'index.html').write_text(page.replace('OPTIONS', buttons).replace('DATA', json.dumps(rows)))


def compare(sets):
    # Both apps occupy the same 1080 x 2400 display. Remove status and
    # navigation bars only. No translation, resampling or masks in the score.
    rows = {}
    for source in sorted((ROOT / 'shipping').glob('*.png')):
        if source.name.endswith('.small.png'):
            continue
        crop = '2160x1080+120+0' if source.stem == 'landscape' else '1080x2144+0+116'
        validate(source.stem, source.read_bytes())
        scores = {}
        for name in sets:
            other = ROOT / name / source.name
            validate(source.stem, other.read_bytes())
            dest = ROOT / (name + '-overlay')
            dest.mkdir(exist_ok=True)
            # Red from Peek Test, green and blue from Blood. Coincident
            # edges remain neutral, displacements have coloured fringes.
            sp.run(['magick', source, other, '-crop', crop, '+repage',
                    '-channel', 'GB', '-compose', 'Copy', '-composite', '+channel',
                    dest / source.name], check=True)
            scores[name] = {}
            for fuzz in ('0%', '5%'):
                # Count if any RGB channel differs by more than the threshold.
                result = sp.run(['magick', source, other, '-crop', crop, '+repage',
                                 '-alpha', 'off', '-compose', 'difference', '-composite',
                                 '-channel', 'RGB', '-separate', '-evaluate-sequence', 'max',
                                 '-threshold', fuzz, '-format', '%[fx:mean]', 'info:'], check=True, capture_output=True)
                scores[name][fuzz] = round(float(result.stdout) * 100, 3)
        rows[source.stem] = scores
        print(source.stem, scores, flush=True)
    if not rows:
        raise ValueError('Capture Peek Test first')
    gallery(rows)
    (ROOT / 'scores.json').write_text(json.dumps(rows, indent=2) + '\n')


if __name__ == '__main__':
    if '--compare' in sys.argv:
        compare(['before', 'after'])
        sys.exit()
    for name in sys.argv[1:]:
        if name in ('before', 'after', 'shipping'):
            capture(name, '--fresh' in sys.argv)
