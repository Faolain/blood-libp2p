"""speed.py [OPTIONS]: speed over WebRTC Direct, with the harness of interop/bench and its options.

    python3 peers/speed.py --check                 tiny jobs, to prove the harness; the numbers mean nothing
    python3 peers/speed.py --impls go,rust,js,blood --name NAME

One stream up, one stream down, and new connections one after another. rust sometimes fails to connect as
a dialer: such a dial is counted as `failed` in the JSON and its time left out.
Results go to out/ beside this file. BLOOD_PEER names a `peerd` other than bin/relay."""
import importlib.machinery, importlib.util, os, pathlib, sys
H = pathlib.Path(__file__).resolve().parent; R = H.parent
path = str(R / 'bench')
loader = importlib.machinery.SourceFileLoader('bench', path)
bench = importlib.util.module_from_spec(importlib.util.spec_from_loader('bench', loader)); loader.exec_module(bench)
MiB = 1 << 20
PEERS = {
    'blood': [os.environ.get('BLOOD_PEER', str(R / 'bin/relay'))], 'go': [str(H / 'go/peer')],
    'rust': [str(H / 'rust/target/release/peer')], 'js': ['/opt/node/bin/node', str(H / 'js/peer.js')],
}
bench.command = PEERS.__getitem__
bench.OUT = H / 'out'
bench.BENCHES = {
    'upload-1': (dict(bench='upload', streams=1, bytes=64 * MiB), dict(bytes=4 * MiB)),
    'download-1': (dict(bench='download', streams=1, bytes=64 * MiB), dict(bytes=4 * MiB)),
    'connect': (dict(bench='connect', count=100), dict(count=10)),
}
# What can't work. TRY=1 tries all the same.
def known(dialer, listener, job):
    if (dialer, listener) == ('go', 'rust'): return "go can't dial rust"
    if listener == 'rust' and job == 'connect': return "rust answers one connection from a socket"
    if (dialer, listener) == ('rust', 'go') and job != 'connect': return "rust gives up a stream that go acknowledges"
measure = bench.measure
def measured(dialer, listener, stack, opts, *rest):
    why = None if os.environ.get('TRY') else known(dialer, listener, opts['bench'])
    return dict(error=why) if why else measure(dialer, listener, stack, opts, *rest)
bench.measure = measured
bench.NO_RAW = set(bench.BENCHES)
bench.ROOT = pathlib.Path(path).resolve().parent
given = [x.split('=')[0] for x in sys.argv]
if '--impls' not in given: sys.argv += ['--impls', 'go,rust,js,blood']
if '--stacks' not in given: sys.argv += ['--stacks', 'webrtc-direct/noise']
if '--timeout' not in given: sys.argv += ['--timeout', '180']
bench.main()
