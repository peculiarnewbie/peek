// VA-API H.264 spends its bitrate at the frame rate the video really has.
// From experiments/blood-host on Linux, about 40 seconds in real time:
// cc -O2 tests/vaapi_rate.c -o /tmp/vaapi_rate && /tmp/vaapi_rate
// The policy checks always run. The rest needs a VA-API encoder.
#undef NDEBUG
#include "../c/codecs.c"
#include <assert.h>
#include <stdio.h>

// Frames at `fps` for `ms`. How often the encoder opened again.
static int play(PeekH264Vaapi *s, uint64_t *now, uint32_t kbps, uint32_t fps, uint32_t ms) {
    int opens = 0;
    for (uint32_t i = 0; i < ms * fps / 1000u; i++) {
        uint32_t got = vaapi_retune(s, kbps, *now + (uint64_t)i * 1000u / fps);
        if (got) {
            s->kbps = kbps;
            s->fps = got;
            s->opened_ms = *now + (uint64_t)i * 1000u / fps;
            opens++;
        }
    }
    *now += ms;
    return opens;
}

static void policy(void) {
    // A window across a change measures in between, so that can take two.
    PeekH264Vaapi s = { .kbps = 3000, .fps = VAAPI_FIRST_FPS, .guessed = 1 };
    uint64_t now = 1000;
    assert(play(&s, &now, 3000, 30, 10000) == 0);
    assert(play(&s, &now, 3000, 60, 10000) <= 2 && s.fps >= 58); // spending double
    assert(play(&s, &now, 3000, 24, 10000) <= 2 && s.fps <= 25); // starved
    now += 5000; // a pause is not a frame rate
    assert(play(&s, &now, 3000, 24, 3000) == 0);
    assert(play(&s, &now, 3300, 24, 3000) == 0); // too little to pay a key frame for
    assert(play(&s, &now, 1000, 24, 2100) == 1 && s.kbps == 1000); // the link got slow
    assert(play(&s, &now, 3000, 24, 2000) == 0); // raising waits
    assert(play(&s, &now, 3000, 24, 4000) == 1 && s.kbps == 3000);
    assert(play(&s, &now, 3000, 5, 8000) <= 1 && s.fps == VAAPI_MIN_FPS);
    puts("policy passed");
}

enum { W = 960, H = 540, SIDE = 2048 };
static uint8_t px[W * H * 4], out[W * H + 65536], noise[SIDE * SIDE];

// kbit/s over the last 3 of `seconds`.
static double encode(uint64_t handle, uint32_t fps, uint32_t kbps, uint32_t seconds, int *keys) {
    uint64_t start = monotonic_ms(), bytes = 0, slowest = 0;
    *keys = 0;
    for (uint32_t i = 0; i < fps * seconds; i++) {
        uint64_t due = start + (uint64_t)i * 1000u / fps, now = monotonic_ms();
        if (due > now) usleep((useconds_t)(due - now) * 1000u);
        for (uint32_t y = 0; y < H; y++) for (uint32_t x = 0; x < W; x++) {
            uint8_t v = noise[(y + i * 3 + x / 64 * i % 7) % SIDE * SIDE + (x + i * 5) % SIDE];
            memset(px + (y * W + x) * 4, v, 4);
        }
        now = monotonic_ms();
        int64_t n = peek_h264_encode(handle, px, sizeof(px), 0, W * 4, 0, 30, kbps, 0, out, sizeof(out));
        now = monotonic_ms() - now;
        if (now > slowest) slowest = now;
        assert(n > 0);
        *keys += n & 1;
        if (i >= fps * (seconds - 3)) bytes += (uint64_t)n >> 1;
    }
    double rate = (double)bytes * 8.0 / 3000.0;
    printf("%u fps, %u kbit/s: %.0f kbit/s, %d key frames, slowest encode %llu ms\n",
           fps, kbps, rate, *keys, (unsigned long long)slowest);
    return rate;
}

int main(void) {
    policy();
    srand(1);
    for (int i = 0; i < SIDE * SIDE; i++) noise[i] = (uint8_t)rand();
    for (int k = 0; k < 2; k++) for (int i = 1; i < SIDE * SIDE - 1; i++)
        noise[i] = (uint8_t)((noise[i - 1] + noise[i] * 2 + noise[i + 1]) / 4);
    int keys;
    for (int i = 0; i < 3; i++) {
        uint32_t fps = (uint32_t[]){24, 30, 60}[i];
        uint64_t h = peek_h264_open(W, H, 30, 3000);
        if (!h || ((PeekH264Header *)(uintptr_t)h)->kind != H264_KIND_VAAPI) {
            puts("no VA-API encoder: bitrate not measured");
            return 0;
        }
        double rate = encode(h, fps, 3000, 7, &keys);
        assert(rate > 2500 && rate < 3500 && keys <= 2);
        if (fps == 30) {
            rate = encode(h, fps, 1000, 6, &keys);
            assert(rate > 800 && rate < 1200 && keys == 1);
            rate = encode(h, fps, 3000, 8, &keys);
            assert(rate > 2500 && rate < 3500 && keys == 1);
        }
        peek_h264_close(h);
    }
    puts("bitrate passed");
}
