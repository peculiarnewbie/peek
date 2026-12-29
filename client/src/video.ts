// WebCodecs VideoDecoder for hybrid hot-region VP8 / H.264 streams (FMT_VIDEO = 4).
// Used only when the browser runs in a secure context with VideoDecoder and
// the host sends FMT_VIDEO rectangles for sustained moving regions.

const VIDEO_HDR_LEN = 11;
const CODEC_VP8 = 0;
const CODEC_H264 = 1;

let h264Probe: Promise<boolean> | null = null;

/** Probes once whether WebCodecs VideoDecoder supports H.264 Constrained Baseline. */
export function probeH264(): Promise<boolean> {
  if (h264Probe) return h264Probe;
  if (typeof VideoDecoder !== 'function' || typeof VideoDecoder.isConfigSupported !== 'function') {
    return (h264Probe = Promise.resolve(false));
  }
  h264Probe = VideoDecoder.isConfigSupported({
    codec: 'avc1.42E01F',
    codedWidth: 320,
    codedHeight: 240,
    optimizeForLatency: true,
  }).then(r => !!r.supported, () => false);
  return h264Probe;
}

interface PendingFrame {
  resolve: (bm: ImageBitmap) => void;
  reject: (err: unknown) => void;
}

export class HotVideoDecoder {
  private dec: VideoDecoder | null = null;
  private codec = -1;
  private streamId = -1;
  private codedW = 0;
  private codedH = 0;
  private needKey = true;
  private queue: PendingFrame[] = [];

  private failAll(err: unknown) {
    const items = this.queue.splice(0);
    for (const item of items) item.reject(err);
  }

  private resetDecoder(codec: number, streamId: number, codedW: number, codedH: number) {
    this.dispose();
    this.codec = codec;
    this.streamId = streamId;
    this.codedW = codedW;
    this.codedH = codedH;
    this.needKey = true;
    this.dec = new VideoDecoder({
      output: (vf: VideoFrame) => {
        const waiter = this.queue.shift();
        if (!waiter) {
          vf.close();
          return;
        }
        createImageBitmap(vf)
          .then(bm => waiter.resolve(bm), err => waiter.reject(err))
          .finally(() => vf.close());
      },
      error: (err: DOMException) => {
        this.failAll(err);
        this.dispose();
      },
    });
    this.dec.configure({
      codec: codec === CODEC_H264 ? 'avc1.42E01F' : 'vp8',
      codedWidth: codedW,
      codedHeight: codedH,
      optimizeForLatency: true,
    });
  }

  decode(payload: Uint8Array): Promise<ImageBitmap> {
    if (payload.byteLength <= VIDEO_HDR_LEN) {
      return Promise.reject(new Error('truncated video rectangle'));
    }
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const vflags = dv.getUint8(0);
    const isKey = (vflags & 1) !== 0;
    const codec = (vflags >> 1) & 7;
    if (codec !== CODEC_VP8 && codec !== CODEC_H264) {
      return Promise.reject(new Error(`unsupported video codec ${codec}`));
    }
    const streamId = dv.getUint16(1, true);
    const codedW = dv.getUint16(3, true);
    const codedH = dv.getUint16(5, true);
    const tsUs = dv.getUint32(7, true);
    const data = payload.subarray(VIDEO_HDR_LEN);

    if (!this.dec || this.dec.state === 'closed' || codec !== this.codec || streamId !== this.streamId || codedW !== this.codedW || codedH !== this.codedH) {
      this.resetDecoder(codec, streamId, codedW, codedH);
    }
    if (this.needKey) {
      if (!isKey) {
        return Promise.reject(new Error('video delta before keyframe'));
      }
      this.needKey = false;
    }

    return new Promise<ImageBitmap>((resolve, reject) => {
      this.queue.push({ resolve, reject });
      try {
        this.dec!.decode(new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: tsUs,
          data,
        }));
      } catch (err) {
        const idx = this.queue.findIndex(q => q.resolve === resolve);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(err);
      }
    });
  }

  dispose() {
    this.failAll(new Error('video decoder disposed'));
    if (this.dec) {
      try {
        if (this.dec.state !== 'closed') this.dec.close();
      } catch { /* already closed */ }
      this.dec = null;
    }
    this.codec = -1;
    this.streamId = -1;
    this.codedW = 0;
    this.codedH = 0;
    this.needKey = true;
  }
}
