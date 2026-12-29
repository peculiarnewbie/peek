"""A Wayland compositor with one known 1920x1080 picture, for tests.

    fake_compositor.py SOCKET

The left half is a gradient, the right half two-colour stripes. Lines on
stdin change it: `rect X Y W H RRGGBB` fills, and `slide X Y W H N` draws a
detailed picture there, moved N pixels, and `scroll X Y W H N` a page of
made-up text from N rows down. `copy JSON` puts a text on
the clipboard and `copy-png BASE64` an image. Every virtual pointer request is
printed as a line, and so is `release` when a capture is let go.
"""
import base64, hashlib, json, mmap, os, re, selectors, socket, struct, sys, threading

W, H = 1920, 1080
pixels = bytearray(W * H * 4)
for y in range(H):
    left = b"".join(bytes((128, y * 255 // H, x * 255 // W, 0)) for x in range(W // 2))
    colour = b"\x20\x30\x40\x00" if y // 8 % 2 else b"\xf0\xe0\xd0\x00"
    pixels[y * W * 4:(y + 1) * W * 4] = left + colour * (W - W // 2)

# Rows of smooth colour with fine detail over it, twice the width of the screen.
detail = [b"".join(bytes((x * 3 + k * 5 & 255 if x // 9 % 5 else 230, 90 + (x // 4 + k * 3) % 120, (x + k * 9) // 2 & 255, 0))
                   for x in range(W * 2)) for k in range(32)]

# A page of 2000 rows: lines of 16, each with its own row of made-up letters.
state = 1
page = []
for line in range(125):
    cells = []
    for _ in range(W // 8):
        state = (state * 1103515245 + 12345) & 0x7fffffff
        cells.append(state >> 8)
    for k in range(16):
        page.append(b"".join((b"\x20\x20\x20\0" if 3 <= k < 13 and c >> (k * 5 + i) % 19 & 1 and i < 7 and c % 5 else b"\xf8\xf8\xf8\0")
                             for c in cells for i in range(8)))

path = sys.argv[1]
listener = socket.socket(socket.AF_UNIX)
listener.bind(path)
listener.listen()


def say(*words):
    print(*words, flush=True)


# What the clipboard holds: its types and bytes, or the client's source.
clipboard = None
KEYMAP = b"xkb_keymap { the seat's own }\0"


def read_all(fd, then):
    def run():
        with open(fd, "rb") as f:
            then(f.read())
    threading.Thread(target=run, daemon=True).start()


def write_all(fd, data):
    def run():
        with open(fd, "wb") as f:
            f.write(data)
    threading.Thread(target=run, daemon=True).start()


def file_of(data):
    fd = os.memfd_create("fake")
    os.write(fd, data)
    return fd


class Client:
    def __init__(self, sock):
        self.sock, self.buf, self.fds = sock, b"", []
        self.kinds, self.pools, self.buffers = {1: "display"}, {}, {}
        self.waiting, self.damage = None, None
        self.device, self.offers, self.types = 0, 0xff000000, {}
        self.keys, self.text = {}, ""

    def offer(self):
        """Tell the client what the clipboard holds now."""
        if not self.device or not clipboard:
            return
        self.offers += 1
        self.kinds[self.offers] = "offer"
        self.send(self.device, 0, "u", self.offers)
        for t in clipboard[0]:
            self.send(self.offers, 0, "s", t)
        self.send(self.device, 1, "u", self.offers)

    def ask(self, source, mime, fd):
        self.send(source, 0, "s", mime, fd=fd)
        os.close(fd)

    def send(self, obj, op, fmt="", *args, fd=None):
        body = b""
        for f, a in zip(fmt, args):
            if f == "s":
                a = a.encode() + b"\0"
                body += struct.pack("I", len(a)) + a + b"\0" * (-len(a) % 4)
            else:
                body += struct.pack("i" if f == "i" else "I", a)
        message = struct.pack("II", obj, (8 + len(body)) << 16 | op) + body
        if fd is None:
            self.sock.sendall(message)
        else:
            socket.send_fds(self.sock, [message], [fd])

    def forget(self, obj):
        self.kinds.pop(obj, None)
        self.send(1, 1, "u", obj)

    def copy(self, frame, buffer, damage):
        pool, stride = self.buffers[buffer]
        pool[:] = pixels
        self.send(frame, 1, "u", 0)
        if damage:
            self.send(frame, 4, "uuuu", *damage)
        self.send(frame, 2, "uuu", 0, 0, 0)

    def changed(self, rect):
        if self.damage:
            (a, b, c, d), (x, y, w, h) = self.damage, rect
            l, t = min(a, x), min(b, y)
            rect = (l, t, max(a + c, x + w) - l, max(b + d, y + h) - t)
        self.damage = rect
        self.answer()

    def answer(self):
        if self.waiting and self.damage:
            self.copy(*self.waiting, self.damage)
            self.waiting = self.damage = None

    def read(self):
        data, fds, _, _ = socket.recv_fds(self.sock, 65536, 8)
        if not data:
            return False
        self.buf += data
        self.fds += fds
        while len(self.buf) >= 8:
            obj, head = struct.unpack_from("II", self.buf)
            size = head >> 16
            if len(self.buf) < size:
                break
            body, self.buf = self.buf[8:size], self.buf[size:]
            self.request(obj, head & 0xffff, body)
        return True

    def seat(self, kind, obj, op, n, body):
        """The seat, its keyboards and the clipboard. False if it is none of these."""
        global clipboard
        if kind == "wl_seat" and op == 1:
            self.kinds[n[0]] = "keyboard"
            fd = file_of(KEYMAP)
            self.send(n[0], 0, "uu", 1, len(KEYMAP), fd=fd)
            os.close(fd)
        elif kind == "zwp_virtual_keyboard_manager_v1":
            assert self.kinds[n[0]] == "wl_seat"
            self.kinds[n[1]] = "typist"
        elif kind == "typist" and op == 0:
            fd = self.fds.pop(0)
            keymap = os.pread(fd, n[1], 0)
            os.close(fd)
            assert keymap[-1] == 0 and len(keymap) == n[1]
            if keymap == KEYMAP:
                say("typed", json.dumps(self.text))
                self.text = ""
            else:
                text = keymap.decode()
                codes = {k: int(v) - 8 for k, v in re.findall(r"<(K\d+)> = (\d+);", text)}
                names = dict(re.findall(r"key <(K\d+)> \{ \[ (\w+) \] \};", text))
                assert codes.keys() == names.keys() and max(codes.values()) < 248
                sym = lambda s: {"Return": "\n", "Tab": "\t"}.get(s) or chr(int(s[1:], 16))
                self.keys = {codes[k]: sym(names[k]) for k in codes}
        elif kind == "typist" and op == 1:
            if n[2]:
                self.text += self.keys[n[1]]
        elif kind == "typist" and op == 2:
            say("modifiers", *n)
        elif kind == "zwlr_data_control_manager_v1" and op == 0:
            self.kinds[n[0]] = "source"
            self.types[n[0]] = []
        elif kind == "zwlr_data_control_manager_v1" and op == 1:
            self.kinds[n[0]] = "device"
            self.device = n[0]
            self.offer()
        elif kind == "source" and op == 0:
            self.types[obj].append(body[4:4 + n[0] - 1].decode())
        elif kind == "source" and op == 1:
            self.forget(obj)
        elif kind == "device" and op == 0:
            if clipboard and isinstance(clipboard[1], int):
                self.send(clipboard[1], 1)
            clipboard = (self.types[n[0]], n[0])
            r, w = os.pipe()
            mime = clipboard[0][0]
            read_all(r, lambda data: say("set", mime, len(data), hashlib.sha256(data).hexdigest()[:16]))
            self.ask(n[0], mime, w)
            self.offer()
        elif kind == "offer" and op == 0:
            fd = self.fds.pop(0)
            mime = body[4:4 + n[0] - 1].decode()
            assert mime in clipboard[0], (mime, clipboard[0])
            say("read", mime)
            if isinstance(clipboard[1], int):
                self.ask(clipboard[1], mime, fd)
            else:
                write_all(fd, clipboard[1])
        elif kind == "offer" and op == 1:
            self.forget(obj)
        else:
            return False
        return True

    def request(self, obj, op, body):
        n = [struct.unpack_from("I", body, i)[0] for i in range(0, len(body), 4)]
        kind = self.kinds[obj]
        if kind == "display" and op == 0:
            self.send(n[0], 0, "u", 0)
            self.send(1, 1, "u", n[0])
        elif kind == "display":
            self.kinds[n[0]] = "registry"
            for i, (name, v) in enumerate(GLOBALS):
                self.send(n[0], 0, "usu", i + 1, name, v)
        elif kind == "registry":
            name = GLOBALS[n[0] - 1][0]
            self.kinds[n[-1]] = name
            if name == "wl_seat":
                self.send(n[-1], 0, "u", 3)
            if name == "wl_output":
                self.send(n[-1], 0, "iiiiissi", 0, 0, 300, 200, 0, "fake", "fake", 0)
                self.send(n[-1], 1, "uiii", 1, W, H, 60000)
                self.send(n[-1], 4, "s", "FAKE-1")
                self.send(n[-1], 2)
        elif kind == "wl_shm":
            self.kinds[n[0]] = "pool"
            fd = self.fds.pop(0)
            self.pools[n[0]] = mmap.mmap(fd, n[1])
            os.close(fd)
        elif kind == "pool" and op == 0:
            self.kinds[n[0]] = "buffer"
            assert n[1:] == [0, W, H, W * 4, 1], n
            self.buffers[n[0]] = (self.pools[obj], n[4])
        elif kind == "zwlr_screencopy_manager_v1" and op == 0:
            self.kinds[n[0]] = "frame"
            self.send(n[0], 0, "uuuu", 1, W, H, W * 4)
            self.send(n[0], 6)
        elif kind == "zwlr_screencopy_manager_v1":
            say("release")
            self.forget(obj)
        elif kind == "frame" and op == 0:
            self.damage = None
            self.copy(obj, n[0], None)
        elif kind == "frame" and op == 2:
            self.waiting = (obj, n[0])
            self.answer()
        elif kind == "zwlr_virtual_pointer_manager_v1":
            self.kinds[n[2]] = "pointer"
        elif kind == "pointer":
            args = struct.unpack(f"{len(n)}i", body)
            if op == 1:
                say("move", *args[1:3])
            elif op == 2:
                say("button", hex(args[1]), args[2])
            elif op == 3:
                say("axis", args[1], args[2])
            elif op == 7:
                say("notch", args[1], args[3])
        elif self.seat(kind, obj, op, n, body):
            pass
        elif op == 1 and kind in ("frame", "pool") or op == 0 and kind == "buffer":
            if self.waiting and self.waiting[0] == obj:
                self.waiting = None
            self.forget(obj)
        else:
            raise SystemExit(f"unexpected request {op} on {kind}")


GLOBALS = [("wl_shm", 1), ("wl_output", 4), ("zwlr_screencopy_manager_v1", 3), ("zwlr_virtual_pointer_manager_v1", 2),
           ("wl_seat", 9), ("zwp_virtual_keyboard_manager_v1", 1), ("zwlr_data_control_manager_v1", 2)]
sel = selectors.DefaultSelector()
sel.register(listener, selectors.EVENT_READ)
sel.register(sys.stdin, selectors.EVENT_READ)
clients = {}
typed = b""
say("ready")
while True:
    for key, _ in sel.select():
        if key.fileobj is listener:
            sock, _ = listener.accept()
            clients[sock] = Client(sock)
            sel.register(sock, selectors.EVENT_READ)
        elif key.fileobj is sys.stdin:
            got = os.read(0, 65536)
            if not got:
                raise SystemExit
            typed += got
            *lines, typed = typed.split(b"\n")
            for command in lines:
                command = command.decode()
                if command.startswith("copy"):
                    what, data = command.split(" ", 1)
                    if clipboard and isinstance(clipboard[1], int):
                        for c in clients.values():
                            if clipboard[1] in c.types:
                                c.send(clipboard[1], 1)
                    clipboard = (["TEXT", "text/plain;charset=utf-8", "image/png"], json.loads(data).encode()) if what == "copy" else (["image/png"], base64.b64decode(data))
                    for c in clients.values():
                        c.offer()
                    continue
                if command.startswith("drag "):
                    _, sx, sy, dx, dy, w, h, bg = command.split()
                    sx, sy, dx, dy, w, h = map(int, (sx, sy, dx, dy, w, h))
                    r, g, b = bytes.fromhex(bg)
                    fill = bytes((b, g, r, 0)) * w
                    saved = [bytes(pixels[((sy + row) * W + sx) * 4:((sy + row) * W + sx + w) * 4]) for row in range(h)]
                    for row in range(h):
                        pixels[((sy + row) * W + sx) * 4:((sy + row) * W + sx + w) * 4] = fill
                    for row in range(h):
                        pixels[((dy + row) * W + dx) * 4:((dy + row) * W + dx + w) * 4] = saved[row]
                    x0, y0 = min(sx, dx), min(sy, dy)
                    x1, y1 = max(sx + w, dx + w), max(sy + h, dy + h)
                    for c in clients.values():
                        c.changed((x0, y0, x1 - x0, y1 - y0))
                    continue
                kind, *nums, last = command.split()
                x, y, w, h = map(int, nums)
                if kind == "anim":
                    n = int(last)
                    # Fast (<1ms) genuine animated video scene: C-speed LUT brightness/colour
                    # modulation + smooth horizontal pan + moving coloured box (not a rigid copy).
                    lut = bytes(min(255, max(0, (i * 250 // 256) + ((n * 3) & 31) - 15)) for i in range(256))
                    cx = (n * 23) % max(w - 120, 1)
                    cy = (n * 13) % max(h - 120, 1)
                    box_line = bytes(((40 + n * 7) & 255, (140 + n * 5) & 255, (220 - n * 3) & 255, 0)) * 120
                    off = ((n * 3) % 400) * 4
                    rows_mod = [detail[r][off:off + w * 4].translate(lut) for r in range(32)]
                    for row in range(y, y + h):
                        ry = row - y
                        dst_off = (row * W + x) * 4
                        pixels[dst_off:dst_off + w * 4] = rows_mod[ry & 31]
                        if cy <= ry < cy + 120:
                            pixels[dst_off + cx * 4:dst_off + (cx + 120) * 4] = box_line
                    for c in clients.values():
                        c.changed((x, y, w, h))
                    continue
                for row in range(y, y + h):
                    if kind == "scroll":
                        line = page[(row - y + int(last)) % 2000][:w * 4]
                    elif kind == "slide":
                        line = detail[row % 32][int(last) * 4:(int(last) + w) * 4]
                    else:
                        r, g, b = bytes.fromhex(last)
                        line = bytes((b, g, r, 0)) * w
                    pixels[(row * W + x) * 4:(row * W + x + w) * 4] = line
                for c in clients.values():
                    c.changed((x, y, w, h))
        elif not clients[key.fileobj].read():
            sel.unregister(key.fileobj)
            del clients[key.fileobj]
