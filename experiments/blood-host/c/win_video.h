// H.264 by Media Foundation. Included by codecs.c after the colour converters.

// One owner thread per stream. Opening and closing never borrow frame memory,
// so resize/disconnect can retire a stream even during driver initialization.
typedef struct {
    HANDLE wake, done;
    bool close, opened;
    uint32_t w, h, quality, kbps;

    // Borrowed only between wake and done for an encode command.
    const uint8_t *px;
    size_t len;
    uint32_t stride, swap, key;
    uint8_t *out;
    size_t cap;
    int64_t result;
} Video;

#include "win_h264.h"

// Closing returns at once, while the thread may still be starting a driver. A
// viewer that keeps changing its settings must not pile those up, so this many
// may exist at a time. Beyond it a stream does not open: ordinary tiles go.
#define VIDEO_WORKERS 16
static volatile LONG video_workers;

static void video_free(Video *v) {
    if (v->wake) CloseHandle(v->wake);
    if (v->done) CloseHandle(v->done);
    free(v);
}

static DWORD WINAPI video_worker(void *arg) {
    Video *v = arg;
    H264 avc = {0};
    v->opened = h264_open(&avc, v);
    SetEvent(v->done);
    while (WaitForSingleObject(v->wake, INFINITE) == WAIT_OBJECT_0 && !v->close) {
        v->result = h264_encode(&avc, v);
        SetEvent(v->done);
    }
    h264_close(&avc);
    video_free(v);
    InterlockedDecrement(&video_workers);
    return 0;
}

uint64_t peek_h264_open(uint32_t w, uint32_t h, uint32_t crf, uint32_t kbps) {
    if (w < 16 || h < 16 || w > 8192 || h > 8192 || (w | h) & 1) return 0;
    if (InterlockedIncrement(&video_workers) > VIDEO_WORKERS) {
        InterlockedDecrement(&video_workers);
        return 0;
    }
    Video *v = calloc(1, sizeof(*v));
    if (!v) {
        InterlockedDecrement(&video_workers);
        return 0;
    }
    v->w = w;
    v->h = h;
    v->quality = crf;
    v->kbps = kbps;
    v->wake = CreateEventW(NULL, FALSE, FALSE, NULL);
    v->done = CreateEventW(NULL, FALSE, FALSE, NULL);
    HANDLE t = v->wake && v->done ? CreateThread(NULL, 0, video_worker, v, 0, NULL) : NULL;
    if (!t) {
        video_free(v);
        InterlockedDecrement(&video_workers);
        return 0;
    }
    CloseHandle(t);
    return (uintptr_t)v;
}

int32_t peek_win_video_ready(uint64_t handle, uint32_t wait) {
    Video *v = (Video *)(uintptr_t)handle;
    DWORD status = WaitForSingleObject(v->done, wait ? 5000 : 0);
    if (status == WAIT_TIMEOUT) return 0;
    return status == WAIT_OBJECT_0 && v->opened ? 1 : -1;
}

int64_t peek_h264_encode(uint64_t handle, const uint8_t *px, size_t len, uint64_t base,
                         uint32_t stride, uint32_t swap, uint32_t crf, uint32_t kbps,
                         uint32_t key, uint8_t *out, size_t cap) {
    Video *v = (Video *)(uintptr_t)handle;
    if (!v || !px || !out || base > len || stride < v->w * 4u ||
        (uint64_t)(v->h - 1) * stride + v->w * 4u > len - base) return -1;
    v->px = px + base;
    v->len = len - base;
    v->stride = stride;
    v->swap = swap;
    v->quality = crf;
    v->kbps = kbps;
    v->key = key;
    v->out = out;
    v->cap = cap;
    SetEvent(v->wake);
    WaitForSingleObject(v->done, INFINITE);
    return v->result;
}

void peek_h264_close(uint64_t handle) {
    Video *v = (Video *)(uintptr_t)handle;
    if (v) {
        v->close = true;
        SetEvent(v->wake);
    }
}
