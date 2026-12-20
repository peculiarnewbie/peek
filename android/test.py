#!/usr/bin/env python3
"""Check the host and browser contract and run the native parser suite on the JVM."""
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from build import APP, protocol, run


def check_host(wire):
    # Fail the check if an independent Rust change diverges from the client.
    src = APP.parent / 'src'
    rust = (src / 'server.rs').read_text() + (src / 'engine.rs').read_text()
    for name, value in re.findall(r'static final int (\w+) = (\d+);', wire.read_text()):
        found = re.search(rf'\bconst {name}: [^=]+?= "?(\d+)"?;', rust)
        if not found or found[1] != value:
            raise ValueError(f'Host and client constants disagree on {name}')


with TemporaryDirectory() as tmp:
    wire = protocol(Path(tmp))
    check_host(wire)
    run('javac', '--release', '17', '-d', tmp, wire, APP / 'src/Frame.java',
        APP / 'src/PairLink.java', APP / 'test/ProtocolTest.java')
    run('java', '-ea', '-cp', tmp, 'dev.peek.android.ProtocolTest')
