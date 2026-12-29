# A provider for tests: says how it was started, sends back binary, offers files.
import json, os, struct, sys

def send(kind, channel, payload):
    if not isinstance(payload, bytes): payload = json.dumps(payload).encode()
    sys.stdout.buffer.write(struct.pack('<IBQ', len(payload), kind, channel) + payload)
    sys.stdout.buffer.flush()

FDS = sorted(int(f) for f in os.listdir('/proc/self/fd') if os.path.exists(f'/proc/self/fd/{f}'))
page = {'page': 'page'} if os.path.isdir('page') else {}
send(7, 0, {'places': ['card'], 'remote': {'contract': 'x'}, 'events': ['screen'], **page})
opened, screen = {}, []
read = sys.stdin.buffer.read
while head := read(13):
    size, kind, channel = struct.unpack('<IBQ', head)
    payload = read(size)
    if kind == 1: opened[channel] = json.loads(payload)
    elif kind == 2: opened.pop(channel, None)
    elif kind == 4: send(4, channel, payload)
    elif channel == 0: screen.append(json.loads(payload)['screen'])
    else:
        ask = json.loads(payload)
        if ask['t'] == 'what':
            send(3, channel, {'cwd': os.getcwd(), 'settings': json.loads(os.environ.get('PEEK_SETTINGS', '{}')), 'data': os.environ.get('PEEK_DATA_DIR'), 'fds': FDS, 'opened': opened[channel], 'screen': screen, 'view_only': os.environ.get('PEEK_VIEW_ONLY')})
        elif ask['t'] == 'offer': send(8, channel, ask)
