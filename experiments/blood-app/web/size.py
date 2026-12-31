#!/usr/bin/env python3
"""Attribute linked wasm function bodies, after inlining. Build with --symbols."""
import collections
import io
import re
import sys
from pathlib import Path

def uint(f):
    value = shift = 0
    while True:
        b = f.read(1)[0]
        value |= (b & 127) << shift
        if b < 128: return value
        shift += 7

def chunk(f):
    return f.read(uint(f))

def module(path):
    f = io.BytesIO(Path(path).read_bytes())
    assert f.read(8) == b'\0asm\x01\0\0\0'
    imports = 0
    names = {}
    while tag := f.read(1):
        section = io.BytesIO(chunk(f))
        if tag == b'\x02':
            for _ in range(uint(section)):
                chunk(section)
                chunk(section)
                assert uint(section) == 0, 'expected function imports'
                uint(section)
                imports += 1
        if tag == b'\x0a':
            sizes = [len(chunk(section)) for _ in range(uint(section))]
        if tag == b'\x00' and chunk(section) == b'name':
            while kind := section.read(1):
                part = io.BytesIO(chunk(section))
                if kind == b'\x01':
                    for _ in range(uint(part)):
                        key = uint(part)
                        names[key] = chunk(part).decode()
    return sizes,imports,names

def functions(path, stripped=None):
    sizes,imports,names = module(path)
    if not names: sys.exit('rebuild with --symbols')
    if stripped:
        actual,offset,_ = module(stripped)
        assert offset == imports and len(actual) == len(sizes)
        # lld keeps relocation padding with --symbols. Use the actual
        # compressed-relocation width at the same linked function index.
        assert all(a<=b for a,b in zip(actual,sizes))
        sizes = actual
    for i,n in enumerate(sizes,imports):
        name = re.sub(r'[$_][a-f0-9]{32,}.*','',names.get(i,'?').removeprefix('blood$'))
        yield n,name

def group(name):
    if name.startswith(('__blood_drop','__blood_retain','__blood_rehome','__blood_clone')): return 'ownership'
    if name.startswith('peek_core_'): return 'core'
    if name.startswith('peek_web_'): return 'Kit and adapters'
    if name.startswith('peek_stream_'): return 'stream'
    if name.startswith('qfnthunk'): return 'closure thunks'
    if name.startswith('web_'): return 'blood-web'
    if name.startswith(('std.url','std.whatwg','std.punycode','std.idna','std.ip_')): return 'URL and IDNA'
    if name.startswith(('std.json','std.read_list_into','std.read_elem','std.skip_value','std.finish_object','std.get_str_from')): return 'JSON'
    if re.search(r'fmt|format|print|decimal|dtoa|itoa|push_[uif][0-9]',name): return 'formatting'
    if name.startswith('std.'): return 'other std'
    return 'runtime and other'

if __name__ == '__main__':
    sizes = collections.Counter()
    counts = collections.Counter()
    args = [arg for arg in sys.argv[1:] if arg != '--all']
    rows = sorted(functions(*args), reverse=True)
    for n,name in rows:
        counts[name] += 1
        sizes[group(name)] += n
    for key,n in sizes.most_common(): print(f'{n:8}  {key}')
    print(f'{sum(sizes.values()):8}  total function bodies')
    print(f'{sum(n for n,name in rows if counts[name]>1 and not name.startswith(("qfn","__"))):8}  in repeated names (overlaps)')
    if '--all' in sys.argv:
        for n,name in rows: print(f'{n:8}  {name}')
