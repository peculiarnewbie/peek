# The vitals and power providers beside peek's own, given the same requests:
# do they answer alike? And does a wake packet leave as it should?
#
#   python3 tests/twins.py [RUST_PEEK]
#
# Runs itself again in a network of its own, where nothing reaches anybody.
import json, os, re, socket, struct, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
BLOOD = os.path.join(HERE, '../peek-blood')
RUST = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '../../../target/release/peek')
MAC, OTHER = '0a:1b:2c:3d:4e:5f', '0a:1b:2c:3d:4e:60'

if os.environ.get('ALONE') != '1':
    setup = 'ip link set lo up; ip link add lan0 type dummy; ip addr add 10.9.0.5/24 dev lan0; ip link add ts0 type dummy; ip addr add 100.70.1.2/10 dev ts0; ip link set lan0 up; ip link set ts0 up; exec "$@"'
    sys.exit(subprocess.run(['unshare', '-rn', 'sh', '-c', setup, 'sh', sys.executable, '-I', os.path.abspath(__file__), RUST], env={**os.environ, 'ALONE': '1'}).returncode)

class Provider:
    def __init__(self, program, name, env, *flags):
        self.p = subprocess.Popen([program, '--provider', name, *flags], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        self.about, self.n = self.hear(7), 0
    def hear(self, kind=3):
        while True:
            size, k, _ = struct.unpack('<IBQ', self.p.stdout.read(13))
            payload = self.p.stdout.read(size)
            if k == kind: return json.loads(payload)
    def ask(self, m):
        self.n += 1
        self.say(1, b'{}')
        self.say(3, json.dumps(m).encode())
        answer = self.hear()
        self.say(2, b'')
        return answer
    def say(self, kind, payload):
        self.p.stdin.write(struct.pack('<IBQ', len(payload), kind, self.n) + payload)
        self.p.stdin.flush()
    def end(self):
        self.p.stdin.close()
        return self.p.wait(5)

failures = 0
def check(what, ok, detail=''):
    global failures
    failures += not ok
    print(f"  {'ok  ' if ok else 'FAIL'} {what}", '' if ok else detail, flush=True)

peers = [
    {'id': 'a', 'name': 'LAPTOP', 'up': False, 'record': {'name': 'L', 'mac': MAC, 'addr': '10.9.0.7/24', 'adapter': 'Some Ethernet', 'standby': 'modern', 'lan': ['10.9.0.7/24'], 'wakes': True, 'unwoken': {}}},
    {'id': 'b', 'name': 'AWAY', 'up': False, 'record': {'name': 'B', 'mac': OTHER, 'addr': '10.8.0.7/24'}},
    {'id': 'c', 'name': 'NEW', 'up': True, 'record': None},
    {'id': 'd', 'name': '', 'up': False, 'record': {'name': 'BARE', 'mac': '0A-1B-2C-3D-4E-61', 'addr': '10.9.0.9/24'}},
]
card = {'t': 'view', 'place': 'card', 'peers': peers}
asks = [card, {'t': 'view', 'place': 'card'}, {'t': 'view', 'place': 'page'}, {'t': 'info'}, {'t': 'sleep'}, {'t': 'nonsense'}, {},
    {'t': 'wake'}, {'t': 'wake', 'mac': MAC, 'addr': '10.8.0.1/24'}, {'t': 'wake', 'mac': MAC, 'addr': '10.9.0.7/24', 'after': 301},
    {'t': 'peer', 'do': {'t': 'sleep'}}, {'t': 'do', 'do': {'t': 'sleep'}, 'peers': peers}, {'t': 'peer', 'do': {'t': 'wake', 'mac': MAC, 'addr': '10.9.0.7/24', 'after': 200, 'timer': True}}, card,
    {'t': 'do', 'do': {'t': 'wake', 'mac': '0a:1b:2c:3d:4e:61', 'addr': '10.9.0.9/24'}, 'peers': peers}]

with tempfile.TemporaryDirectory(prefix='peek-twins-') as config:
    for view_only in ['0', '1']:
        env = {**os.environ, 'PEEK_CONFIG_DIR': config, 'PEEK_VIEW_ONLY': view_only}
        ours, theirs = Provider(BLOOD, 'power', env), Provider(RUST, 'power', env, *(['--view-only'] if view_only == '1' else []))
        check('power says the same of itself', ours.about == theirs.about, (ours.about, theirs.about))
        for ask in asks:
            a, b = ours.ask(ask), theirs.ask(ask)
            if 'why' in a and str(a.get('why', '')).startswith('no request is called'): a = b = {'t': a['t'], 'said': 'no request is called' in b['why']}
            check(f"power{' on a view-only machine' if view_only == '1' else ''}: {json.dumps(ask)[:70]}", a == b, f'\n    {a}\n    {b}')
        check('and ends with the host', ours.end() == 0)
        theirs.p.kill()

    env = {**os.environ, 'PEEK_CONFIG_DIR': config}
    ear = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    ear.bind(('0.0.0.0', 9))
    ear.settimeout(3)
    ours = Provider(BLOOD, 'power', env)
    sent = ours.ask({'t': 'wake', 'mac': MAC, 'addr': '10.9.0.7/24'})
    packet, sender = ear.recvfrom(200)
    check('a wake packet goes onto the network', sent['t'] == 'wake-sent' and sender[0] == '10.9.0.5' and packet == b'\xff' * 6 + bytes.fromhex(MAC.replace(':', '')) * 16, (sent, sender, packet))
    ours.end()

    ours, theirs = [Provider(p, 'vitals', env) for p in (BLOOD, RUST)]
    # The figures move between two readings.
    plain = lambda m: re.sub(r'[0-9.]+', '#', json.dumps(m))
    check('vitals says the same of itself', ours.about == theirs.about)
    for ask in [{'t': 'view', 'place': 'card'}, {'t': 'view', 'place': 'page'}, {'t': 'view'}, {'t': 'do'}]:
        a, b = ours.ask(ask), theirs.ask(ask)
        check(f'vitals: {json.dumps(ask)}', plain(json.loads(json.dumps(a, sort_keys=True))) == plain(json.loads(json.dumps(b, sort_keys=True))), f'\n    {a}\n    {b}')
    a, b = [p.ask({'t': 'view', 'place': 'page'})['view']['items'][1]['meters'] for p in (ours, theirs)]
    check('and near the same figures', all(abs(x['fraction'] - y['fraction']) < 0.03 for x, y in zip(a, b)), (a, b))
    check('and ends with the host', ours.end() == 0)
    theirs.p.kill()
sys.exit(failures > 0)
