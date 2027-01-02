// Desktop audio loopback capture + Opus encoding (48 kHz stereo, 20 ms frames).
//
// Linux: dynamically loads libpulse-simple.so.0 (works on both PipeWire via
// pipewire-pulse and PulseAudio) and libopus.so.0 via dlopen — zero hard .so
// dependencies, zero GPL code. Captures "@DEFAULT_MONITOR@" on a background
// pthread and writes [u16 LE len][opus packet] to a non-blocking pipe polled by
// the main event loop.
//
// Windows: WASAPI shared-mode loopback on the default render endpoint with
// AUTOCONVERTPCM to 48 kHz stereo s16le, Opus-encoded via static libopus
// (PEEK_HAVE_OPUS) or dynamic opus.dll / libopus-0.dll into a ring buffer.
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>

#define PEEK_AUDIO_RATE       48000
#define PEEK_AUDIO_CHANNELS   2
#define PEEK_AUDIO_FRAME_MS   20
#define PEEK_AUDIO_SAMPLES    (PEEK_AUDIO_RATE * PEEK_AUDIO_FRAME_MS / 1000) // 960
#define PEEK_AUDIO_PCM_BYTES  (PEEK_AUDIO_SAMPLES * PEEK_AUDIO_CHANNELS * 2) // 3840
#define PEEK_AUDIO_MAX_PACKET 1276

// Opus ABI constants (BSD-3-Clause, RFC 6716)
#define PEEK_OPUS_APPLICATION_AUDIO  2049
#define PEEK_OPUS_SET_BITRATE        4002
#define PEEK_OPUS_SET_COMPLEXITY     4010

typedef struct OpusEncoder OpusEncoder;
typedef OpusEncoder *(*fn_opus_create)(int32_t fs, int ch, int app, int *err);
typedef int (*fn_opus_ctl)(OpusEncoder *st, int req, ...);
typedef int32_t (*fn_opus_encode)(OpusEncoder *st, const int16_t *pcm, int frame_size,
                                  unsigned char *data, int32_t max_bytes);
typedef void (*fn_opus_destroy)(OpusEncoder *st);

#ifdef _WIN32

#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <objbase.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <wtsapi32.h>
#include <stdio.h>

#ifdef PEEK_HAVE_OPUS
extern OpusEncoder *opus_encoder_create(int32_t fs, int ch, int app, int *err);
extern int opus_encoder_ctl(OpusEncoder *st, int req, ...);
extern int32_t opus_encode(OpusEncoder *st, const int16_t *pcm, int frame_size,
                           unsigned char *data, int32_t max_bytes);
extern void opus_encoder_destroy(OpusEncoder *st);
#endif

static struct {
    int tried;
    int ok;
    fn_opus_create create;
    fn_opus_ctl ctl;
    fn_opus_encode encode;
    fn_opus_destroy destroy;
} g_opus;

static int load_opus(void) {
    if (g_opus.tried) return g_opus.ok;
    g_opus.tried = 1;
#ifdef PEEK_HAVE_OPUS
    g_opus.create = opus_encoder_create;
    g_opus.ctl = opus_encoder_ctl;
    g_opus.encode = opus_encode;
    g_opus.destroy = opus_encoder_destroy;
    g_opus.ok = 1;
    return 1;
#else
    const char *names[] = { "opus.dll", "libopus-0.dll", "libopus.dll", NULL };
    for (int i = 0; names[i]; i++) {
        HMODULE h = LoadLibraryA(names[i]);
        if (!h) continue;
        g_opus.create = (fn_opus_create)(void *)GetProcAddress(h, "opus_encoder_create");
        g_opus.ctl = (fn_opus_ctl)(void *)GetProcAddress(h, "opus_encoder_ctl");
        g_opus.encode = (fn_opus_encode)(void *)GetProcAddress(h, "opus_encode");
        g_opus.destroy = (fn_opus_destroy)(void *)GetProcAddress(h, "opus_encoder_destroy");
        if (g_opus.create && g_opus.ctl && g_opus.encode && g_opus.destroy) {
            g_opus.ok = 1;
            return 1;
        }
        FreeLibrary(h);
    }
    return 0;
#endif
}

// Local copies of standard WASAPI GUIDs so no extra uuid libs are required.
static const GUID PEEK_CLSID_MMDeviceEnumerator =
    { 0xbcde0395, 0xe52f, 0x467c, { 0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e } };
static const GUID PEEK_IID_IMMDeviceEnumerator =
    { 0xa95664d2, 0x9614, 0x4f35, { 0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6 } };
static const GUID PEEK_IID_IAudioClient =
    { 0x1cb9ad4c, 0xdbfa, 0x4c32, { 0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2 } };
static const GUID PEEK_IID_IAudioCaptureClient =
    { 0xc8adbd64, 0xe71e, 0x48a0, { 0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17 } };

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000
#endif

#define WIN_RING_SLOTS 16

typedef struct {
    CRITICAL_SECTION lock;
    HANDLE thread;
    volatile LONG stop;
    volatile LONG failed;
    uint8_t packets[WIN_RING_SLOTS][PEEK_AUDIO_MAX_PACKET];
    uint16_t lengths[WIN_RING_SLOTS];
    uint32_t head;
    uint32_t tail;
} PeekWinAudio;

static void win_ring_push(PeekWinAudio *a, const uint8_t *data, uint16_t len) {
    EnterCriticalSection(&a->lock);
    if (a->tail - a->head >= WIN_RING_SLOTS) {
        a->head++; // drop oldest to keep latency bounded
    }
    uint32_t slot = a->tail % WIN_RING_SLOTS;
    memcpy(a->packets[slot], data, len);
    a->lengths[slot] = len;
    a->tail++;
    LeaveCriticalSection(&a->lock);
}

static void win_audio_log(const char *msg) {
    HANDLE h = GetStdHandle(STD_ERROR_HANDLE);
    if (!h || h == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(h, msg, (DWORD)strlen(msg), &written, NULL);
}

static DWORD WINAPI win_audio_thread(LPVOID arg) {
    PeekWinAudio *a = (PeekWinAudio *)arg;
    // When running as the Windows SYSTEM service screen child in Session 1,
    // impersonate the active console user so WASAPI resolves their default
    // audio playback endpoint instead of LocalSystem's.
    HANDLE user_tok = NULL;
    int impersonated = 0;
    DWORD wts_err = 0;
    DWORD sid = WTSGetActiveConsoleSessionId();
    if (sid != 0xFFFFFFFFu) {
        if (WTSQueryUserToken(sid, &user_tok)) {
            if (ImpersonateLoggedOnUser(user_tok)) impersonated = 1;
            else wts_err = GetLastError();
        } else {
            wts_err = GetLastError();
        }
    }

    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    int com_init = SUCCEEDED(hr);
    // Allow COM/RPC calls (e.g. to Audiosrv) to use the impersonated console user token.
    (void)CoInitializeSecurity(NULL, -1, NULL, NULL,
                               RPC_C_AUTHN_LEVEL_DEFAULT,
                               RPC_C_IMP_LEVEL_IMPERSONATE,
                               NULL, EOAC_DYNAMIC_CLOAKING, NULL);

    int oerr = 0;
    OpusEncoder *enc = g_opus.create(PEEK_AUDIO_RATE, PEEK_AUDIO_CHANNELS,
                                     PEEK_OPUS_APPLICATION_AUDIO, &oerr);
    if (!enc || oerr != 0) {
        InterlockedExchange(&a->failed, 1);
        if (com_init) CoUninitialize();
        if (impersonated) RevertToSelf();
        if (user_tok) CloseHandle(user_tok);
        return 0;
    }
    g_opus.ctl(enc, PEEK_OPUS_SET_BITRATE, 96000);
    g_opus.ctl(enc, PEEK_OPUS_SET_COMPLEXITY, 5);

    IMMDeviceEnumerator *enumerator = NULL;
    IMMDevice *device = NULL;
    IAudioClient *client = NULL;
    IAudioCaptureClient *capture = NULL;

    const char *step = "ok";
    hr = CoCreateInstance(&PEEK_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL,
                          &PEEK_IID_IMMDeviceEnumerator, (void **)&enumerator);
    if (FAILED(hr)) step = "CoCreateInstance";
    if (SUCCEEDED(hr) && enumerator) {
        hr = IMMDeviceEnumerator_GetDefaultAudioEndpoint(enumerator, eRender, eConsole, &device);
        if (FAILED(hr)) step = "GetDefaultAudioEndpoint";
    }
    if (SUCCEEDED(hr) && device) {
        hr = IMMDevice_Activate(device, &PEEK_IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&client);
        if (FAILED(hr)) step = "Activate";
    }

    WAVEFORMATEX wfx;
    memset(&wfx, 0, sizeof(wfx));
    wfx.wFormatTag = WAVE_FORMAT_PCM;
    wfx.nChannels = PEEK_AUDIO_CHANNELS;
    wfx.nSamplesPerSec = PEEK_AUDIO_RATE;
    wfx.wBitsPerSample = 16;
    wfx.nBlockAlign = wfx.nChannels * (wfx.wBitsPerSample / 8);
    wfx.nAvgBytesPerSec = wfx.nSamplesPerSec * wfx.nBlockAlign;

    DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK |
                  AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                  AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    // 60 ms shared buffer
    if (SUCCEEDED(hr) && client) {
        hr = IAudioClient_Initialize(client, AUDCLNT_SHAREMODE_SHARED, flags,
                                     600000, 0, &wfx, NULL);
        if (FAILED(hr)) step = "Initialize";
    }
    if (SUCCEEDED(hr) && client) {
        hr = IAudioClient_GetService(client, &PEEK_IID_IAudioCaptureClient, (void **)&capture);
        if (FAILED(hr)) step = "GetService";
    }
    if (SUCCEEDED(hr) && client) {
        hr = IAudioClient_Start(client);
        if (FAILED(hr)) step = "Start";
    }

    if (FAILED(hr) || !capture) {
        char msg[256];
        snprintf(msg, sizeof(msg), "audio: wasapi %s failed (hr=0x%08lx imp=%d wts_err=%lu)\n",
                 step, (unsigned long)hr, impersonated, (unsigned long)wts_err);
        win_audio_log(msg);
        InterlockedExchange(&a->failed, 1);
    } else {
        int16_t accum[PEEK_AUDIO_SAMPLES * PEEK_AUDIO_CHANNELS];
        uint32_t have = 0; // frames in accum
        uint8_t out[PEEK_AUDIO_MAX_PACKET];

        while (!InterlockedCompareExchange(&a->stop, 0, 0)) {
            UINT32 avail = 0;
            hr = IAudioCaptureClient_GetNextPacketSize(capture, &avail);
            if (FAILED(hr)) { InterlockedExchange(&a->failed, 1); break; }
            if (avail == 0) { Sleep(5); continue; }

            while (avail > 0 && !InterlockedCompareExchange(&a->stop, 0, 0)) {
                BYTE *data = NULL;
                UINT32 frames = 0;
                DWORD bflags = 0;
                hr = IAudioCaptureClient_GetBuffer(capture, &data, &frames, &bflags, NULL, NULL);
                if (FAILED(hr)) { InterlockedExchange(&a->failed, 1); break; }

                int silent = (bflags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || !data;
                UINT32 off = 0;
                while (off < frames) {
                    UINT32 take = PEEK_AUDIO_SAMPLES - have;
                    if (take > frames - off) take = frames - off;
                    if (silent) {
                        memset(accum + have * PEEK_AUDIO_CHANNELS, 0,
                               take * PEEK_AUDIO_CHANNELS * sizeof(int16_t));
                    } else {
                        memcpy(accum + have * PEEK_AUDIO_CHANNELS,
                               data + off * PEEK_AUDIO_CHANNELS * sizeof(int16_t),
                               take * PEEK_AUDIO_CHANNELS * sizeof(int16_t));
                    }
                    have += take;
                    off += take;
                    if (have == PEEK_AUDIO_SAMPLES) {
                        int32_t n = g_opus.encode(enc, accum, PEEK_AUDIO_SAMPLES,
                                                  out, PEEK_AUDIO_MAX_PACKET);
                        if (n > 0 && n <= PEEK_AUDIO_MAX_PACKET) {
                            win_ring_push(a, out, (uint16_t)n);
                        }
                        have = 0;
                    }
                }
                IAudioCaptureClient_ReleaseBuffer(capture, frames);
                hr = IAudioCaptureClient_GetNextPacketSize(capture, &avail);
                if (FAILED(hr)) { InterlockedExchange(&a->failed, 1); break; }
            }
        }
        IAudioClient_Stop(client);
    }

    if (capture) IAudioCaptureClient_Release(capture);
    if (client) IAudioClient_Release(client);
    if (device) IMMDevice_Release(device);
    if (enumerator) IMMDeviceEnumerator_Release(enumerator);
    g_opus.destroy(enc);
    if (com_init) CoUninitialize();
    if (impersonated) RevertToSelf();
    if (user_tok) CloseHandle(user_tok);
    return 0;
}

uint32_t peek_audio_available(void) {
    return load_opus() ? 1u : 0u;
}

uint64_t peek_audio_open(void) {
    if (!load_opus()) return 0;
    PeekWinAudio *a = (PeekWinAudio *)calloc(1, sizeof(PeekWinAudio));
    if (!a) return 0;
    InitializeCriticalSection(&a->lock);
    a->thread = CreateThread(NULL, 0, win_audio_thread, a, 0, NULL);
    if (!a->thread) {
        DeleteCriticalSection(&a->lock);
        free(a);
        return 0;
    }
    return (uint64_t)(uintptr_t)a;
}

int32_t peek_audio_fd(uint64_t handle) {
    (void)handle;
    return -1;
}

int32_t peek_audio_read(uint64_t handle, uint8_t *out, size_t cap) {
    if (!handle || !out) return -1;
    PeekWinAudio *a = (PeekWinAudio *)(uintptr_t)handle;
    int32_t res = 0;
    EnterCriticalSection(&a->lock);
    if (a->head < a->tail) {
        uint32_t slot = a->head % WIN_RING_SLOTS;
        uint16_t len = a->lengths[slot];
        a->head++;
        if (len <= cap) {
            memcpy(out, a->packets[slot], len);
            res = (int32_t)len;
        }
    }
    LeaveCriticalSection(&a->lock);
    if (res == 0 && InterlockedCompareExchange(&a->failed, 0, 0)) return -1;
    return res;
}

void peek_audio_close(uint64_t handle) {
    if (!handle) return;
    PeekWinAudio *a = (PeekWinAudio *)(uintptr_t)handle;
    InterlockedExchange(&a->stop, 1);
    if (a->thread) {
        WaitForSingleObject(a->thread, 2000);
        CloseHandle(a->thread);
    }
    DeleteCriticalSection(&a->lock);
    free(a);
}

#else // Linux

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <unistd.h>

// PulseAudio Simple ABI (works on PipeWire via pipewire-pulse and PulseAudio)
#define PEEK_PA_STREAM_RECORD 2
#define PEEK_PA_SAMPLE_S16LE  3

typedef struct pa_simple pa_simple;
typedef struct {
    int format;
    uint32_t rate;
    uint8_t channels;
} peek_pa_sample_spec;

typedef struct {
    uint32_t maxlength;
    uint32_t tlength;
    uint32_t prebuf;
    uint32_t minreq;
    uint32_t fragsize;
} peek_pa_buffer_attr;

typedef pa_simple *(*fn_pa_simple_new)(const char *server, const char *name, int dir,
                                       const char *dev, const char *stream_name,
                                       const peek_pa_sample_spec *ss, const void *map,
                                       const peek_pa_buffer_attr *attr, int *error);
typedef int (*fn_pa_simple_read)(pa_simple *s, void *data, size_t bytes, int *error);
typedef void (*fn_pa_simple_free)(pa_simple *s);

static struct {
    int tried;
    int ok;
    fn_opus_create opus_create;
    fn_opus_ctl opus_ctl;
    fn_opus_encode opus_encode;
    fn_opus_destroy opus_destroy;
    fn_pa_simple_new pa_new;
    fn_pa_simple_read pa_read;
    fn_pa_simple_free pa_free;
} g_audio;

static int load_linux_audio(void) {
    if (g_audio.tried) return g_audio.ok;
    g_audio.tried = 1;
    void *h_opus = dlopen("libopus.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!h_opus) h_opus = dlopen("libopus.so", RTLD_LAZY | RTLD_LOCAL);
    void *h_pa = dlopen("libpulse-simple.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!h_pa) h_pa = dlopen("libpulse-simple.so", RTLD_LAZY | RTLD_LOCAL);
    if (!h_opus || !h_pa) {
        if (h_opus) dlclose(h_opus);
        if (h_pa) dlclose(h_pa);
        return 0;
    }
    g_audio.opus_create = (fn_opus_create)dlsym(h_opus, "opus_encoder_create");
    g_audio.opus_ctl = (fn_opus_ctl)dlsym(h_opus, "opus_encoder_ctl");
    g_audio.opus_encode = (fn_opus_encode)dlsym(h_opus, "opus_encode");
    g_audio.opus_destroy = (fn_opus_destroy)dlsym(h_opus, "opus_encoder_destroy");
    g_audio.pa_new = (fn_pa_simple_new)dlsym(h_pa, "pa_simple_new");
    g_audio.pa_read = (fn_pa_simple_read)dlsym(h_pa, "pa_simple_read");
    g_audio.pa_free = (fn_pa_simple_free)dlsym(h_pa, "pa_simple_free");
    if (g_audio.opus_create && g_audio.opus_ctl && g_audio.opus_encode && g_audio.opus_destroy &&
        g_audio.pa_new && g_audio.pa_read && g_audio.pa_free) {
        g_audio.ok = 1;
    }
    return g_audio.ok;
}

typedef struct {
    pthread_t thread;
    int rfd;
    int wfd;
    atomic_int stop;
    atomic_int failed;
    pa_simple *pa;
    OpusEncoder *enc;
} PeekLinuxAudio;

static void *linux_audio_thread(void *arg) {
    PeekLinuxAudio *a = (PeekLinuxAudio *)arg;
    int16_t pcm[PEEK_AUDIO_SAMPLES * PEEK_AUDIO_CHANNELS];
    uint8_t frame[2 + PEEK_AUDIO_MAX_PACKET];

    while (!atomic_load(&a->stop)) {
        int err = 0;
        if (g_audio.pa_read(a->pa, pcm, sizeof(pcm), &err) < 0) {
            if (!atomic_load(&a->stop)) atomic_store(&a->failed, 1);
            break;
        }
        if (atomic_load(&a->stop)) break;
        int32_t n = g_audio.opus_encode(a->enc, pcm, PEEK_AUDIO_SAMPLES,
                                        frame + 2, PEEK_AUDIO_MAX_PACKET);
        if (n <= 0 || n > PEEK_AUDIO_MAX_PACKET) continue;
        frame[0] = (uint8_t)(n & 0xff);
        frame[1] = (uint8_t)((n >> 8) & 0xff);
        // Pipe write <= PIPE_BUF (4096) is atomic; drop if main loop is backed up.
        ssize_t wrote = write(a->wfd, frame, (size_t)(n + 2));
        (void)wrote;
    }
    return NULL;
}

uint32_t peek_audio_available(void) {
    return load_linux_audio() ? 1u : 0u;
}

uint64_t peek_audio_open(void) {
    if (!load_linux_audio()) return 0;
    int fds[2] = { -1, -1 };
    if (pipe2(fds, O_NONBLOCK | O_CLOEXEC) != 0) return 0;

    peek_pa_sample_spec ss = { PEEK_PA_SAMPLE_S16LE, PEEK_AUDIO_RATE, PEEK_AUDIO_CHANNELS };
    peek_pa_buffer_attr ba = {
        .maxlength = PEEK_AUDIO_PCM_BYTES * 4,
        .tlength = (uint32_t)-1,
        .prebuf = (uint32_t)-1,
        .minreq = (uint32_t)-1,
        .fragsize = PEEK_AUDIO_PCM_BYTES,
    };
    int err = 0;
    pa_simple *pa = g_audio.pa_new(NULL, "peek", PEEK_PA_STREAM_RECORD, "@DEFAULT_MONITOR@",
                                   "Desktop audio", &ss, NULL, &ba, &err);
    if (!pa) {
        close(fds[0]);
        close(fds[1]);
        return 0;
    }
    int oerr = 0;
    OpusEncoder *enc = g_audio.opus_create(PEEK_AUDIO_RATE, PEEK_AUDIO_CHANNELS,
                                           PEEK_OPUS_APPLICATION_AUDIO, &oerr);
    if (!enc || oerr != 0) {
        g_audio.pa_free(pa);
        close(fds[0]);
        close(fds[1]);
        return 0;
    }
    g_audio.opus_ctl(enc, PEEK_OPUS_SET_BITRATE, 96000);
    g_audio.opus_ctl(enc, PEEK_OPUS_SET_COMPLEXITY, 5);

    PeekLinuxAudio *a = (PeekLinuxAudio *)calloc(1, sizeof(PeekLinuxAudio));
    if (!a) {
        g_audio.opus_destroy(enc);
        g_audio.pa_free(pa);
        close(fds[0]);
        close(fds[1]);
        return 0;
    }
    a->rfd = fds[0];
    a->wfd = fds[1];
    a->pa = pa;
    a->enc = enc;
    atomic_init(&a->stop, 0);
    atomic_init(&a->failed, 0);
    if (pthread_create(&a->thread, NULL, linux_audio_thread, a) != 0) {
        g_audio.opus_destroy(enc);
        g_audio.pa_free(pa);
        close(fds[0]);
        close(fds[1]);
        free(a);
        return 0;
    }
    return (uint64_t)(uintptr_t)a;
}

int32_t peek_audio_fd(uint64_t handle) {
    if (!handle) return -1;
    PeekLinuxAudio *a = (PeekLinuxAudio *)(uintptr_t)handle;
    return a->rfd;
}

static int read_exact_nb(int fd, uint8_t *buf, size_t n) {
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, buf + got, n - got);
        if (r > 0) { got += (size_t)r; continue; }
        if (r == 0) return -1;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return got == 0 ? 0 : -1;
        return -1;
    }
    return (int)got;
}

int32_t peek_audio_read(uint64_t handle, uint8_t *out, size_t cap) {
    if (!handle || !out) return -1;
    PeekLinuxAudio *a = (PeekLinuxAudio *)(uintptr_t)handle;
    uint8_t hdr[2];
    int r = read_exact_nb(a->rfd, hdr, 2);
    if (r == 0) return atomic_load(&a->failed) ? -1 : 0;
    if (r < 0) return -1;
    uint16_t len = (uint16_t)hdr[0] | ((uint16_t)hdr[1] << 8);
    if (len == 0 || len > PEEK_AUDIO_MAX_PACKET) return -1;
    uint8_t tmp[PEEK_AUDIO_MAX_PACKET];
    uint8_t *dst = len <= cap ? out : tmp;
    if (read_exact_nb(a->rfd, dst, len) != (int)len) return -1;
    return len <= cap ? (int32_t)len : 0;
}

void peek_audio_close(uint64_t handle) {
    if (!handle) return;
    PeekLinuxAudio *a = (PeekLinuxAudio *)(uintptr_t)handle;
    atomic_store(&a->stop, 1);
    pthread_join(a->thread, NULL);
    g_audio.opus_destroy(a->enc);
    g_audio.pa_free(a->pa);
    if (a->rfd >= 0) close(a->rfd);
    if (a->wfd >= 0) close(a->wfd);
    free(a);
}

#endif
