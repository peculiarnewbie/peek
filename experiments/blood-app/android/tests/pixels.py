"""Run after record.ts. Only the test harness uses the JVM and exports an ABI."""
from ctypes import CDLL, c_bool, c_char_p, c_uint64
from pathlib import Path
import importlib.util
import os
import shutil
import struct
import subprocess
import sys
import tempfile

app = Path(__file__).resolve().parents[1]
solid = app.parents[2] / "android/solid"
sys.path.insert(0, str(solid))
spec = importlib.util.spec_from_file_location("peek_build", solid / "build.py")
peek = importlib.util.module_from_spec(spec)
spec.loader.exec_module(peek)


def run(*command, **kw):
    subprocess.run(["nice", *command], check=True, cwd=work, **kw)


def check(packets):
    paths = [work / f"{i}.bin" for i in range(len(packets))]
    for path, packet in zip(paths, packets):
        path.write_bytes(packet)
    with (work / "reference").open("wb") as out:
        run("java", "-Xmx384m", "-Djava.awt.headless=true", "dev.peek.app.Reference", *paths, stdout=out)
    handle = lib.begin()
    with (work / "reference").open("rb") as ref:
        for i, b in enumerate(packets):
            size, = struct.unpack(">I", ref.read(4))
            block, digest = ref.read(size), ref.read(32)
            assert lib.compare(handle, b, len(b), block, size, digest, len(digest)), f"frame {i}"
        assert not ref.read()
    assert lib.finish(handle)
    print(f"{len(packets)} complete surfaces matched", flush=True)


with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    (work / "workspace.blood").write_text('Workspace { toolchain: "0.0.28", members: ["stream","android","oracle"] }')
    for pkg in ["stream", "android"]:
        dst = work / pkg
        dst.mkdir()
        for f in (app.parent / pkg).glob("*.blood"):
            shutil.copy2(f, dst)
    shutil.copytree(app / "src", work / "android/src")
    (work / "oracle").mkdir()
    shutil.copy2(app / "tests/oracle.blood", work / "oracle")
    (work / "oracle/package.blood").write_text('''Package { name: "oracle", src: ".",
        deps: [Dep { name: "peek_stream" }, Dep { name: "peek_android" }],
        ffi: Ffi { symbols: ["begin","finish","compare"] } }''')
    run(Path.home() / ".blood/bin/blood", "build", "oracle", "--emit", "cdylib", "-o", work / "lib.so",
        env={**os.environ, "BLOOD_JOBS":"1"})
    lib = CDLL(str(work / "lib.so"))
    lib.begin.restype = c_uint64
    lib.compare.argtypes = [c_uint64] + [c_char_p, c_uint64]*3
    lib.finish.argtypes = [c_uint64]
    lib.compare.restype = lib.finish.restype = c_bool
    run("javac", "-d", work, peek.generate_frame(work), peek.generate_wire(work),
        solid / "android/PaletteDecoder.java", solid / "android/JpegTemplates.java", app / "tests/Reference.java")
    check([(app.parent / "stream/fixtures" / (name+".bin")).read_bytes() for name in ["first","scroll","tile"]])
    for name in ["still", "scroll"]:
        packets = []
        with (app / f".out/frames/{name}.dat").open("rb") as f:
            while n := f.read(4):
                packets.append(f.read(struct.unpack("<I", n)[0]))
        check(packets)
