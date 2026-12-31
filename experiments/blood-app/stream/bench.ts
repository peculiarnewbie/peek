// Temporary harnesses keep clocks, exports and fixtures out of the library.
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { frameHeader, rectangle } from '../../../client/boot-script';
import { parseCacheDelta, unpackPaletteTile } from '../../../client/src/codecs';
import { inflateRawSync } from 'node:zlib';
import { brotliCompressSync } from 'node:zlib';
process.chdir(import.meta.dir);
const read = (name: string) => new Uint8Array(readFileSync('fixtures/' + name + '.bin'));
const first = read('first'), scroll = read('scroll'), tile = read('tile');
const prefix = first.slice(0, parseCacheDelta(new DataView(first.buffer), 17).nextOff);
prefix[9] = prefix[10] = 0;
const palette = new Uint8Array(7 + 6 + 512);
palette.set([0,0,0,0,64,64,2,1,2,3,4,5,6]);
for (let i = 13; i < palette.length; i++) palette[i] = i;
const cases = [
  { name: 'parser', bytes: prefix, n: 10000 },
  { name: 'palette', bytes: palette, n: 5000 },
  { name: 'scroll', bytes: scroll, n: 80 },
  { name: 'first', bytes: first, n: 20 },
  { name: 'tile', bytes: tile, n: 1000 },
];
const pixels = new Uint32Array(4096), colors = new Uint32Array(128);
function reference(b: Uint8Array, raw: boolean, verify = false) {
  let sum = 0, ops = 0, count = 0, hash = 0;
  const batch = (bytes: Uint8Array) => {
    for (let p = 0; p < bytes.length;) {
      const x = bytes[p] + bytes[p+1]*256, y = bytes[p+2] + bytes[p+3]*256;
      const w = bytes[p+4], h = bytes[p+5], n = bytes[p+6];
      p += 7; ops++;
      if (verify) sum += x + 3*y + 5*w + 7*h;
      if (n === 1) {
        if (verify) sum += 0xff000000 + bytes[p+2]*65536 + bytes[p+1]*256 + bytes[p];
        p += 3;
      } else {
        p = unpackPaletteTile(bytes, p, w, h, n, pixels, colors);
        count += w*h;
        if (verify) for (let i=0;i<h;i++) for (let j=0;j<w;j++) hash = (Math.imul(hash, 31) + pixels[64*i+j]) >>> 0;
      }
    }
  };
  if (raw) batch(b);
  else {
    const d = new DataView(b.buffer, b.byteOffset, b.length);
    const { seq, W, H, n, hostUs, jpegQ, flags } = frameHeader(d);
    let p = 17;
    sum += seq + W + H + n + hostUs + jpegQ + flags;
    if (flags & 16) {
      const copies = d.getUint16(p,true); p+=2;
      for (let i=0;i<copies;i++,p+=12) {
        ops++;
        for(let k=0;k<6;k++) sum += d.getUint16(p+2*k,true);
      }
    }
    if (flags & 32) {
      const {delta, nextOff} = parseCacheDelta(d,p);
      p = nextOff;
      ops += +delta.reset + delta.hits.length + delta.puts.length;
      for (const part of [delta.hits,delta.puts]) for (const t of part) sum += t.tile + t.slot;
    }
    for (let i=0;i<n;i++) {
      const r = rectangle(d,p,flags); p = r.data+r.len;
      if (r.format === 3) batch(inflateRawSync(b.subarray(r.data,p)));
      else { ops++; sum += r.data + r.len + r.x + r.y + r.w + r.h; }
    }
    if (p !== b.length) throw Error('trailing');
  }
  return sum + ops + count + hash;
}

const work = mkdtempSync(tmpdir() + '/peek-stream-');
function build(args: string[]) {
  const result = Bun.spawnSync(['nice','blood','build',...args],{ cwd: work, stderr:'inherit', env:{...process.env,BLOOD_JOBS:'1'} });
  if (!result.success) throw Error('blood build');
}
const median = (a:number[]) => a.sort((x,y)=>x-y)[Math.floor(a.length/2)];
let sink = 0;
try {
  for (const path of readdirSync('.').filter(f=>f.endsWith('.blood') && f!=='package.blood')) copyFileSync(path, work+'/'+path);
  const write = (file:string, s:string) => writeFileSync(work+'/'+file,s);
  write('package.blood','Package { name: "peek_stream", src: ".", toolchain: "0.0.28", deps: [] }');
  const runner = `namespace peek_stream
fn fixture(i: u32) -> Vec<u8> {
    let s = match i {
        ${cases.map(({bytes},i)=>i+' => "'+Buffer.from(bytes).toString('hex')+'",').join('\n')}
        _ => "",
    }
    std.enc.hex_decode_vec(s) ?? []
}
fn run(b: [u8], raw: bool, n: u32) -> u64 {
    let d = Decoder {}
    let f = Frame {}
    let sum: u64 = 0
    for _ in 0..n.to_u64() {
        if raw {
            f.head = Header { width: 64, height: 64 }
            f.used = 0
            f.ops.clear()
            let a: u64 = 0
            palette(b, false, mut f, mut a) ?? return 0
        } else { decode(mut d, b, mut f) ?? return 0 }
        sum += f.ops.len() + f.used
    }
    if n != 1 { return sum }
    let h = f.head
    if !raw { sum += h.seq.to_u64() + h.width + h.height + h.count + h.host_us.to_u64() + h.quality.to_u64() + h.flags.to_u64() }
    let hash: u64 = 0
    for i in 0..f.used { hash = (hash * 31 + f.pixels[i].to_u64()) & 0xffffffff }
    sum += hash
    for op in f.ops {
        match op {
            .Copy { dst, sx, sy } => { sum += dst.x + dst.y + dst.w + dst.h + sx + sy },
            .Get(t) => { sum += t.slot + t.dst.y / 64 * ((h.width + 63) / 64) + t.dst.x / 64 },
            .Put(t) => { sum += t.slot + t.dst.y / 64 * ((h.width + 63) / 64) + t.dst.x / 64 },
            .Draw { dst, image } => { sum += dst.x + dst.y + dst.w + dst.h + f.images[image].start + f.images[image].len },
            .Fill { dst, color } => { sum += dst.x + 3 * dst.y + 5 * dst.w + 7 * dst.h + color.to_u64() },
            .Pixels { dst, .. } => { sum += dst.x + 3 * dst.y + 5 * dst.w + 7 * dst.h },
            .Reset => {},
        }
    }
    sum
}
`;
  write('runner.blood', runner + `
pub fn main() fails { std.sys.IoError } {
    provide { std.sys.Host } {
        let ns = [${cases.map(t=>t.n+'u32')}]
        for i in 0..ns.len() {
            let b = fixture(i.to_u32())
            let check = run(b, i == 1, 1)
            std.sys.Stdio.write_out("$i 0 $check\\n")?
            for _ in 0..7u64 {
                let start = std.sys.Clock.now()
                let answer = run(b, i == 1, ns[i])
                let took = std.sys.Clock.now() - start
                std.sys.Stdio.write_out("$i $took $answer\\n")?
            }
        }
    }
}`);
  build(['peek_stream.main','--release','-o','run']);
  const result = Bun.spawnSync(['nice',work+'/run'],{stderr:'inherit'});
  if(!result.success) throw Error('native');
  const times = result.stdout.toString().trim().split('\n').map(s=>s.split(' ').map(Number));
  write('runner.blood', runner + `
@export("bench")
pub fn bench(i: u32, n: u32) -> u64 { run(fixture(i), i == 1, n) }
`);
  write("package.blood",'Package { name: "peek_stream", src: ".", toolchain: "0.0.28", deps: [], ffi: Ffi { symbols: ["bench","parse"] } }');
  const wasm = ['peek_stream','--target','wasm32-unknown-unknown','--emit','cdylib','--release','-o','bench.wasm'];
  build(wasm);
  const mod = new WebAssembly.Module(readFileSync(work+'/bench.wasm'));
  const instance = new WebAssembly.Instance(mod,{});
  const bench = instance.exports.bench as (i:number,n:number)=>bigint;
  for(const [i,{name,bytes,n}] of cases.entries()) {
    const check = reference(bytes,i===1,true), actual = Number(bench(i,1));
    const nativeCheck = times.find(t=>t[0]===i && t[1]===0)?.[2];
    if (check !== actual || check !== nativeCheck) throw Error(name+' mismatch '+check+' vs '+actual+' vs '+nativeCheck);
    const js:number[]=[], wa:number[]=[];
    for (let k=0;k<8;k++) {
      let start = performance.now();
      for(let j=0;j<n;j++) sink += reference(bytes,i===1);
      js.push((performance.now()-start)*1000/n);
      start = performance.now(); sink += Number(bench(i,n));
      wa.push((performance.now()-start)*1000/n);
    }
    const native = times.filter(t=>t[0]===i && t[1]>0).map(t=>t[1]/n/1000);
    console.log(name,'us native, wasm, TS',...[median(native),median(wa.slice(1)),median(js.slice(1))].map(x=>x.toFixed(2)));
  }
  if(!sink) throw Error('no data');
  const probes = {
    empty: 'b.len()',
    decoder: `let f = Frame {}
    let d = Decoder {}
    decode(mut d, b, mut f) ?? return 0
    f.ops.len() + f.used`,
    stream: `let t = local("https://host.test", "sample", "") ?? return 0
    let s = stream(move t, Config {}, Features {})
    let opened = update(mut s, Msg { id: 0, now: 0, event: .Start })
    let ready = update(mut s, Msg { id: 1, now: 1, event: .Opened })
    let data = std.bytes.to_str(b) ?? ""
    let messages = update(mut s, Msg { id: 1, now: 2, event: .Text(data.clone()) })
    let d = Decoder {}
    let f = Frame {}
    let frame = receive(mut s, 1, 3, mut d, b, mut f)
    let k = Keyboard {}
    let keys = key(mut k, Key { code: data.clone(), down: true }, 4)
    let p = Pointer {}
    let ev = PointerEvent.Down { id: 0, at: Point { x: b.len().to_f64() } }
    let a = pointer(mut p, mut s.view, mut k, ev, 5)
    let index = restore(b, b.len()) ?? Index {}
    let info = inventory(index)
    let name = key_label(data, .Other)
    opened.len() + ready.len() + messages.len() + frame.len() + keys.messages.len() + a.messages.len() + info.len() + name.len()`,
  };
  for(const [name,body] of Object.entries(probes)) {
    write('runner.blood',`namespace peek_stream
@export("parse")
pub fn parse(b: [u8]) -> u64 {
    ${body}
}`);
    build([...wasm,'--opt','z','--lto','full']);
    const bytes = readFileSync(work+'/bench.wasm');
    console.log(name, bytes.length, brotliCompressSync(bytes).length);
  }
} finally { rmSync(work,{recursive:true,force:true}); }
