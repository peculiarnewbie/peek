// Synthetic capture checks. No desktop, device or viewer required.
// From experiments/blood-host on Windows:
// clang -O2 tests/win_capture.c -o win_capture.exe -ld3d11 -ldxgi -luser32 -lgdi32 -lwinmm -lws2_32 -lwtsapi32 -ladvapi32 -lshell32 -lpowrprof -liphlpapi
#include "../c/win_platform.c"
#include <assert.h>

static void check_rotation(DXGI_MODE_ROTATION rotation, unsigned w, unsigned h, const uint32_t *expected) {
    uint32_t input[] = {1, 2, 3, 99, 4, 5, 6, 99}, out[6];
    WinOutput o = { .w = w, .h = h, .rotation = rotation };
    D3D11_MAPPED_SUBRESOURCE map = { .pData = input, .RowPitch = 16 };
    rotate_frame(&o, out, &map);
    assert(!memcmp(out, expected, sizeof(out)));
}

static HRESULT STDMETHODCALLTYPE moves(IDXGIOutputDuplication *dup, UINT size, DXGI_OUTDUPL_MOVE_RECT *m, UINT *n) {
    assert(size >= sizeof(*m));
    *n = sizeof(*m);
    m->DestinationRect = (RECT){2, 1, 4, 2};
    return S_OK;
}

static HRESULT STDMETHODCALLTYPE dirty(IDXGIOutputDuplication *dup, UINT size, RECT *d, UINT *n) {
    assert(size >= sizeof(*d));
    *n = sizeof(*d);
    *d = (RECT){-3, 2, 1, 8};
    return S_OK;
}

static void check_buffers(void) {
    IDXGIOutputDuplicationVtbl vtbl = { .GetFrameMoveRects = moves, .GetFrameDirtyRects = dirty };
    IDXGIOutputDuplication dup = { .lpVtbl = &vtbl };
    RECT full = {0, 0, 5, 4};
    WinOutput o = { .w = 5, .h = 4, .previous = full, .dup = &dup };
    RECT area = frame_damage(&o, full);
    assert(area.left == 0 && area.top == 1 && area.right == 4 && area.bottom == 4);

    // The staging texture is padded. Alternate destinations, mixing disjoint
    // one-pixel updates with full frames. Both must match the latest image.
    uint32_t input[4][7] = {0}, out[2][4][5] = {0};
    D3D11_MAPPED_SUBRESOURCE map = { .pData = input, .RowPitch = sizeof(input[0]) };
    for (int n = 0; n < 100; n++) {
        int x = n % 5, y = n % 4;
        input[y][x] = n + 1;
        RECT r = {x, y, x + 1, y + 1};
        if (n % 31 == 0) r = full;
        copy_frame(&o, (uint8_t *)out[n % 2], &map, r);
        for (int j = 0; j < 4; j++)
            assert(!memcmp(input[j], out[n % 2][j], sizeof(out[0][0])));
        o.previous = r;
    }
}

// A picture is fetched once, and only after a wait that found one. A first
// screenshot that fails is not tried again until the capture starts over.
static void check_take(void) {
    uint8_t out[16];
    uint32_t damage[4];
    WinCapture c = { .count = 1 };
    WinOutput *o = &c.outs[0];
    uint64_t h = (uint64_t)(uintptr_t)&c;
    o->w = o->h = 2;
    assert(peek_win_capture_wait(0, 0) == -1 && peek_win_capture_wait(h, 1) == -1);
    assert(peek_win_capture_take(h, 0, out, sizeof(out), damage) == 0);
    o->waiting = SCREENSHOT;
    assert(peek_win_capture_take(h, 0, out, sizeof(out) - 1, damage) == -1);
    assert(peek_win_capture_take(h, 0, out, sizeof(out), damage) == 0);
    o->no_screenshot = o->seeded = o->catch_up = 1;
    o->waiting = DUPLICATED;
    end_duplication(o);
    assert(!o->no_screenshot && !o->seeded && !o->catch_up && o->waiting == NO_PICTURE);
}

int main(void) {
    WinOutput outputs[] = {{.x=200}, {.x=-20, .y=30}, {.x=-20, .y=-30}, {.x=0}, {.x=0, .y=-20}};
    qsort(outputs, 5, sizeof(WinOutput), monitor_order);
    assert(outputs[0].x == 0 && outputs[0].y == 0);
    assert(outputs[1].y == -30 && outputs[2].y == 30 && outputs[3].y == -20 && outputs[4].x == 200);
    check_rotation(DXGI_MODE_ROTATION_ROTATE90, 2, 3, (uint32_t[]){4, 1, 5, 2, 6, 3});
    check_rotation(DXGI_MODE_ROTATION_ROTATE180, 3, 2, (uint32_t[]){6, 5, 4, 3, 2, 1});
    check_rotation(DXGI_MODE_ROTATION_ROTATE270, 2, 3, (uint32_t[]){3, 6, 2, 5, 1, 4});
    check_buffers();
    check_take();
    puts("Windows capture checks passed");
}
