// Android NDK codecs. The caller owns both slices. No wire bytes are
// interpreted here. AMediaCodec renders to an ImageReader so vendors can
// return planar or interleaved chroma with their own row alignment.
#include <android/imagedecoder.h>
#include <media/NdkImageReader.h>
#include <media/NdkMediaCodec.h>
#include <stdint.h>
#include <stdbool.h>
#include <unistd.h>
#include <string.h>

// Blood targets API 28. Resolve API 30 symbols once on our API 33+ app.
#include <dlfcn.h>
#include <pthread.h>
static pthread_once_t loaded = PTHREAD_ONCE_INIT;
static int (*create)(const void *,size_t,AImageDecoder **);
static const AImageDecoderHeaderInfo *(*header)(const AImageDecoder *);
static int32_t (*get_width)(const AImageDecoderHeaderInfo *), (*get_height)(const AImageDecoderHeaderInfo *);
static int (*target)(AImageDecoder *, int32_t, int32_t);
static int (*decode)(AImageDecoder *,void *,size_t,size_t);
static void (*destroy)(AImageDecoder *);
static void load_image(void) {
    void *lib = dlopen("libjnigraphics.so", RTLD_NOW);
    if (!lib) return;
    create = dlsym(lib, "AImageDecoder_createFromBuffer");
    header = dlsym(lib, "AImageDecoder_getHeaderInfo");
    get_width = dlsym(lib, "AImageDecoderHeaderInfo_getWidth");
    get_height = dlsym(lib, "AImageDecoderHeaderInfo_getHeight");
    target = dlsym(lib, "AImageDecoder_setTargetSize");
    decode = dlsym(lib, "AImageDecoder_decodeImage");
    destroy = dlsym(lib, "AImageDecoder_delete");
}

bool peek_still(const uint8_t *src, size_t len, uint8_t *out, size_t cap, uint64_t w, uint64_t h) {
    pthread_once(&loaded, load_image);
    if (!create || !header || !get_width || !get_height || !target || !decode || !destroy) return false;
    AImageDecoder *d = NULL;
    if (cap != w*h*4 || create(src, len, &d) != 0) return false;
    const AImageDecoderHeaderInfo *info = header(d);
    int32_t width = get_width(info), height = get_height(info);
    bool ok = width > 0 && height > 0 && (int64_t)width * height <= 25000000 &&
        ((width == w && height == h) || target(d, w, h) == 0) &&
        decode(d, out, w * 4, cap) == 0;
    destroy(d);
    return ok;
}

static _Thread_local AMediaCodec *decoder;
static _Thread_local AImageReader *reader;

void peek_forget(void) {
    if (decoder) { AMediaCodec_stop(decoder); AMediaCodec_delete(decoder); decoder = NULL; }
    if (reader) { AImageReader_delete(reader); reader = NULL; }
}

static bool configure(bool avc, int w, int h) {
    peek_forget();
    const char *mime = avc ? "video/avc" : "video/x-vnd.on2.vp8";
    ANativeWindow *surface = NULL;
    decoder = AMediaCodec_createDecoderByType(mime);
    if (!decoder || AImageReader_new(w, h, AIMAGE_FORMAT_YUV_420_888, 3, &reader) ||
        AImageReader_getWindow(reader, &surface)) return false;
    AMediaFormat *fmt = AMediaFormat_new();
    if (!fmt) return false;
    AMediaFormat_setString(fmt, "mime", mime);
    AMediaFormat_setInt32(fmt, "width", w);
    AMediaFormat_setInt32(fmt, "height", h);
    AMediaFormat_setInt32(fmt, "low-latency", 1);
    AMediaFormat_setInt32(fmt, "max-input-size", w*h < 262144 ? 262144 : w*h);
    bool ok = AMediaCodec_configure(decoder, fmt, surface, NULL, 0) == AMEDIA_OK;
    AMediaFormat_delete(fmt);
    return ok && AMediaCodec_start(decoder) == AMEDIA_OK;
}

static inline uint8_t channel(int c) { return c < 0 ? 0 : c > 65535 ? 255 : c >> 8; }

static bool convert(AImage *img, uint8_t *out, int w, int h, int cw, int ch) {
    int row[3], step[3], n;
    uint8_t *plane[3];
    for (int i = 0; i < 3; ++i) {
        if (AImage_getPlaneRowStride(img,i,&row[i]) || AImage_getPlanePixelStride(img,i,&step[i]) ||
            AImage_getPlaneData(img,i,&plane[i],&n) || row[i] <= 0 || step[i] <= 0 ||
            (int64_t)((ch-1) >> (i != 0))*row[i] + (int64_t)((cw-1) >> (i != 0))*step[i] >= n) return false;
    }
    for (int y=0; y<h; ++y) {
        int sy = y * ch / h;
        const uint8_t *luma = plane[0] + sy*row[0];
        const uint8_t *u = plane[1] + (sy/2)*row[1], *v = plane[2] + (sy/2)*row[2];
        for (int x=0; x<w; ++x) {
            int sx = w == cw ? x : x * cw / w;
            int t = luma[sx*step[0]] - 16;
            int c = 298 * (t < 0 ? 0 : t) + 128;
            int a = u[(sx/2)*step[1]] - 128, b = v[(sx/2)*step[2]] - 128;
            *out++ = channel(c + 409*b);
            *out++ = channel(c - 100*a - 208*b);
            *out++ = channel(c + 516*a);
            *out++ = 255;
        }
    }
    return true;
}

bool peek_video(const uint8_t *src, size_t n, uint8_t *out, size_t cap, uint64_t w, uint64_t h,
                bool reset, bool avc, uint64_t cw, uint64_t ch, bool key, uint32_t micros) {
    if (cap != w*h*4 || (reset && !configure(avc, cw, ch)) || !decoder) return false;
    ssize_t in = AMediaCodec_dequeueInputBuffer(decoder, 50000);
    if (in < 0) return false;
    size_t room;
    uint8_t *buf = AMediaCodec_getInputBuffer(decoder, in, &room);
    if (!buf || room < n) return false;
    memcpy(buf, src, n);
    if (AMediaCodec_queueInputBuffer(decoder, in, 0, n, micros, key ? 1 : 0)) return false;
    AMediaCodecBufferInfo info;
    for (int i = 0; i < (key ? 12 : 6); i++) {
        ssize_t ix = AMediaCodec_dequeueOutputBuffer(decoder, &info, 25000);
        if (ix < 0) continue;
        if (AMediaCodec_releaseOutputBuffer(decoder, ix, true)) return false;
        for (int j = 0; j < 100; j++) {
            AImage *img = NULL;
            media_status_t rc = AImageReader_acquireNextImage(reader, &img);
            if (rc == AMEDIA_IMGREADER_NO_BUFFER_AVAILABLE) { usleep(250); continue; }
            if (rc != AMEDIA_OK || !img) return false;
            bool ok = convert(img, out, w, h, cw, ch);
            AImage_delete(img);
            return ok;
        }
        return false;
    }
    return false;
}

// Provider thumbnails have no destination rectangle. Only query the header.
// The bounded decode itself runs on the same kind of worker as stream images.
uint64_t peek_size(const uint8_t *src, size_t len) {
    pthread_once(&loaded, load_image);
    if (!create || !header || !get_width || !get_height || !destroy) return 0;
    AImageDecoder *d = NULL;
    if (create(src, len, &d) != 0) return 0;
    const AImageDecoderHeaderInfo *info = header(d);
    uint64_t size = ((uint64_t)get_width(info) << 32) | (uint32_t)get_height(info);
    destroy(d);
    return size;
}
