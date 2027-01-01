// Thin C shims for Linux/Windows:
// - signalfd & peer/local IP lookup
// - Static Windows WebP, VP8 and Brotli (scripts/win-codecs.py).
// - Optional codec libraries loaded lazily at runtime via dlopen (Linux) so the
//   binary has zero hard codec .so dependencies and zero GPL code:
//   * libbrotlienc (static asset Brotli compression)
//   * libwebp (lossy VP8 moving rectangles, matching src/webp_lossy.rs)
//   * libvpx (stateful real-time VP8 inter-frame video for hot regions)
//   * libavcodec + libavutil h264_vaapi (hardware VA-API H.264 Constrained Baseline)
//   * libopenh264 (BSD-2-Clause software H.264 Constrained Baseline fallback)
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#ifdef _WIN32
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <tlhelp32.h>
#include <webp/encode.h>
#include <vpx/vpx_encoder.h>
#include <vpx/vp8cx.h>
#include <brotli/encode.h>
#else
#include <dlfcn.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <signal.h>
#include <sys/signalfd.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <errno.h>

// Headers are used only for ABI constants and struct layouts; all functions are
// resolved dynamically via dlopen/dlsym so none of these libraries are linked.
#include <webp/encode.h>
#include <vpx/vpx_encoder.h>
#include <vpx/vp8cx.h>
#include <brotli/encode.h>
#include <wels/codec_api.h>
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/opt.h>
#include <libavutil/log.h>
#include <libavutil/version.h>
#endif

#define PEEK_STR1(x) #x
#define PEEK_STR(x) PEEK_STR1(x)

// ---- Graceful SIGINT / SIGTERM signalfd (Linux) ----

int32_t peek_signal_fd(void) {
#ifdef _WIN32
    return -1;
#else
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGINT);
    sigaddset(&mask, SIGTERM);
    if (sigprocmask(SIG_BLOCK, &mask, NULL) != 0) return -1;
    return signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
#endif
}

// ---- Small process/file stat helpers for built-in files & processes apps ----

// Fills out[0..6] = { pid, ppid, euid, cores, clk_tck, page_size }.
void peek_proc_info(uint32_t *out, size_t len) {
    if (!out || len < 6) return;
#ifdef _WIN32
    memset(out, 0, 6 * sizeof(uint32_t));
    SYSTEM_INFO si;
    GetSystemInfo(&si);
    out[0] = (uint32_t)GetCurrentProcessId();
    // Protect the host as well as the provider, even with end_any.
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32W entry = { .dwSize = sizeof(entry) };
        if (Process32FirstW(snapshot, &entry)) {
            do {
                if (entry.th32ProcessID == out[0]) {
                    out[1] = entry.th32ParentProcessID;
                    break;
                }
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);
    }
    out[3] = si.dwNumberOfProcessors > 0 ? (uint32_t)si.dwNumberOfProcessors : 1u;
    out[4] = 100u;
    out[5] = si.dwPageSize > 0 ? (uint32_t)si.dwPageSize : 4096u;
#else
    out[0] = (uint32_t)getpid();
    out[1] = (uint32_t)getppid();
    out[2] = (uint32_t)geteuid();
    long c = sysconf(_SC_NPROCESSORS_ONLN);
    long t = sysconf(_SC_CLK_TCK);
    long p = sysconf(_SC_PAGESIZE);
    out[3] = (uint32_t)(c > 0 ? c : 1);
    out[4] = (uint32_t)(t > 0 ? t : 100);
    out[5] = (uint32_t)(p > 0 ? p : 4096);
#endif
}

// Returns st_uid (>= 0) or -1 on error.
int64_t peek_path_uid(const uint8_t *path, size_t len) {
#ifdef _WIN32
    (void)path; (void)len;
    return -1;
#else
    if (!path || len == 0 || len >= 4096) return -1;
    char buf[4096];
    memcpy(buf, path, len);
    buf[len] = '\0';
    struct stat st;
    if (stat(buf, &st) != 0) return -1;
    return (int64_t)st.st_uid;
#endif
}

// Returns file mtime in milliseconds since Unix epoch, or 0 on error.
int64_t peek_path_mtime_ms(const uint8_t *path, size_t len) {
#ifdef _WIN32
    if (!path || len == 0 || len >= 4096) return 0;
    int wn = MultiByteToWideChar(CP_UTF8, 0, (const char *)path, (int)len, NULL, 0);
    if (wn <= 0 || wn >= 4096) return 0;
    wchar_t wbuf[4096];
    MultiByteToWideChar(CP_UTF8, 0, (const char *)path, (int)len, wbuf, wn);
    wbuf[wn] = 0;
    WIN32_FILE_ATTRIBUTE_DATA data;
    if (!GetFileAttributesExW(wbuf, GetFileExInfoStandard, &data)) return 0;
    uint64_t t = ((uint64_t)data.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)data.ftLastWriteTime.dwLowDateTime;
    const uint64_t EPOCH_DIFF = 116444736000000000ULL;
    if (t <= EPOCH_DIFF) return 0;
    return (int64_t)((t - EPOCH_DIFF) / 10000ULL);
#else
    if (!path || len == 0 || len >= 4096) return 0;
    char buf[4096];
    memcpy(buf, path, len);
    buf[len] = '\0';
    struct stat st;
    if (stat(buf, &st) != 0) return 0;
    return (int64_t)st.st_mtim.tv_sec * 1000 + (int64_t)(st.st_mtim.tv_nsec / 1000000);
#endif
}

// Sends SIGTERM (force=0) or SIGKILL (force=1) using pidfd if >= 0, else kill(pid).
// Returns 0 on success, or positive errno on failure.
int32_t peek_signal_process(int32_t pidfd, uint32_t pid, uint32_t force) {
#ifdef _WIN32
    (void)pidfd; (void)pid; (void)force;
    return 1;
#else
    int sig = force ? SIGKILL : SIGTERM;
    long rc;
    if (pidfd >= 0) {
        rc = syscall(SYS_pidfd_send_signal, pidfd, sig, NULL, 0);
    } else {
        rc = kill((pid_t)pid, sig);
    }
    return rc == 0 ? 0 : errno;
#endif
}

// ---- Peer IPv4 / IPv6 address lookup ----

int32_t peek_peer_ip(uint64_t fd, uint8_t *out, size_t out_cap) {
    if (!out || out_cap < 16) return 0;
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (getpeername(fd, (struct sockaddr *)&ss, &len) != 0) return 0;
    if (ss.ss_family == AF_INET) {
        const struct sockaddr_in *a = (const struct sockaddr_in *)&ss;
        memcpy(out, &a->sin_addr, 4);
        return 4;
    }
    if (ss.ss_family == AF_INET6) {
        const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)&ss;
        memcpy(out, &a->sin6_addr, 16);
        return 6;
    }
    return 0;
}

int32_t peek_local_ip(uint64_t fd, uint8_t *out, size_t out_cap) {
    if (!out || out_cap < 16) return 0;
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (getsockname(fd, (struct sockaddr *)&ss, &len) != 0) return 0;
    if (ss.ss_family == AF_INET) {
        const struct sockaddr_in *a = (const struct sockaddr_in *)&ss;
        memcpy(out, &a->sin_addr, 4);
        return 4;
    }
    if (ss.ss_family == AF_INET6) {
        const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)&ss;
        memcpy(out, &a->sin6_addr, 16);
        return 6;
    }
    return 0;
}

#ifndef _WIN32
// ---- dlopen helper ----

static void *try_dlopen(const char *const *names) {
    for (size_t i = 0; names[i] != NULL; i++) {
        void *h = dlopen(names[i], RTLD_LAZY | RTLD_LOCAL);
        if (h) return h;
    }
    return NULL;
}

#endif

// ---- Shared BT.601 studio-swing BGRX/RGBX -> I420 / NV12 converters ----

static inline uint8_t clamp_u8(int v) {
    return (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
}

static void convert_to_i420_planes(
    const uint8_t *restrict src,
    uint32_t w,
    uint32_t h,
    uint32_t stride,
    uint32_t swap_rb,
    uint8_t *restrict y_plane,
    int y_stride,
    uint8_t *restrict u_plane,
    int u_stride,
    uint8_t *restrict v_plane,
    int v_stride
) {
    uint32_t w2 = w & ~1u;
    uint32_t h2 = h & ~1u;
    const int ri = swap_rb ? 0 : 2;
    const int bi = swap_rb ? 2 : 0;

    for (uint32_t y = 0; y < h2; y += 2) {
        const uint8_t *restrict row0 = src + (size_t)y * stride;
        const uint8_t *restrict row1 = row0 + stride;
        uint8_t *restrict y0 = y_plane + (size_t)y * (size_t)y_stride;
        uint8_t *restrict y1 = y0 + y_stride;
        uint8_t *restrict up = u_plane + (size_t)(y >> 1) * (size_t)u_stride;
        uint8_t *restrict vp = v_plane + (size_t)(y >> 1) * (size_t)v_stride;

        for (uint32_t x = 0; x < w2; x += 2) {
            const uint8_t *p00 = row0 + (size_t)x * 4u;
            const uint8_t *p01 = p00 + 4;
            const uint8_t *p10 = row1 + (size_t)x * 4u;
            const uint8_t *p11 = p10 + 4;

            int r00 = p00[ri], g00 = p00[1], b00 = p00[bi];
            int r01 = p01[ri], g01 = p01[1], b01 = p01[bi];
            int r10 = p10[ri], g10 = p10[1], b10 = p10[bi];
            int r11 = p11[ri], g11 = p11[1], b11 = p11[bi];

            y0[x]     = (uint8_t)(((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16);
            y0[x + 1] = (uint8_t)(((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16);
            y1[x]     = (uint8_t)(((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16);
            y1[x + 1] = (uint8_t)(((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16);

            int r = (r00 + r01 + r10 + r11 + 2) >> 2;
            int g = (g00 + g01 + g10 + g11 + 2) >> 2;
            int b = (b00 + b01 + b10 + b11 + 2) >> 2;
            up[x >> 1] = clamp_u8(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
            vp[x >> 1] = clamp_u8(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
        }
    }
}

static void convert_to_nv12_planes(
    const uint8_t *restrict src,
    uint32_t w,
    uint32_t h,
    uint32_t stride,
    uint32_t swap_rb,
    uint8_t *restrict y_plane,
    int y_stride,
    uint8_t *restrict uv_plane,
    int uv_stride
) {
    uint32_t w2 = w & ~1u;
    uint32_t h2 = h & ~1u;
    const int ri = swap_rb ? 0 : 2;
    const int bi = swap_rb ? 2 : 0;

    for (uint32_t y = 0; y < h2; y += 2) {
        const uint8_t *restrict row0 = src + (size_t)y * stride;
        const uint8_t *restrict row1 = row0 + stride;
        uint8_t *restrict y0 = y_plane + (size_t)y * (size_t)y_stride;
        uint8_t *restrict y1 = y0 + y_stride;
        uint8_t *restrict uv = uv_plane + (size_t)(y >> 1) * (size_t)uv_stride;

        for (uint32_t x = 0; x < w2; x += 2) {
            const uint8_t *p00 = row0 + (size_t)x * 4u;
            const uint8_t *p01 = p00 + 4;
            const uint8_t *p10 = row1 + (size_t)x * 4u;
            const uint8_t *p11 = p10 + 4;

            int r00 = p00[ri], g00 = p00[1], b00 = p00[bi];
            int r01 = p01[ri], g01 = p01[1], b01 = p01[bi];
            int r10 = p10[ri], g10 = p10[1], b10 = p10[bi];
            int r11 = p11[ri], g11 = p11[1], b11 = p11[bi];

            y0[x]     = (uint8_t)(((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16);
            y0[x + 1] = (uint8_t)(((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16);
            y1[x]     = (uint8_t)(((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16);
            y1[x + 1] = (uint8_t)(((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16);

            int r = (r00 + r01 + r10 + r11 + 2) >> 2;
            int g = (g00 + g01 + g10 + g11 + 2) >> 2;
            int b = (b00 + b01 + b10 + b11 + 2) >> 2;
            uv[x]     = clamp_u8(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
            uv[x + 1] = clamp_u8(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
        }
    }
}

// ---- Brotli static compression (dlopen libbrotlienc) ----

typedef BROTLI_BOOL (*fn_BrotliEncoderCompress)(
    int, int, BrotliEncoderMode, size_t, const uint8_t *, size_t *, uint8_t *
);

typedef struct {
    int tried;
    int ok;
    fn_BrotliEncoderCompress compress;
} PeekBrotliApi;
#ifdef _WIN32
static const PeekBrotliApi g_brotli = {
    .compress = BrotliEncoderCompress,
};
#else
static PeekBrotliApi g_brotli;

static int load_brotli(void) {
    if (g_brotli.tried) return g_brotli.ok;
    g_brotli.tried = 1;
    static const char *const names[] = { "libbrotlienc.so.1", "libbrotlienc.so", NULL };
    void *h = try_dlopen(names);
    if (!h) return 0;
    g_brotli.compress = (fn_BrotliEncoderCompress)dlsym(h, "BrotliEncoderCompress");
    g_brotli.ok = (g_brotli.compress != NULL);
    return g_brotli.ok;
}

#endif

int64_t peek_brotli_compress(
    const uint8_t *in,
    size_t in_len,
    uint32_t quality,
    uint8_t *out,
    size_t out_cap
) {
    if (!out || (!in && in_len > 0)) return -1;
#ifndef _WIN32
    if (!load_brotli()) return -1;
#endif
    size_t encoded = out_cap;
    int q = (int)(quality > 11u ? 11u : quality);
    BROTLI_BOOL ok = g_brotli.compress(
        q,
        BROTLI_DEFAULT_WINDOW,
        BROTLI_MODE_GENERIC,
        in_len,
        in,
        &encoded,
        out
    );
    if (!ok) return -1;
    return (int64_t)encoded;
}

// ---- Lossy WebP (dlopen libwebp) ----

typedef int (*fn_WebPConfigInitInternal)(WebPConfig *, WebPPreset, float, int);
typedef int (*fn_WebPValidateConfig)(const WebPConfig *);
typedef int (*fn_WebPPictureInitInternal)(WebPPicture *, int);
typedef int (*fn_WebPPictureImportRGBX)(WebPPicture *, const uint8_t *, int);
typedef int (*fn_WebPPictureImportBGRX)(WebPPicture *, const uint8_t *, int);
typedef void (*fn_WebPPictureFree)(WebPPicture *);
typedef void (*fn_WebPMemoryWriterInit)(WebPMemoryWriter *);
typedef int (*fn_WebPMemoryWrite)(const uint8_t *, size_t, const WebPPicture *);
typedef void (*fn_WebPMemoryWriterClear)(WebPMemoryWriter *);
typedef int (*fn_WebPEncode)(const WebPConfig *, WebPPicture *);

typedef struct {
    int tried;
    int ok;
    fn_WebPConfigInitInternal config_init;
    fn_WebPValidateConfig validate_config;
    fn_WebPPictureInitInternal pic_init;
    fn_WebPPictureImportRGBX import_rgbx;
    fn_WebPPictureImportBGRX import_bgrx;
    fn_WebPPictureFree pic_free;
    fn_WebPMemoryWriterInit writer_init;
    fn_WebPMemoryWrite writer_write;
    fn_WebPMemoryWriterClear writer_clear;
    fn_WebPEncode encode;
} PeekWebpApi;
#ifdef _WIN32
static const PeekWebpApi g_webp = {
    .config_init = WebPConfigInitInternal,
    .validate_config = WebPValidateConfig,
    .pic_init = WebPPictureInitInternal,
    .import_rgbx = WebPPictureImportRGBX,
    .import_bgrx = WebPPictureImportBGRX,
    .pic_free = WebPPictureFree,
    .writer_init = WebPMemoryWriterInit,
    .writer_write = WebPMemoryWrite,
    .writer_clear = WebPMemoryWriterClear,
    .encode = WebPEncode,
};
#else
static PeekWebpApi g_webp;

static int load_webp(void) {
    if (g_webp.tried) return g_webp.ok;
    g_webp.tried = 1;
    static const char *const names[] = { "libwebp.so.7", "libwebp.so", NULL };
    void *h = try_dlopen(names);
    if (!h) return 0;
    g_webp.config_init     = (fn_WebPConfigInitInternal)dlsym(h, "WebPConfigInitInternal");
    g_webp.validate_config = (fn_WebPValidateConfig)dlsym(h, "WebPValidateConfig");
    g_webp.pic_init        = (fn_WebPPictureInitInternal)dlsym(h, "WebPPictureInitInternal");
    g_webp.import_rgbx     = (fn_WebPPictureImportRGBX)dlsym(h, "WebPPictureImportRGBX");
    g_webp.import_bgrx     = (fn_WebPPictureImportBGRX)dlsym(h, "WebPPictureImportBGRX");
    g_webp.pic_free        = (fn_WebPPictureFree)dlsym(h, "WebPPictureFree");
    g_webp.writer_init     = (fn_WebPMemoryWriterInit)dlsym(h, "WebPMemoryWriterInit");
    g_webp.writer_write    = (fn_WebPMemoryWrite)dlsym(h, "WebPMemoryWrite");
    g_webp.writer_clear    = (fn_WebPMemoryWriterClear)dlsym(h, "WebPMemoryWriterClear");
    g_webp.encode          = (fn_WebPEncode)dlsym(h, "WebPEncode");
    g_webp.ok = (g_webp.config_init && g_webp.validate_config && g_webp.pic_init &&
                 g_webp.import_rgbx && g_webp.import_bgrx && g_webp.pic_free &&
                 g_webp.writer_init && g_webp.writer_write && g_webp.writer_clear &&
                 g_webp.encode);
    return g_webp.ok;
}

#endif

int64_t peek_webp_encode(
    const uint8_t *px,
    size_t px_len,
    uint64_t base,
    uint32_t w,
    uint32_t h,
    uint32_t stride,
    uint32_t swap_rb,
    float quality,
    uint8_t *out,
    size_t out_cap
) {
    if (!px || !out || w == 0 || h == 0 || stride < w * 4u) return -1;
#ifdef _WIN32
    if (w > WEBP_MAX_DIMENSION || h > WEBP_MAX_DIMENSION || stride > INT32_MAX || base > px_len) return -1;
#endif
    uint64_t need = base + (uint64_t)(h - 1u) * (uint64_t)stride + (uint64_t)w * 4u;
    if (need > px_len) return -1;
#ifndef _WIN32
    if (!load_webp()) return -1;
#endif

    WebPConfig cfg;
    if (!g_webp.config_init(&cfg, WEBP_PRESET_TEXT, quality, WEBP_ENCODER_ABI_VERSION)) return -1;
    cfg.method = 0;
    cfg.thread_level = 0;
    cfg.sns_strength = 30;
    cfg.filter_strength = 25;
    if (!g_webp.validate_config(&cfg)) return -1;

    WebPPicture pic;
    if (!g_webp.pic_init(&pic, WEBP_ENCODER_ABI_VERSION)) return -1;
    pic.width = (int)w;
    pic.height = (int)h;
    pic.use_argb = 0;

    const uint8_t *src = px + base;
    int imported = swap_rb
        ? g_webp.import_rgbx(&pic, src, (int)stride)
        : g_webp.import_bgrx(&pic, src, (int)stride);
    if (!imported) {
        g_webp.pic_free(&pic);
        return -1;
    }

    WebPMemoryWriter writer;
    g_webp.writer_init(&writer);
    pic.writer = g_webp.writer_write;
    pic.custom_ptr = &writer;

    int ok = g_webp.encode(&cfg, &pic);
    g_webp.pic_free(&pic);
    if (!ok || !writer.mem || writer.size > out_cap) {
        g_webp.writer_clear(&writer);
        return -1;
    }

    memcpy(out, writer.mem, writer.size);
    int64_t n = (int64_t)writer.size;
    g_webp.writer_clear(&writer);
    return n;
}

// ---- Stateful real-time VP8 inter-frame encoder (dlopen libvpx) ----

typedef vpx_codec_iface_t *(*fn_vpx_codec_vp8_cx)(void);
typedef vpx_codec_err_t (*fn_vpx_codec_enc_config_default)(vpx_codec_iface_t *, vpx_codec_enc_cfg_t *, unsigned int);
typedef vpx_codec_err_t (*fn_vpx_codec_enc_init_ver)(vpx_codec_ctx_t *, vpx_codec_iface_t *, const vpx_codec_enc_cfg_t *, vpx_codec_flags_t, int);
typedef vpx_codec_err_t (*fn_vpx_codec_enc_config_set)(vpx_codec_ctx_t *, const vpx_codec_enc_cfg_t *);
typedef vpx_codec_err_t (*fn_vpx_codec_control_)(vpx_codec_ctx_t *, int, ...);
typedef vpx_image_t *(*fn_vpx_img_alloc)(vpx_image_t *, vpx_img_fmt_t, unsigned int, unsigned int, unsigned int);
typedef void (*fn_vpx_img_free)(vpx_image_t *);
typedef vpx_codec_err_t (*fn_vpx_codec_encode)(vpx_codec_ctx_t *, const vpx_image_t *, vpx_codec_pts_t, unsigned long, vpx_enc_frame_flags_t, unsigned long);
typedef const vpx_codec_cx_pkt_t *(*fn_vpx_codec_get_cx_data)(vpx_codec_ctx_t *, vpx_codec_iter_t *);
typedef vpx_codec_err_t (*fn_vpx_codec_destroy)(vpx_codec_ctx_t *);

typedef struct {
    int tried;
    int ok;
    fn_vpx_codec_vp8_cx vp8_cx;
    fn_vpx_codec_enc_config_default config_default;
    fn_vpx_codec_enc_init_ver enc_init_ver;
    fn_vpx_codec_enc_config_set config_set;
    fn_vpx_codec_control_ control;
    fn_vpx_img_alloc img_alloc;
    fn_vpx_img_free img_free;
    fn_vpx_codec_encode encode;
    fn_vpx_codec_get_cx_data get_cx_data;
    fn_vpx_codec_destroy destroy;
} PeekVpxApi;
#ifdef _WIN32
static const PeekVpxApi g_vpx = {
    .vp8_cx = vpx_codec_vp8_cx,
    .config_default = vpx_codec_enc_config_default,
    .enc_init_ver = vpx_codec_enc_init_ver,
    .config_set = vpx_codec_enc_config_set,
    .control = vpx_codec_control_,
    .img_alloc = vpx_img_alloc,
    .img_free = vpx_img_free,
    .encode = vpx_codec_encode,
    .get_cx_data = vpx_codec_get_cx_data,
    .destroy = vpx_codec_destroy,
};
#else
static PeekVpxApi g_vpx;

static int load_vpx(void) {
    if (g_vpx.tried) return g_vpx.ok;
    g_vpx.tried = 1;
    static const char *const names[] = {
        "libvpx.so.12", "libvpx.so.11", "libvpx.so.10", "libvpx.so.9", "libvpx.so", NULL
    };
    void *h = try_dlopen(names);
    if (!h) return 0;
    g_vpx.vp8_cx         = (fn_vpx_codec_vp8_cx)dlsym(h, "vpx_codec_vp8_cx");
    g_vpx.config_default = (fn_vpx_codec_enc_config_default)dlsym(h, "vpx_codec_enc_config_default");
    g_vpx.enc_init_ver   = (fn_vpx_codec_enc_init_ver)dlsym(h, "vpx_codec_enc_init_ver");
    g_vpx.config_set     = (fn_vpx_codec_enc_config_set)dlsym(h, "vpx_codec_enc_config_set");
    g_vpx.control        = (fn_vpx_codec_control_)dlsym(h, "vpx_codec_control_");
    g_vpx.img_alloc      = (fn_vpx_img_alloc)dlsym(h, "vpx_img_alloc");
    g_vpx.img_free       = (fn_vpx_img_free)dlsym(h, "vpx_img_free");
    g_vpx.encode         = (fn_vpx_codec_encode)dlsym(h, "vpx_codec_encode");
    g_vpx.get_cx_data    = (fn_vpx_codec_get_cx_data)dlsym(h, "vpx_codec_get_cx_data");
    g_vpx.destroy        = (fn_vpx_codec_destroy)dlsym(h, "vpx_codec_destroy");
    g_vpx.ok = (g_vpx.vp8_cx && g_vpx.config_default && g_vpx.enc_init_ver &&
                g_vpx.config_set && g_vpx.control && g_vpx.img_alloc &&
                g_vpx.img_free && g_vpx.encode && g_vpx.get_cx_data && g_vpx.destroy);
    return g_vpx.ok;
}

#endif

#ifdef _WIN32
// The Windows worker owns initialization, encoding and destruction.
#define peek_vp8_open vp8_open
#define peek_vp8_encode vp8_encode
#define peek_vp8_close vp8_close
#endif

typedef struct {
    vpx_codec_ctx_t ctx;
    vpx_codec_enc_cfg_t cfg;
    vpx_image_t img;
    uint32_t w;
    uint32_t h;
    uint32_t cq;
    uint32_t kbps;
    uint64_t pts;
    int initialized;
} PeekVp8;

uint64_t peek_vp8_open(uint32_t w, uint32_t h, uint32_t cq_level, uint32_t kbps) {
    if (w < 16 || h < 16 || (w & 1) || (h & 1)) return 0;
#ifndef _WIN32
    if (!load_vpx()) return 0;
#endif
    PeekVp8 *s = (PeekVp8 *)calloc(1, sizeof(PeekVp8));
    if (!s) return 0;

    vpx_codec_iface_t *iface = g_vpx.vp8_cx();
    if (g_vpx.config_default(iface, &s->cfg, 0) != VPX_CODEC_OK) {
        free(s);
        return 0;
    }

    uint32_t target = kbps > 0 ? kbps : 4000u;
    s->cfg.g_w = w;
    s->cfg.g_h = h;
    s->cfg.g_timebase.num = 1;
    s->cfg.g_timebase.den = 1000000;
    s->cfg.g_pass = VPX_RC_ONE_PASS;
    s->cfg.g_lag_in_frames = 0;
    s->cfg.g_threads = ((uint64_t)w * h >= 640u * 360u) ? 4u : 2u;
    s->cfg.g_error_resilient = 0;
    s->cfg.rc_end_usage = VPX_CQ;
    s->cfg.rc_target_bitrate = target;
    s->cfg.rc_min_quantizer = 4;
    s->cfg.rc_max_quantizer = 54;
    s->cfg.rc_overshoot_pct = 100;
    s->cfg.rc_undershoot_pct = 100;
    s->cfg.kf_mode = VPX_KF_DISABLED;

    if (g_vpx.enc_init_ver(&s->ctx, iface, &s->cfg, 0, VPX_ENCODER_ABI_VERSION) != VPX_CODEC_OK) {
        free(s);
        return 0;
    }

    g_vpx.control(&s->ctx, VP8E_SET_CPUUSED, 12);
    g_vpx.control(&s->ctx, VP8E_SET_CQ_LEVEL, (int)cq_level);
    g_vpx.control(&s->ctx, VP8E_SET_STATIC_THRESHOLD, 1);
    g_vpx.control(&s->ctx, VP8E_SET_TOKEN_PARTITIONS, VP8_FOUR_TOKENPARTITION);
    g_vpx.control(&s->ctx, VP8E_SET_NOISE_SENSITIVITY, 0);

    if (!g_vpx.img_alloc(&s->img, VPX_IMG_FMT_I420, w, h, 16)) {
        g_vpx.destroy(&s->ctx);
        free(s);
        return 0;
    }

    s->w = w;
    s->h = h;
    s->cq = cq_level;
    s->kbps = target;
    s->pts = 0;
    s->initialized = 1;
    return (uint64_t)(uintptr_t)s;
}

int64_t peek_vp8_encode(
    uint64_t handle,
    const uint8_t *px,
    size_t px_len,
    uint64_t base,
    uint32_t stride,
    uint32_t swap_rb,
    uint32_t cq_level,
    uint32_t kbps,
    uint32_t force_kf,
    uint8_t *out,
    size_t out_cap
) {
    if (!handle || !px || !out) return -1;
    PeekVp8 *s = (PeekVp8 *)(uintptr_t)handle;
    if (stride < s->w * 4u) return -1;
    uint64_t need = base + (uint64_t)(s->h - 1u) * (uint64_t)stride + (uint64_t)s->w * 4u;
    if (need > px_len) return -1;

    if (cq_level != s->cq) {
        g_vpx.control(&s->ctx, VP8E_SET_CQ_LEVEL, (int)cq_level);
        s->cq = cq_level;
    }
    if (kbps > 0) {
        uint32_t diff = kbps > s->kbps ? (kbps - s->kbps) : (s->kbps - kbps);
        if (diff * 5u >= s->kbps) {
            s->cfg.rc_target_bitrate = kbps;
            if (g_vpx.config_set(&s->ctx, &s->cfg) == VPX_CODEC_OK) {
                s->kbps = kbps;
            }
        }
    }

    convert_to_i420_planes(
        px + base, s->w, s->h, stride, swap_rb,
        s->img.planes[VPX_PLANE_Y], s->img.stride[VPX_PLANE_Y],
        s->img.planes[VPX_PLANE_U], s->img.stride[VPX_PLANE_U],
        s->img.planes[VPX_PLANE_V], s->img.stride[VPX_PLANE_V]
    );

    vpx_enc_frame_flags_t flags = (force_kf || s->pts == 0) ? VPX_EFLAG_FORCE_KF : 0;
    if (g_vpx.encode(&s->ctx, &s->img, (vpx_codec_pts_t)s->pts, 16667, flags, VPX_DL_REALTIME) != VPX_CODEC_OK) {
        return -1;
    }
    s->pts += 16667;

    vpx_codec_iter_t iter = NULL;
    const vpx_codec_cx_pkt_t *pkt = NULL;
    while ((pkt = g_vpx.get_cx_data(&s->ctx, &iter)) != NULL) {
        if (pkt->kind == VPX_CODEC_CX_FRAME_PKT) {
            if (pkt->data.frame.sz > out_cap) return -1;
            memcpy(out, pkt->data.frame.buf, pkt->data.frame.sz);
            int64_t kf = (pkt->data.frame.flags & VPX_FRAME_IS_KEY) ? 1 : 0;
            return ((int64_t)pkt->data.frame.sz << 1) | kf;
        }
    }
    return -1;
}

void peek_vp8_close(uint64_t handle) {
    if (!handle) return;
    PeekVp8 *s = (PeekVp8 *)(uintptr_t)handle;
    if (s->initialized) {
        g_vpx.img_free(&s->img);
        g_vpx.destroy(&s->ctx);
    }
    free(s);
}

#ifdef _WIN32
#include "win_video.h"
#else
// ---- Tagged H.264 encoder handles (VA-API hardware primary, OpenH264 BSD fallback) ----

#define H264_KIND_VAAPI    1u
#define H264_KIND_OPENH264 2u

typedef struct {
    uint32_t kind;
} PeekH264Header;

// ---- Backend 1: Hardware VA-API H.264 via dlopen libavcodec + libavutil ----

typedef void (*fn_av_log_set_level)(int);
typedef int (*fn_av_hwdevice_ctx_create)(AVBufferRef **, enum AVHWDeviceType, const char *, AVDictionary *, int);
typedef AVBufferRef *(*fn_av_hwframe_ctx_alloc)(AVBufferRef *);
typedef int (*fn_av_hwframe_ctx_init)(AVBufferRef *);
typedef int (*fn_av_hwframe_get_buffer)(AVBufferRef *, AVFrame *, int);
typedef int (*fn_av_hwframe_transfer_data)(AVFrame *, const AVFrame *, int);
typedef AVBufferRef *(*fn_av_buffer_ref)(const AVBufferRef *);
typedef void (*fn_av_buffer_unref)(AVBufferRef **);
typedef AVFrame *(*fn_av_frame_alloc)(void);
typedef void (*fn_av_frame_free)(AVFrame **);
typedef void (*fn_av_frame_unref)(AVFrame *);
typedef int (*fn_av_frame_get_buffer)(AVFrame *, int);
typedef int (*fn_av_opt_set)(void *, const char *, const char *, int);
typedef int (*fn_av_opt_set_int)(void *, const char *, int64_t, int);
typedef unsigned (*fn_av_version)(void);

typedef const AVCodec *(*fn_avcodec_find_encoder_by_name)(const char *);
typedef AVCodecContext *(*fn_avcodec_alloc_context3)(const AVCodec *);
typedef void (*fn_avcodec_free_context)(AVCodecContext **);
typedef int (*fn_avcodec_open2)(AVCodecContext *, const AVCodec *, AVDictionary **);
typedef int (*fn_avcodec_send_frame)(AVCodecContext *, const AVFrame *);
typedef int (*fn_avcodec_receive_packet)(AVCodecContext *, AVPacket *);
typedef AVPacket *(*fn_av_packet_alloc)(void);
typedef void (*fn_av_packet_free)(AVPacket **);
typedef void (*fn_av_packet_unref)(AVPacket *);

static struct {
    int tried;
    int ok;
    AVBufferRef *dev_ctx;
    const AVCodec *codec;

    fn_av_log_set_level log_set_level;
    fn_av_hwdevice_ctx_create hwdevice_ctx_create;
    fn_av_hwframe_ctx_alloc hwframe_ctx_alloc;
    fn_av_hwframe_ctx_init hwframe_ctx_init;
    fn_av_hwframe_get_buffer hwframe_get_buffer;
    fn_av_hwframe_transfer_data hwframe_transfer_data;
    fn_av_buffer_ref buffer_ref;
    fn_av_buffer_unref buffer_unref;
    fn_av_frame_alloc frame_alloc;
    fn_av_frame_free frame_free;
    fn_av_frame_unref frame_unref;
    fn_av_frame_get_buffer frame_get_buffer;
    fn_av_opt_set opt_set;
    fn_av_opt_set_int opt_set_int;

    fn_avcodec_find_encoder_by_name find_encoder_by_name;
    fn_avcodec_alloc_context3 alloc_context3;
    fn_avcodec_free_context free_context;
    fn_avcodec_open2 open2;
    fn_avcodec_send_frame send_frame;
    fn_avcodec_receive_packet receive_packet;
    fn_av_packet_alloc packet_alloc;
    fn_av_packet_free packet_free;
    fn_av_packet_unref packet_unref;
} g_vaapi;

static int load_vaapi(void) {
    if (g_vaapi.tried) return g_vaapi.ok;
    g_vaapi.tried = 1;

    const char *disable = getenv("PEEK_NO_VAAPI");
    if (disable && disable[0] == '1' && disable[1] == '\0') return 0;

    // Only load the exact compile-time ABI major versions for struct safety.
    static const char *const avutil_names[] = {
        "libavutil.so." PEEK_STR(LIBAVUTIL_VERSION_MAJOR), NULL
    };
    static const char *const avcodec_names[] = {
        "libavcodec.so." PEEK_STR(LIBAVCODEC_VERSION_MAJOR), NULL
    };
    void *hu = try_dlopen(avutil_names);
    if (!hu) return 0;
    void *hc = try_dlopen(avcodec_names);
    if (!hc) return 0;

    fn_av_version avutil_ver = (fn_av_version)dlsym(hu, "avutil_version");
    fn_av_version avcodec_ver = (fn_av_version)dlsym(hc, "avcodec_version");
    if (!avutil_ver || !avcodec_ver) return 0;
    if ((avutil_ver() >> 16) != LIBAVUTIL_VERSION_MAJOR) return 0;
    if ((avcodec_ver() >> 16) != LIBAVCODEC_VERSION_MAJOR) return 0;

    g_vaapi.log_set_level         = (fn_av_log_set_level)dlsym(hu, "av_log_set_level");
    g_vaapi.hwdevice_ctx_create   = (fn_av_hwdevice_ctx_create)dlsym(hu, "av_hwdevice_ctx_create");
    g_vaapi.hwframe_ctx_alloc     = (fn_av_hwframe_ctx_alloc)dlsym(hu, "av_hwframe_ctx_alloc");
    g_vaapi.hwframe_ctx_init      = (fn_av_hwframe_ctx_init)dlsym(hu, "av_hwframe_ctx_init");
    g_vaapi.hwframe_get_buffer    = (fn_av_hwframe_get_buffer)dlsym(hu, "av_hwframe_get_buffer");
    g_vaapi.hwframe_transfer_data = (fn_av_hwframe_transfer_data)dlsym(hu, "av_hwframe_transfer_data");
    g_vaapi.buffer_ref            = (fn_av_buffer_ref)dlsym(hu, "av_buffer_ref");
    g_vaapi.buffer_unref          = (fn_av_buffer_unref)dlsym(hu, "av_buffer_unref");
    g_vaapi.frame_alloc           = (fn_av_frame_alloc)dlsym(hu, "av_frame_alloc");
    g_vaapi.frame_free            = (fn_av_frame_free)dlsym(hu, "av_frame_free");
    g_vaapi.frame_unref           = (fn_av_frame_unref)dlsym(hu, "av_frame_unref");
    g_vaapi.frame_get_buffer      = (fn_av_frame_get_buffer)dlsym(hu, "av_frame_get_buffer");
    g_vaapi.opt_set               = (fn_av_opt_set)dlsym(hu, "av_opt_set");
    g_vaapi.opt_set_int           = (fn_av_opt_set_int)dlsym(hu, "av_opt_set_int");

    g_vaapi.find_encoder_by_name  = (fn_avcodec_find_encoder_by_name)dlsym(hc, "avcodec_find_encoder_by_name");
    g_vaapi.alloc_context3        = (fn_avcodec_alloc_context3)dlsym(hc, "avcodec_alloc_context3");
    g_vaapi.free_context          = (fn_avcodec_free_context)dlsym(hc, "avcodec_free_context");
    g_vaapi.open2                 = (fn_avcodec_open2)dlsym(hc, "avcodec_open2");
    g_vaapi.send_frame            = (fn_avcodec_send_frame)dlsym(hc, "avcodec_send_frame");
    g_vaapi.receive_packet        = (fn_avcodec_receive_packet)dlsym(hc, "avcodec_receive_packet");
    g_vaapi.packet_alloc          = (fn_av_packet_alloc)dlsym(hc, "av_packet_alloc");
    g_vaapi.packet_free           = (fn_av_packet_free)dlsym(hc, "av_packet_free");
    g_vaapi.packet_unref          = (fn_av_packet_unref)dlsym(hc, "av_packet_unref");

    if (!g_vaapi.hwdevice_ctx_create || !g_vaapi.hwframe_ctx_alloc || !g_vaapi.hwframe_ctx_init ||
        !g_vaapi.hwframe_get_buffer || !g_vaapi.hwframe_transfer_data || !g_vaapi.buffer_ref ||
        !g_vaapi.buffer_unref || !g_vaapi.frame_alloc || !g_vaapi.frame_free || !g_vaapi.frame_unref ||
        !g_vaapi.frame_get_buffer || !g_vaapi.opt_set || !g_vaapi.opt_set_int ||
        !g_vaapi.find_encoder_by_name || !g_vaapi.alloc_context3 || !g_vaapi.free_context ||
        !g_vaapi.open2 || !g_vaapi.send_frame || !g_vaapi.receive_packet ||
        !g_vaapi.packet_alloc || !g_vaapi.packet_free || !g_vaapi.packet_unref) {
        return 0;
    }

    if (g_vaapi.log_set_level) g_vaapi.log_set_level(AV_LOG_QUIET);

    g_vaapi.codec = g_vaapi.find_encoder_by_name("h264_vaapi");
    if (!g_vaapi.codec) return 0;

    const char *env_dev = getenv("PEEK_VAAPI_DEVICE");
    const char *devs[3] = {
        (env_dev && env_dev[0]) ? env_dev : "/dev/dri/renderD128",
        NULL,
        NULL
    };
    int err = g_vaapi.hwdevice_ctx_create(&g_vaapi.dev_ctx, AV_HWDEVICE_TYPE_VAAPI, devs[0], NULL, 0);
    if (err < 0) {
        err = g_vaapi.hwdevice_ctx_create(&g_vaapi.dev_ctx, AV_HWDEVICE_TYPE_VAAPI, NULL, NULL, 0);
    }
    if (err < 0 || !g_vaapi.dev_ctx) return 0;

    g_vaapi.ok = 1;
    return 1;
}

typedef struct {
    PeekH264Header hdr;
    AVCodecContext *ctx;
    AVBufferRef *hw_frames_ctx;
    AVFrame *sw_frame;
    AVFrame *hw_frame;
    AVPacket *pkt;
    uint32_t w;
    uint32_t h;
    uint32_t crf;
    uint32_t kbps;
    int64_t pts;
} PeekH264Vaapi;

static void vaapi_h264_close(PeekH264Vaapi *s) {
    if (!s) return;
    if (s->pkt) g_vaapi.packet_free(&s->pkt);
    if (s->hw_frame) g_vaapi.frame_free(&s->hw_frame);
    if (s->sw_frame) g_vaapi.frame_free(&s->sw_frame);
    if (s->ctx) g_vaapi.free_context(&s->ctx);
    if (s->hw_frames_ctx) g_vaapi.buffer_unref(&s->hw_frames_ctx);
    free(s);
}

static uint64_t vaapi_h264_open(uint32_t w, uint32_t h, uint32_t crf, uint32_t kbps) {
    if (!load_vaapi()) return 0;
    PeekH264Vaapi *s = (PeekH264Vaapi *)calloc(1, sizeof(PeekH264Vaapi));
    if (!s) return 0;
    s->hdr.kind = H264_KIND_VAAPI;

    s->hw_frames_ctx = g_vaapi.hwframe_ctx_alloc(g_vaapi.dev_ctx);
    if (!s->hw_frames_ctx) { vaapi_h264_close(s); return 0; }
    AVHWFramesContext *fc = (AVHWFramesContext *)s->hw_frames_ctx->data;
    fc->format = AV_PIX_FMT_VAAPI;
    fc->sw_format = AV_PIX_FMT_NV12;
    fc->width = (int)w;
    fc->height = (int)h;
    fc->initial_pool_size = 8;
    if (g_vaapi.hwframe_ctx_init(s->hw_frames_ctx) < 0) {
        vaapi_h264_close(s);
        return 0;
    }

    s->ctx = g_vaapi.alloc_context3(g_vaapi.codec);
    if (!s->ctx) { vaapi_h264_close(s); return 0; }

    uint32_t target = kbps > 0 ? kbps : 4000u;
    s->ctx->width = (int)w;
    s->ctx->height = (int)h;
    s->ctx->time_base.num = 1;
    s->ctx->time_base.den = 60;
    s->ctx->framerate.num = 60;
    s->ctx->framerate.den = 1;
    s->ctx->pix_fmt = AV_PIX_FMT_VAAPI;
    s->ctx->max_b_frames = 0;
    s->ctx->gop_size = 60000;
    s->ctx->bit_rate = (int64_t)target * 1000;
    s->ctx->rc_max_rate = (int64_t)target * 1000;
    s->ctx->rc_buffer_size = (int)(target > 400u ? (target * 500u) : 200000u);
    s->ctx->flags &= ~AV_CODEC_FLAG_GLOBAL_HEADER;
    s->ctx->hw_frames_ctx = g_vaapi.buffer_ref(s->hw_frames_ctx);
    if (!s->ctx->hw_frames_ctx) { vaapi_h264_close(s); return 0; }

    g_vaapi.opt_set(s->ctx->priv_data, "profile", "constrained_baseline", 0);
    g_vaapi.opt_set(s->ctx->priv_data, "coder", "cavlc", 0);
    g_vaapi.opt_set(s->ctx->priv_data, "rc_mode", "VBR", 0);
    g_vaapi.opt_set_int(s->ctx->priv_data, "async_depth", 1, 0);
    g_vaapi.opt_set_int(s->ctx->priv_data, "idr_interval", 0, 0);
    g_vaapi.opt_set_int(s->ctx->priv_data, "aud", 0, 0);
    g_vaapi.opt_set_int(s->ctx->priv_data, "sei", 0, 0);

    if (g_vaapi.open2(s->ctx, g_vaapi.codec, NULL) < 0) {
        vaapi_h264_close(s);
        return 0;
    }

    s->sw_frame = g_vaapi.frame_alloc();
    s->hw_frame = g_vaapi.frame_alloc();
    s->pkt = g_vaapi.packet_alloc();
    if (!s->sw_frame || !s->hw_frame || !s->pkt) {
        vaapi_h264_close(s);
        return 0;
    }

    s->sw_frame->format = AV_PIX_FMT_NV12;
    s->sw_frame->width = (int)w;
    s->sw_frame->height = (int)h;
    if (g_vaapi.frame_get_buffer(s->sw_frame, 32) < 0) {
        vaapi_h264_close(s);
        return 0;
    }

    s->w = w;
    s->h = h;
    s->crf = crf;
    s->kbps = target;
    s->pts = 0;
    return (uint64_t)(uintptr_t)s;
}

static int64_t vaapi_h264_encode(
    PeekH264Vaapi *s,
    const uint8_t *px,
    size_t px_len,
    uint64_t base,
    uint32_t stride,
    uint32_t swap_rb,
    uint32_t crf,
    uint32_t kbps,
    uint32_t force_kf,
    uint8_t *out,
    size_t out_cap
) {
    (void)crf;
    if (stride < s->w * 4u) return -1;
    uint64_t need = base + (uint64_t)(s->h - 1u) * (uint64_t)stride + (uint64_t)s->w * 4u;
    if (need > px_len) return -1;

    if (kbps > 0) {
        uint32_t diff = kbps > s->kbps ? (kbps - s->kbps) : (s->kbps - kbps);
        if (diff * 5u >= s->kbps) {
            s->ctx->bit_rate = (int64_t)kbps * 1000;
            s->ctx->rc_max_rate = (int64_t)kbps * 1000;
            s->ctx->rc_buffer_size = (int)(kbps > 400u ? (kbps * 500u) : 200000u);
            s->kbps = kbps;
        }
    }

    convert_to_nv12_planes(
        px + base, s->w, s->h, stride, swap_rb,
        s->sw_frame->data[0], s->sw_frame->linesize[0],
        s->sw_frame->data[1], s->sw_frame->linesize[1]
    );

    g_vaapi.frame_unref(s->hw_frame);
    if (g_vaapi.hwframe_get_buffer(s->hw_frames_ctx, s->hw_frame, 0) < 0) return -1;
    if (g_vaapi.hwframe_transfer_data(s->hw_frame, s->sw_frame, 0) < 0) return -1;

    s->hw_frame->pts = s->pts++;
    s->hw_frame->pict_type = (force_kf || s->hw_frame->pts == 0) ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;

    if (g_vaapi.send_frame(s->ctx, s->hw_frame) < 0) return -1;
    g_vaapi.packet_unref(s->pkt);
    if (g_vaapi.receive_packet(s->ctx, s->pkt) < 0) return -1;

    if (s->pkt->size <= 0 || (size_t)s->pkt->size > out_cap) {
        g_vaapi.packet_unref(s->pkt);
        return -1;
    }
    memcpy(out, s->pkt->data, (size_t)s->pkt->size);
    int64_t sz = (int64_t)s->pkt->size;
    int64_t kf = (s->pkt->flags & AV_PKT_FLAG_KEY) ? 1 : 0;
    g_vaapi.packet_unref(s->pkt);
    return (sz << 1) | kf;
}

// ---- Backend 2: BSD-2-Clause software H.264 via dlopen libopenh264 ----

typedef int (*fn_WelsCreateSVCEncoder)(ISVCEncoder **);
typedef void (*fn_WelsDestroySVCEncoder)(ISVCEncoder *);

static struct {
    int tried;
    int ok;
    fn_WelsCreateSVCEncoder create;
    fn_WelsDestroySVCEncoder destroy;
} g_openh264;

static int load_openh264(void) {
    if (g_openh264.tried) return g_openh264.ok;
    g_openh264.tried = 1;
    static const char *const names[] = {
        "libopenh264.so.8", "libopenh264.so.7", "libopenh264.so.6", "libopenh264.so", NULL
    };
    void *h = try_dlopen(names);
    if (!h) return 0;
    g_openh264.create  = (fn_WelsCreateSVCEncoder)dlsym(h, "WelsCreateSVCEncoder");
    g_openh264.destroy = (fn_WelsDestroySVCEncoder)dlsym(h, "WelsDestroySVCEncoder");
    g_openh264.ok = (g_openh264.create && g_openh264.destroy);
    return g_openh264.ok;
}

typedef struct {
    PeekH264Header hdr;
    ISVCEncoder *enc;
    uint8_t *i420;
    uint32_t w;
    uint32_t h;
    uint32_t crf;
    uint32_t kbps;
    int64_t pts;
} PeekH264Open;

static void openh264_close(PeekH264Open *s) {
    if (!s) return;
    if (s->enc) {
        (*s->enc)->Uninitialize(s->enc);
        g_openh264.destroy(s->enc);
    }
    free(s->i420);
    free(s);
}

static uint64_t openh264_open(uint32_t w, uint32_t h, uint32_t crf, uint32_t kbps) {
    if (!load_openh264()) return 0;
    PeekH264Open *s = (PeekH264Open *)calloc(1, sizeof(PeekH264Open));
    if (!s) return 0;
    s->hdr.kind = H264_KIND_OPENH264;

    if (g_openh264.create(&s->enc) != 0 || !s->enc) {
        free(s);
        return 0;
    }

    int quiet = WELS_LOG_QUIET;
    (*s->enc)->SetOption(s->enc, ENCODER_OPTION_TRACE_LEVEL, &quiet);

    SEncParamExt param;
    memset(&param, 0, sizeof(param));
    (*s->enc)->GetDefaultParams(s->enc, &param);

    uint32_t target = kbps > 0 ? kbps : 4000u;
    int target_bps = (int)(target * 1000u);
    int min_qp = (int)crf - 4;
    if (min_qp < 12) min_qp = 12;
    if (min_qp > 44) min_qp = 44;
    int max_qp = (int)crf + 10;
    if (max_qp < 22) max_qp = 22;
    if (max_qp > 51) max_qp = 51;

    param.iUsageType = CAMERA_VIDEO_REAL_TIME;
    param.iPicWidth = (int)w;
    param.iPicHeight = (int)h;
    param.iTargetBitrate = target_bps;
    param.iMaxBitrate = target_bps;
    param.iRCMode = RC_QUALITY_MODE;
    param.fMaxFrameRate = 60.0f;
    param.iTemporalLayerNum = 1;
    param.iSpatialLayerNum = 1;
    param.iComplexityMode = LOW_COMPLEXITY;
    param.uiIntraPeriod = 0;
    param.iNumRefFrame = 1;
    param.eSpsPpsIdStrategy = CONSTANT_ID;
    param.bPrefixNalAddingCtrl = false;
    param.bEnableSSEI = false;
    param.iEntropyCodingModeFlag = 0; // CAVLC (Constrained Baseline)
    param.bEnableFrameSkip = false;
    param.iMinQp = min_qp;
    param.iMaxQp = max_qp;
    param.iMultipleThreadIdc = ((uint64_t)w * h >= 640u * 360u) ? 4 : 2;
    param.bEnableDenoise = false;
    param.bEnableBackgroundDetection = false;
    param.bEnableAdaptiveQuant = false;
    param.bEnableSceneChangeDetect = false;

    param.sSpatialLayers[0].iVideoWidth = (int)w;
    param.sSpatialLayers[0].iVideoHeight = (int)h;
    param.sSpatialLayers[0].fFrameRate = 60.0f;
    param.sSpatialLayers[0].iSpatialBitrate = target_bps;
    param.sSpatialLayers[0].iMaxSpatialBitrate = target_bps;
    param.sSpatialLayers[0].uiProfileIdc = PRO_BASELINE;
    param.sSpatialLayers[0].sSliceArgument.uiSliceMode = SM_SINGLE_SLICE;

    if ((*s->enc)->InitializeExt(s->enc, &param) != 0) {
        g_openh264.destroy(s->enc);
        s->enc = NULL;
        free(s);
        return 0;
    }

    size_t y_sz = (size_t)w * (size_t)h;
    size_t uv_sz = (size_t)(w >> 1) * (size_t)(h >> 1);
    s->i420 = (uint8_t *)malloc(y_sz + uv_sz * 2u);
    if (!s->i420) {
        openh264_close(s);
        return 0;
    }

    s->w = w;
    s->h = h;
    s->crf = crf;
    s->kbps = target;
    s->pts = 0;
    return (uint64_t)(uintptr_t)s;
}

static int64_t openh264_encode(
    PeekH264Open *s,
    const uint8_t *px,
    size_t px_len,
    uint64_t base,
    uint32_t stride,
    uint32_t swap_rb,
    uint32_t crf,
    uint32_t kbps,
    uint32_t force_kf,
    uint8_t *out,
    size_t out_cap
) {
    (void)crf;
    if (stride < s->w * 4u) return -1;
    uint64_t need = base + (uint64_t)(s->h - 1u) * (uint64_t)stride + (uint64_t)s->w * 4u;
    if (need > px_len) return -1;

    if (kbps > 0) {
        uint32_t diff = kbps > s->kbps ? (kbps - s->kbps) : (s->kbps - kbps);
        if (diff * 5u >= s->kbps) {
            SBitrateInfo bi;
            bi.iLayer = SPATIAL_LAYER_0;
            bi.iBitrate = (int)(kbps * 1000u);
            (*s->enc)->SetOption(s->enc, ENCODER_OPTION_BITRATE, &bi);
            (*s->enc)->SetOption(s->enc, ENCODER_OPTION_MAX_BITRATE, &bi);
            s->kbps = kbps;
        }
    }

    size_t y_sz = (size_t)s->w * (size_t)s->h;
    size_t uv_sz = (size_t)(s->w >> 1) * (size_t)(s->h >> 1);
    uint8_t *y_p = s->i420;
    uint8_t *u_p = y_p + y_sz;
    uint8_t *v_p = u_p + uv_sz;

    convert_to_i420_planes(
        px + base, s->w, s->h, stride, swap_rb,
        y_p, (int)s->w,
        u_p, (int)(s->w >> 1),
        v_p, (int)(s->w >> 1)
    );

    if (force_kf || s->pts == 0) {
        (*s->enc)->ForceIntraFrame(s->enc, true);
    }

    SSourcePicture pic;
    memset(&pic, 0, sizeof(pic));
    pic.iColorFormat = videoFormatI420;
    pic.iPicWidth = (int)s->w;
    pic.iPicHeight = (int)s->h;
    pic.iStride[0] = (int)s->w;
    pic.iStride[1] = (int)(s->w >> 1);
    pic.iStride[2] = (int)(s->w >> 1);
    pic.pData[0] = y_p;
    pic.pData[1] = u_p;
    pic.pData[2] = v_p;
    pic.uiTimeStamp = s->pts * 16;
    s->pts++;

    SFrameBSInfo info;
    memset(&info, 0, sizeof(info));
    if ((*s->enc)->EncodeFrame(s->enc, &pic, &info) != 0) return -1;
    if (info.eFrameType == videoFrameTypeSkip || info.iLayerNum <= 0) return -1;

    size_t total = 0;
    for (int l = 0; l < info.iLayerNum; l++) {
        const SLayerBSInfo *layer = &info.sLayerInfo[l];
        size_t layer_sz = 0;
        for (int n = 0; n < layer->iNalCount; n++) {
            if (layer->pNalLengthInByte[n] > 0) {
                layer_sz += (size_t)layer->pNalLengthInByte[n];
            }
        }
        if (layer_sz == 0) continue;
        if (total + layer_sz > out_cap) return -1;
        memcpy(out + total, layer->pBsBuf, layer_sz);
        total += layer_sz;
    }
    if (total == 0) return -1;
    int64_t kf = (info.eFrameType == videoFrameTypeIDR) ? 1 : 0;
    return ((int64_t)total << 1) | kf;
}

// ---- Public H.264 entry points (try VA-API hardware first, then OpenH264 BSD) ----

uint64_t peek_h264_open(uint32_t w, uint32_t h, uint32_t crf, uint32_t kbps) {
    if (w < 16 || h < 16 || (w & 1) || (h & 1)) return 0;
    uint64_t hw = vaapi_h264_open(w, h, crf, kbps);
    if (hw) return hw;
    return openh264_open(w, h, crf, kbps);
}

int64_t peek_h264_encode(
    uint64_t handle,
    const uint8_t *px,
    size_t px_len,
    uint64_t base,
    uint32_t stride,
    uint32_t swap_rb,
    uint32_t crf,
    uint32_t kbps,
    uint32_t force_kf,
    uint8_t *out,
    size_t out_cap
) {
    if (!handle || !px || !out) return -1;
    PeekH264Header *hdr = (PeekH264Header *)(uintptr_t)handle;
    if (hdr->kind == H264_KIND_VAAPI) {
        return vaapi_h264_encode((PeekH264Vaapi *)hdr, px, px_len, base, stride, swap_rb, crf, kbps, force_kf, out, out_cap);
    }
    if (hdr->kind == H264_KIND_OPENH264) {
        return openh264_encode((PeekH264Open *)hdr, px, px_len, base, stride, swap_rb, crf, kbps, force_kf, out, out_cap);
    }
    return -1;
}

void peek_h264_close(uint64_t handle) {
    if (!handle) return;
    PeekH264Header *hdr = (PeekH264Header *)(uintptr_t)handle;
    if (hdr->kind == H264_KIND_VAAPI) {
        vaapi_h264_close((PeekH264Vaapi *)hdr);
    } else if (hdr->kind == H264_KIND_OPENH264) {
        openh264_close((PeekH264Open *)hdr);
    }
}

#endif // !_WIN32
