// Thin C shims for Linux/Windows:
// - signalfd & peer/local IP lookup
// - Optional codec libraries loaded lazily at runtime via dlopen (Linux) so the
//   binary has zero hard codec .so dependencies and zero GPL code:
//   * libavcodec + libavutil h264_vaapi (hardware VA-API H.264 Constrained Baseline)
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
#include <time.h>

// Headers are used only for ABI constants and struct layouts; all functions are
// resolved dynamically via dlopen/dlsym so none of these libraries are linked.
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

// ---- Shared BT.601 studio-swing BGRX/RGBX -> NV12 converter ----

static inline uint8_t clamp_u8(int v) {
    return (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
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

#ifdef _WIN32
#include "win_video.h"
#else
// ---- Hardware VA-API H.264 via dlopen libavcodec + libavutil ----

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
    AVCodecContext *ctx;
    AVBufferRef *hw_frames_ctx;
    AVFrame *sw_frame;
    AVFrame *hw_frame;
    AVPacket *pkt;
    uint32_t w;
    uint32_t h;
    uint32_t crf;
    uint32_t kbps;       // what ctx was opened for
    uint32_t fps;
    int guessed;         // fps is VAAPI_FIRST_FPS, not yet measured
    uint64_t opened_ms;
    uint64_t start_ms;   // of pts
    uint64_t last_ms;    // previous frame
    uint32_t span_ms;    // frames and time since the rate was last looked at
    uint32_t span_frames;
    int64_t pts;
} PeekH264Vaapi;

// libavcodec hands the driver a bitrate and a frame rate once, when it opens.
// It ignores both later changes to ctx->bit_rate and the time stamps, so the
// driver spends bitrate / framerate on each frame whatever the clock says: an
// encoder opened for 60 fps gives a 30 fps video half its bitrate. Measure the
// rate, and open the encoder again when its bits per frame are well off. That
// costs a key frame, so raising them waits for the last one to pay off.
#define VAAPI_FIRST_FPS 30u
#define VAAPI_MIN_FPS 20u  // below this a frame would grow too large to be prompt
#define VAAPI_MAX_FPS 60u
#define VAAPI_PAUSE_MS 250u // a longer gap is a pause, not a frame rate
#define VAAPI_RAISE_MS 4000u

static uint64_t monotonic_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000u + (uint64_t)t.tv_nsec / 1000000u;
}

// Count a frame at now_ms. The frame rate to open the encoder again with, or 0.
static uint32_t vaapi_retune(PeekH264Vaapi *s, uint32_t kbps, uint64_t now_ms) {
    uint64_t gap = now_ms - s->last_ms;
    int first = s->last_ms == 0;
    s->last_ms = now_ms;
    if (first) s->opened_ms = now_ms;
    if (first || gap > VAAPI_PAUSE_MS) return 0;
    s->span_ms += (uint32_t)gap;
    s->span_frames++;
    if (s->span_ms < (s->guessed ? 500u : 1000u)) return 0;
    uint32_t fps = (s->span_frames * 1000u + s->span_ms / 2u) / s->span_ms;
    if (fps < VAAPI_MIN_FPS) fps = VAAPI_MIN_FPS;
    if (fps > VAAPI_MAX_FPS) fps = VAAPI_MAX_FPS;
    int guessed = s->guessed;
    s->span_ms = s->span_frames = 0;
    s->guessed = 0;
    // Bits per frame, kbps / fps, compared without dividing.
    uint64_t want = (uint64_t)kbps * s->fps, have = (uint64_t)s->kbps * fps;
    if (want * 5u <= have * 4u) return fps;
    if (want * 5u >= have * 6u && (guessed || now_ms - s->opened_ms >= VAAPI_RAISE_MS)) return fps;
    return 0;
}

static void vaapi_h264_close(PeekH264Vaapi *s) {
    if (!s) return;
    if (s->pkt) g_vaapi.packet_free(&s->pkt);
    if (s->hw_frame) g_vaapi.frame_free(&s->hw_frame);
    if (s->sw_frame) g_vaapi.frame_free(&s->sw_frame);
    if (s->ctx) g_vaapi.free_context(&s->ctx);
    if (s->hw_frames_ctx) g_vaapi.buffer_unref(&s->hw_frames_ctx);
    free(s);
}

// Open a codec context for this rate, replacing the one in use. That one stays
// if the new one does not open. The next frame is a key frame.
static int vaapi_h264_start(PeekH264Vaapi *s, uint32_t kbps, uint32_t fps) {
    AVCodecContext *ctx = g_vaapi.alloc_context3(g_vaapi.codec);
    if (!ctx) return 0;
    ctx->width = (int)s->w;
    ctx->height = (int)s->h;
    ctx->time_base.num = 1;
    ctx->time_base.den = 1000;
    ctx->framerate.num = (int)fps; // never unset: 1 / time_base would be used
    ctx->framerate.den = 1;
    ctx->pix_fmt = AV_PIX_FMT_VAAPI;
    ctx->max_b_frames = 0;
    ctx->gop_size = 60000;
    ctx->bit_rate = (int64_t)kbps * 1000;
    ctx->rc_max_rate = (int64_t)kbps * 1000;
    ctx->rc_buffer_size = (int)(kbps > 400u ? (kbps * 500u) : 200000u);
    ctx->flags &= ~AV_CODEC_FLAG_GLOBAL_HEADER;
    ctx->hw_frames_ctx = g_vaapi.buffer_ref(s->hw_frames_ctx);
    if (!ctx->hw_frames_ctx) { g_vaapi.free_context(&ctx); return 0; }

    g_vaapi.opt_set(ctx->priv_data, "profile", "constrained_baseline", 0);
    g_vaapi.opt_set(ctx->priv_data, "coder", "cavlc", 0);
    g_vaapi.opt_set(ctx->priv_data, "rc_mode", "VBR", 0);
    g_vaapi.opt_set_int(ctx->priv_data, "async_depth", 1, 0);
    g_vaapi.opt_set_int(ctx->priv_data, "idr_interval", 0, 0);
    g_vaapi.opt_set_int(ctx->priv_data, "aud", 0, 0);
    g_vaapi.opt_set_int(ctx->priv_data, "sei", 0, 0);

    if (g_vaapi.open2(ctx, g_vaapi.codec, NULL) < 0) { g_vaapi.free_context(&ctx); return 0; }
    if (s->ctx) g_vaapi.free_context(&s->ctx);
    s->ctx = ctx;
    s->kbps = kbps;
    s->fps = fps;
    s->pts = -1;
    return 1;
}

static uint64_t vaapi_h264_open(uint32_t w, uint32_t h, uint32_t crf, uint32_t kbps) {
    if (!load_vaapi()) return 0;
    PeekH264Vaapi *s = (PeekH264Vaapi *)calloc(1, sizeof(PeekH264Vaapi));
    if (!s) return 0;
    s->w = w;
    s->h = h;
    s->crf = crf;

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

    uint32_t target = kbps > 0 ? kbps : 4000u;
    if (!vaapi_h264_start(s, target, VAAPI_FIRST_FPS)) { vaapi_h264_close(s); return 0; }
    s->guessed = 1;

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

    uint64_t now_ms = monotonic_ms();
    if (kbps == 0) kbps = s->kbps;
    uint32_t fps = vaapi_retune(s, kbps, now_ms);
    if (fps) {
        vaapi_h264_start(s, kbps, fps);
        s->opened_ms = now_ms; // even if it failed, so that it is not tried every second
    }

    convert_to_nv12_planes(
        px + base, s->w, s->h, stride, swap_rb,
        s->sw_frame->data[0], s->sw_frame->linesize[0],
        s->sw_frame->data[1], s->sw_frame->linesize[1]
    );

    g_vaapi.frame_unref(s->hw_frame);
    if (g_vaapi.hwframe_get_buffer(s->hw_frames_ctx, s->hw_frame, 0) < 0) return -1;
    if (g_vaapi.hwframe_transfer_data(s->hw_frame, s->sw_frame, 0) < 0) return -1;

    // Real time, but never the same twice.
    int first = s->pts < 0;
    if (first) s->start_ms = now_ms;
    int64_t pts = (int64_t)(now_ms - s->start_ms);
    s->pts = pts > s->pts ? pts : s->pts + 1;
    s->hw_frame->pts = s->pts;
    s->hw_frame->pict_type = (force_kf || first) ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;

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

// ---- Public H.264 entry points. Without VA-API, h264_enc.blood encodes instead. ----

uint64_t peek_h264_open(uint32_t w, uint32_t h, uint32_t crf, uint32_t kbps) {
    if (w < 16 || h < 16 || (w & 1) || (h & 1)) return 0;
    return vaapi_h264_open(w, h, crf, kbps);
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
    return vaapi_h264_encode((PeekH264Vaapi *)(uintptr_t)handle, px, px_len, base, stride, swap_rb, crf, kbps, force_kf, out, out_cap);
}

void peek_h264_close(uint64_t handle) {
    vaapi_h264_close((PeekH264Vaapi *)(uintptr_t)handle);
}

#endif // !_WIN32
