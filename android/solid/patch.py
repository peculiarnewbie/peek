#!/usr/bin/env python3
"""Make the small download that turns one Peek APK into the next: patch.py OLD.apk NEW.apk OUT.patch

Header: "PEEKAP01", then the old and new sizes (u64, big endian). Then, gzipped, a list of steps:
1 = copy (u64 offset in the old APK, u64 length), 2 = add (u64 length, then the bytes), 0 = end.
android/Delta.java applies it.

An APK is a ZIP, and most of ours is Bun's runtime and One's engine, whose compressed bytes stay the
same from one release to the next (build.py sees to that). So files are compared by name first, and only
a changed file is searched for pieces of its old self.
"""
import gzip
import hashlib
from pathlib import Path
import struct
import sys
from zipfile import ZipFile

MAGIC = b"PEEKAP01"
WINDOW, STRIDE = 64, 64 * 1024


def same(a, i, b, j, limit):
    """How many of `limit` bytes are equal from a[i] and b[j] on."""
    done = 0
    while done < limit:
        step = min(1 << 20, limit - done)
        if a[i + done:i + done + step] != b[j + done:j + done + step]:
            while step > 1:
                half = step // 2
                if a[i + done:i + done + half] == b[j + done:j + done + half]:
                    done += half
                    step -= half
                else:
                    step = half
            return done + (a[i + done:i + done + 1] == b[j + done:j + done + 1])
        done += step
    return done


def entries(path, data):
    """name -> (offset, length) of the compressed bytes."""
    found = {}
    with ZipFile(path) as z:
        for info in z.infolist():
            name, extra = struct.unpack_from("<HH", data, info.header_offset + 26)
            found[info.filename] = (info.header_offset + 30 + name + extra, info.compress_size)
    return found


def matches(old, new, a, b):
    """Pieces of the old file `a` that are still in the new file `b`, as (old, new, length)."""
    (i, n), (j, m) = a, b
    if n == m and old[i:i + n] == new[j:j + m]:
        return [(i, j, n)] if n else []
    found, at, end, pos = [], j, j + m, i
    while pos + WINDOW <= i + n and at < end:
        hit = new.find(old[pos:pos + WINDOW], at, end)
        if hit < 0:
            pos += STRIDE
            continue
        back = 0
        while pos - back > i and hit - back > at and old[pos - back - 1] == new[hit - back - 1]:
            back += 1
        length = back + same(old, pos, new, hit, min(i + n - pos, end - hit))
        found.append((pos - back, hit - back, length))
        at = hit - back + length
        pos = max(pos - back + length, pos + WINDOW)
    return found


def create(old_path, new_path):
    old, new = Path(old_path).read_bytes(), Path(new_path).read_bytes()
    before, after = entries(old_path, old), entries(new_path, new)
    copies = []
    for name, place in sorted(after.items(), key=lambda item: item[1]):
        if name in before:
            copies += matches(old, new, before[name], place)
    ops, at = [], 0
    for source, target, length in copies:
        if target > at:
            ops += [struct.pack(">BQ", 2, target - at), new[at:target]]
        ops.append(struct.pack(">BQQ", 1, source, length))
        at = target + length
    if at < len(new):
        ops += [struct.pack(">BQ", 2, len(new) - at), new[at:]]
    ops.append(b"\0")
    patch = MAGIC + struct.pack(">QQ", len(old), len(new)) + gzip.compress(b"".join(ops), 9, mtime=0)
    if apply(old, patch) != new:
        raise RuntimeError("The patch does not make the new APK")
    return patch


def apply(old, patch):
    if patch[:8] != MAGIC or struct.unpack_from(">Q", patch, 8)[0] != len(old):
        raise ValueError("Not a patch for this APK")
    ops, at, out = gzip.decompress(patch[24:]), 0, []
    while ops[at]:
        if ops[at] == 1:
            offset, length = struct.unpack_from(">QQ", ops, at + 1)
            out.append(old[offset:offset + length])
            at += 17
        else:
            length, = struct.unpack_from(">Q", ops, at + 1)
            out.append(ops[at + 9:at + 9 + length])
            at += 9 + length
    return b"".join(out)


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    made = create(sys.argv[1], sys.argv[2])
    Path(sys.argv[3]).write_bytes(made)
    print(f"{len(made):,} bytes, SHA-256 {hashlib.sha256(made).hexdigest()}")
