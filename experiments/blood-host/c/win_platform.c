// Windows platform shim for peek:
//   - DPI awareness, 1 ms multimedia timer, console Ctrl handler
//   - Input desktop following (lock screen / Winlogon / UAC) & elevation / SAS
//   - DXGI Desktop Duplication screen capture with GDI still-frame fallback
//   - SendInput mouse, keyboard (Set-1 scancode / VK), and Unicode typing
//   - Win32 clipboard sequence, Unicode text, PNG and CF_DIB
//   - Provider child-process pipes + JobObject supervision & binary stdio pipe I/O
//   - Native vitals, power (S3/Modern, wake timers, adapters, WoL), processes (NtQuerySystemInformation)
//
// Compiled only on Windows via Ffi.windows in package.blood.
#ifdef _WIN32

// IDC_*, SE_SHUTDOWN_NAME and the like are wide only with this.
#define UNICODE
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <windows.h>
#include <shellapi.h>
#include <powrprof.h>
#include <mmsystem.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <wctype.h>

// ---- Process init, timer & graceful Ctrl+C / shutdown ----

static volatile LONG g_stop_requested = 0;

static BOOL WINAPI ctrl_handler(DWORD type) {
    switch (type) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            InterlockedExchange(&g_stop_requested, 1);
            return TRUE;
        default:
            return FALSE;
    }
}

void peek_win_init(void) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    PROCESS_POWER_THROTTLING_STATE pt;
    memset(&pt, 0, sizeof(pt));
    pt.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
    pt.ControlMask = PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
    pt.StateMask = 0;
    SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, &pt, sizeof(pt));
    SetConsoleCtrlHandler(ctrl_handler, TRUE);
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
}

int32_t peek_win_stop_requested(void) {
    return InterlockedCompareExchange(&g_stop_requested, 0, 0) ? 1 : 0;
}

int32_t peek_win_timer_begin(void) {
    return timeBeginPeriod(1) == TIMERR_NOERROR ? 1 : 0;
}

void peek_win_timer_end(void) {
    timeEndPeriod(1);
}

void peek_win_sleep_ms(uint32_t ms) {
    Sleep(ms);
}

static int utf8_to_wide(const uint8_t *src, size_t len, wchar_t *dst, int cap) {
    if (len == 0) { if (cap > 0) dst[0] = 0; return 0; }
    int n = MultiByteToWideChar(CP_UTF8, 0, (const char *)src, (int)len, dst, cap - 1);
    if (n >= 0 && cap > 0) dst[n] = 0;
    return n;
}

static int64_t wide_to_utf8(const wchar_t *w, int wlen, uint8_t *out, size_t cap) {
    if (!out || cap == 0) return -1;
    int n = WideCharToMultiByte(CP_UTF8, 0, w, wlen, (char *)out, (int)cap, NULL, NULL);
    if (n <= 0) return -1;
    if (wlen == -1) return (int64_t)(n - 1);
    return (int64_t)n;
}

int64_t peek_win_self_exe(uint8_t *out, size_t out_cap) {
    wchar_t wpath[4096];
    DWORD n = GetModuleFileNameW(NULL, wpath, 4096);
    if (n == 0 || n >= 4096) return -1;
    return wide_to_utf8(wpath, (int)n, out, out_cap);
}

int32_t peek_win_is_hidden_path(const uint8_t *path, size_t len) {
    if (!path || len == 0 || len >= 2048) return 0;
    wchar_t wpath[4096];
    if (utf8_to_wide(path, len, wpath, 4096) <= 0) return 0;
    DWORD attr = GetFileAttributesW(wpath);
    if (attr == INVALID_FILE_ATTRIBUTES) return 0;
    return (attr & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)) ? 1 : 0;
}

// ---- Input desktop following, elevation & Ctrl+Alt+Del (SAS) ----

static HDESK g_opened_desk = NULL;

static int desk_name(HDESK d, wchar_t *buf, DWORD bytes) {
    DWORD needed = 0;
    return GetUserObjectInformationW(d, UOI_NAME, buf, bytes, &needed) ? 1 : 0;
}

static volatile LONG epoch = 1;
static BOOL console_child;

// Names the desktop in the low half of an epoch. Never zero.
static uint32_t desktop_tag(const wchar_t *name) {
    uint32_t h = 2166136261u;
    for (; *name; ++name) h = (h ^ towlower(*name)) * 16777619u;
    return h ? h : 1;
}

// During capture reuse the input-desktop lookup we already do each turn.
// A change, including away and back, invalidates the entire captured state.
static int follow(uint64_t expected) {
    HDESK input = OpenInputDesktop(0, FALSE, GENERIC_ALL);
    if (!input) return -1;
    wchar_t wanted[128] = {0}, cur[128] = {0};
    HDESK cur_d = GetThreadDesktop(GetCurrentThreadId());
    int ok_w = desk_name(input, wanted, sizeof(wanted));
    int ok_c = cur_d ? desk_name(cur_d, cur, sizeof(cur)) : 0;
    if (!ok_w || (expected && ((expected >> 32) != (DWORD)epoch ||
            (uint32_t)expected != desktop_tag(wanted)))) {
        CloseDesktop(input);
        return -1;
    }
    if (ok_c && !wcscmp(wanted, cur)) { CloseDesktop(input); return 0; }
    if (!SetThreadDesktop(input)) { CloseDesktop(input); return -1; }
    if (g_opened_desk) CloseDesktop(g_opened_desk);
    g_opened_desk = input;
    return 1;
}

int32_t peek_win_desktop_follow(void) { return follow(0) > 0; }
// Whether input sent now would arrive.
int32_t peek_win_desktop_ready(void) { return follow(0) >= 0; }
int32_t peek_win_capture_desktop(uint64_t expected) { return expected && follow(expected) >= 0; }

int32_t peek_win_is_system(void) {
    HANDLE tok = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return 0;
    uint64_t buf[64];
    DWORD len = 0;
    int res = 0;
    if (GetTokenInformation(tok, TokenUser, buf, sizeof(buf), &len)) {
        TOKEN_USER *tu = (TOKEN_USER *)buf;
        res = IsWellKnownSid(tu->User.Sid, WinLocalSystemSid) ? 1 : 0;
    }
    CloseHandle(tok);
    return res;
}

static int proc_is_elevated(DWORD pid) {
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return 1;
    HANDLE tok = NULL;
    int elevated = 1;
    if (OpenProcessToken(proc, TOKEN_QUERY, &tok)) {
        TOKEN_ELEVATION te;
        memset(&te, 0, sizeof(te));
        DWORD len = 0;
        if (GetTokenInformation(tok, TokenElevation, &te, sizeof(te), &len)) {
            elevated = te.TokenIsElevated ? 1 : 0;
        }
        CloseHandle(tok);
    }
    CloseHandle(proc);
    return elevated;
}

int32_t peek_win_is_elevated(void) {
    if (peek_win_is_system()) return 1;
    return proc_is_elevated(GetCurrentProcessId());
}

int32_t peek_win_foreground_elevated(void) {
    static int elevated = -1;
    static DWORD previous;
    static ULONGLONG expires;
    static int blocked;
    if (elevated < 0) elevated = peek_win_is_elevated();
    if (elevated) return 0;
    HWND fg = GetForegroundWindow();
    if (!fg) return 0;
    DWORD pid = 0;
    GetWindowThreadProcessId(fg, &pid);
    if (pid == 0 || pid == GetCurrentProcessId()) return 0;
    ULONGLONG now = GetTickCount64();
    if (pid != previous || now >= expires) {
        blocked = proc_is_elevated(pid);
        previous = pid;
        expires = now + 500;
    }
    return blocked;
}

// 0 = ready, 1 = needs service, 2 = needs policy
int32_t peek_win_sas_state(int32_t is_service) {
    if (!is_service) return 1;
    DWORD val = 0, len = sizeof(val);
    LSTATUS err = RegGetValueW(
        HKEY_LOCAL_MACHINE,
        L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System",
        L"SoftwareSASGeneration",
        RRF_RT_REG_DWORD,
        NULL,
        &val,
        &len
    );
    return (err == ERROR_SUCCESS && len == sizeof(val) && (val == 1 || val == 3)) ? 0 : 2;
}

int32_t peek_win_send_sas(void) {
    HMODULE mod = LoadLibraryExW(L"sas.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!mod) return 0;
    typedef void (WINAPI *fn_SendSAS)(BOOL);
    fn_SendSAS fn = (fn_SendSAS)GetProcAddress(mod, "SendSAS");
    if (!fn) { FreeLibrary(mod); return 0; }
    fn(FALSE);
    FreeLibrary(mod);
    return 1;
}

// Run PowerShell elevated via UAC (`runas`), waiting for exit code.
int32_t peek_win_elevate_ps(const uint8_t *params, size_t len) {
    // Negative results are Win32 errors. Never search PATH or the current directory.
    wchar_t exe[MAX_PATH], wparams[32768];
    UINT n = GetSystemDirectoryW(exe, MAX_PATH);
    if (!n || n >= MAX_PATH || wcscat_s(exe, MAX_PATH, L"\\WindowsPowerShell\\v1.0\\powershell.exe"))
        return -ERROR_PATH_NOT_FOUND;
    if (!params || !len || len >= 32768 || utf8_to_wide(params, len, wparams, 32768) <= 0)
        return -ERROR_BAD_LENGTH;
    SHELLEXECUTEINFOW info = { sizeof(info) };
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI;
    info.lpVerb = peek_win_is_elevated() ? L"open" : L"runas";
    wchar_t sys[MAX_PATH];
    if (!GetSystemDirectoryW(sys, MAX_PATH)) return -ERROR_PATH_NOT_FOUND;
    info.lpDirectory = sys;
    info.lpFile = exe;
    info.lpParameters = wparams;
    info.nShow = SW_HIDE;
    if (!ShellExecuteExW(&info)) return -(int32_t)GetLastError();
    if (!info.hProcess) return -ERROR_INVALID_HANDLE;
    DWORD code;
    if (WaitForSingleObject(info.hProcess, INFINITE) != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(info.hProcess, &code)) code = (DWORD)-(int32_t)GetLastError();
    CloseHandle(info.hProcess);
    return (int32_t)code;
}

// ---- Cursor shape ----

int32_t peek_win_cursor_id(void) {
    static HCURSOR handles[13] = {0};
    static int loaded = 0;
    if (!loaded) {
        LPCWSTR ids[13] = {
            IDC_ARROW, IDC_IBEAM, IDC_WAIT, IDC_CROSS,
            IDC_SIZENWSE, IDC_SIZENESW, IDC_SIZEWE, IDC_SIZENS,
            IDC_SIZEALL, IDC_NO, IDC_HAND, IDC_APPSTARTING, IDC_HELP
        };
        for (int i = 0; i < 13; i++) handles[i] = LoadCursorW(NULL, ids[i]);
        loaded = 1;
    }
    CURSORINFO ci;
    ci.cbSize = sizeof(ci);
    if (!GetCursorInfo(&ci)) return 0;
    for (int i = 0; i < 13; i++) {
        if (handles[i] && handles[i] == ci.hCursor) return i;
    }
    return 0;
}

// ---- Input injection (SendInput) ----

// An input desktop switch can land between the previous check and SendInput.
// Retry only the unaccepted suffix, and only if we followed a desktop change.
static void send_all(INPUT *in, UINT count) {
    UINT sent = SendInput(count, in, (int)sizeof(INPUT));
    if (sent < count && peek_win_desktop_follow())
        SendInput(count - sent, in + sent, (int)sizeof(INPUT));
}

static void send_one(INPUT *in) {
    send_all(in, 1);
}

void peek_win_mouse_move(int32_t norm_x, int32_t norm_y) {
    INPUT in;
    memset(&in, 0, sizeof(in));
    in.type = INPUT_MOUSE;
    in.mi.dx = norm_x;
    in.mi.dy = norm_y;
    in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    send_one(&in);
}

void peek_win_mouse_button(uint32_t button, uint32_t down) {
    INPUT in;
    memset(&in, 0, sizeof(in));
    in.type = INPUT_MOUSE;
    switch (button) {
        case 0: in.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
        case 1: in.mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
        case 2: in.mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
        case 3: in.mi.dwFlags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; in.mi.mouseData = 1; break;
        case 4: in.mi.dwFlags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; in.mi.mouseData = 2; break;
        default: return;
    }
    send_one(&in);
}

void peek_win_mouse_wheel(int32_t dx, int32_t dy) {
    if (dy != 0) {
        INPUT in;
        memset(&in, 0, sizeof(in));
        in.type = INPUT_MOUSE;
        in.mi.dwFlags = MOUSEEVENTF_WHEEL;
        in.mi.mouseData = (DWORD)dy;
        send_one(&in);
    }
    if (dx != 0) {
        INPUT in;
        memset(&in, 0, sizeof(in));
        in.type = INPUT_MOUSE;
        in.mi.dwFlags = MOUSEEVENTF_HWHEEL;
        in.mi.mouseData = (DWORD)dx;
        send_one(&in);
    }
}

void peek_win_key_scan(uint16_t scan, uint32_t extended, uint32_t down) {
    INPUT in;
    memset(&in, 0, sizeof(in));
    in.type = INPUT_KEYBOARD;
    in.ki.wScan = scan;
    in.ki.dwFlags = KEYEVENTF_SCANCODE | (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
    send_one(&in);
}

void peek_win_key_vk(uint16_t vk, uint32_t down) {
    INPUT in;
    memset(&in, 0, sizeof(in));
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
    send_one(&in);
}

void peek_win_type_utf16(const uint16_t *units, size_t count) {
    INPUT ins[256] = {0};
    while (count) {
        size_t n = count < 128 ? count : 128;
        // Keep both halves of a surrogate pair in the same SendInput call.
        if (n < count && (units[n-1] & 0xfc00) == 0xd800) n--;
        for (size_t i = 0; i < n; i++) {
            INPUT *down = &ins[i*2];
            down->type = INPUT_KEYBOARD;
            down->ki.wScan = units[i];
            down->ki.dwFlags = KEYEVENTF_UNICODE;
            down[1] = *down;
            down[1].ki.dwFlags |= KEYEVENTF_KEYUP;
        }
        send_all(ins, (UINT)(2*n));
        count -= n;
        units += n;
    }
}

void peek_win_virtual_desktop(int32_t *out4) {
    if (!out4) return;
    out4[0] = GetSystemMetrics(SM_XVIRTUALSCREEN);
    out4[1] = GetSystemMetrics(SM_YVIRTUALSCREEN);
    out4[2] = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    out4[3] = GetSystemMetrics(SM_CYVIRTUALSCREEN);
}

// ---- Win32 Clipboard ----

uint32_t peek_win_clip_seq(void) {
    return (uint32_t)GetClipboardSequenceNumber();
}

int64_t peek_win_clip_read_utf8(uint8_t *out, size_t out_cap) {
    if (!out || out_cap == 0) return -1;
    if (!OpenClipboard(NULL)) return -1;
    int64_t result = 0;
    HANDLE h = GetClipboardData(CF_UNICODETEXT);
    if (h) {
        const wchar_t *w = (const wchar_t *)GlobalLock(h);
        if (w) {
            size_t cap = GlobalSize(h) / sizeof(*w);
            size_t len = wcsnlen(w, cap);
            if (len == cap || len > out_cap) result = -2;
            else if (len) {
                int n = WideCharToMultiByte(CP_UTF8, 0, w, (int)len, (char *)out, (int)out_cap, NULL, NULL);
                result = n ? n : -2;
            }
            GlobalUnlock(h);
        } else result = -1;
    }
    CloseClipboard();
    return result;
}

int32_t peek_win_clip_write_utf8(const uint8_t *src, size_t src_len) {
    if (!src && src_len > 0) return 0;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, (const char *)src, (int)src_len, NULL, 0);
    if (wlen < 0) return 0;
    HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, (size_t)(wlen + 1) * sizeof(wchar_t));
    if (!mem) return 0;
    wchar_t *dst = (wchar_t *)GlobalLock(mem);
    if (!dst) { GlobalFree(mem); return 0; }
    if (wlen > 0) MultiByteToWideChar(CP_UTF8, 0, (const char *)src, (int)src_len, dst, wlen);
    dst[wlen] = 0;
    GlobalUnlock(mem);
    if (!OpenClipboard(NULL)) { GlobalFree(mem); return 0; }
    if (!EmptyClipboard() || !SetClipboardData(CF_UNICODETEXT, mem)) {
        CloseClipboard();
        GlobalFree(mem);
        return 0;
    }
    CloseClipboard();
    return 1;
}

// Return the buffer size required, then copy on the caller's second pass.
// Prefer the original PNG. Windows also synthesizes CF_DIB from CF_BITMAP.
int64_t peek_win_clip_image(uint8_t *out, size_t cap, uint32_t *dib, size_t count) {
    if (!dib || !count || !OpenClipboard(NULL)) return -1;
    UINT png = RegisterClipboardFormatW(L"PNG");
    *dib = !png || !IsClipboardFormatAvailable(png);
    HANDLE h = GetClipboardData(*dib ? CF_DIB : png);
    size_t size = h ? GlobalSize(h) : 0;
    if (size && size <= cap) {
        const void *data = GlobalLock(h);
        if (data) {
            memcpy(out, data, size);
            GlobalUnlock(h);
        } else size = 0;
    }
    CloseClipboard();
    return (int64_t)size;
}

static HGLOBAL clip_copy(const uint8_t *bytes, size_t len) {
    if (!len) return NULL;
    HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, len);
    if (!mem) return NULL;
    void *dst = GlobalLock(mem);
    if (!dst) { GlobalFree(mem); return NULL; }
    memcpy(dst, bytes, len);
    GlobalUnlock(mem);
    return mem;
}

int32_t peek_win_clip_write_png(const uint8_t *png, size_t len, const uint8_t *dib, size_t size) {
    UINT format = RegisterClipboardFormatW(L"PNG");
    HGLOBAL image = format ? clip_copy(png, len) : NULL;
    HGLOBAL bitmap = clip_copy(dib, size);
    int set = 0;
    if ((image || bitmap) && OpenClipboard(NULL)) {
        if (EmptyClipboard()) {
            if (image && SetClipboardData(format, image)) { image = NULL; set = 1; }
            if (bitmap && SetClipboardData(CF_DIB, bitmap)) { bitmap = NULL; set = 1; }
        }
        CloseClipboard();
    }
    // Windows owns each successful transfer.
    if (image) GlobalFree(image);
    if (bitmap) GlobalFree(bitmap);
    return set;
}

// ---- Provider child processes & binary stdio pipe I/O ----

typedef struct {
    HANDLE proc;
    HANDLE job;
    HANDLE in_w;
    HANDLE out_r;
    HANDLE err_r;
    // A console child's pipe ends and its event, ours until it has copied them.
    HANDLE starting[4];
    ULONGLONG start_by;
} WinChild;

static void close_h(HANDLE *h) {
    if (h && *h && *h != INVALID_HANDLE_VALUE) {
        CloseHandle(*h);
        *h = NULL;
    }
}

#include "win_service.h"

// Merge each UTF-8 NAME=value into the sorted Windows environment block.
// Windows looks up names case-insensitively and uses the first duplicate.
// NUL delimiters let settings contain newlines without creating new entries.
static wchar_t *provider_env(const uint8_t *extra, size_t len) {
    if (!len || len > INT_MAX || extra[len-1] != 0) return NULL;
    LPWCH inherited = GetEnvironmentStringsW();
    if (!inherited) return NULL;
    const wchar_t *end = inherited;
    while (*end) end += wcslen(end) + 1;
    size_t used = end - inherited;
    wchar_t *block = calloc(used + len + 2, sizeof(wchar_t));
    if (block) memcpy(block, inherited, used * sizeof(wchar_t));
    FreeEnvironmentStringsW(inherited);
    if (!block) return NULL;
    wchar_t *entries = calloc(len + 1, sizeof(wchar_t));
    if (!entries || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)extra,
                                         (int)len, entries, (int)len)) {
        free(entries);
        free(block);
        return NULL;
    }
    for (const wchar_t *e = entries; *e; e += wcslen(e) + 1) {
        const wchar_t *eq = wcschr(e, L'=');
        if (!eq || eq == e) { free(entries); free(block); return NULL; }
        size_t at = 0, replace = 0;
        while (at < used) {
            wchar_t *old = block + at;
            const wchar_t *sep = wcschr(old, L'=');
            if (sep && sep != old) {
                int cmp = CompareStringOrdinal(old, (int)(sep-old), e, (int)(eq-e), TRUE);
                if (cmp == CSTR_EQUAL) replace = wcslen(old) + 1;
                if (cmp != CSTR_LESS_THAN) break;
            }
            at += wcslen(old) + 1;
        }
        size_t n = wcslen(e) + 1;
        memmove(block + at + n, block + at + replace, (used - at - replace + 1) * sizeof(wchar_t));
        memcpy(block + at, e, n * sizeof(wchar_t));
        used = used - replace + n;
    }
    free(entries);
    return block;
}

uint64_t peek_win_proc_spawn(
    const uint8_t *cmdline, size_t clen,
    const uint8_t *cwd, size_t dlen,
    const uint8_t *extra_env, size_t elen
) {
    if (!cmdline || clen == 0 || clen >= 16384) return 0;
    wchar_t *wcmd = (wchar_t *)calloc(clen + 2, sizeof(wchar_t));
    wchar_t *wcwd = NULL;
    if (!wcmd) return 0;
    utf8_to_wide(cmdline, clen, wcmd, (int)(clen + 2));
    if (cwd && dlen > 0 && dlen < 4096) {
        wcwd = (wchar_t *)calloc(dlen + 2, sizeof(wchar_t));
        if (wcwd) utf8_to_wide(cwd, dlen, wcwd, (int)(dlen + 2));
    }

    wchar_t *wenv = elen ? provider_env(extra_env, elen) : NULL;
    if (elen && !wenv) { free(wcmd); free(wcwd); return 0; }

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE in_r = NULL, in_w = NULL, out_r = NULL, out_w = NULL, err_r = NULL, err_w = NULL;
    // A provider busy writing its own reply may not read our input yet.
    // Never let a full pipe block the host's event loop.
    DWORD mode = PIPE_NOWAIT;
    if (!CreatePipe(&in_r, &in_w, &sa, 256 * 1024) ||
        !SetNamedPipeHandleState(in_w, &mode, NULL, NULL) ||
        !CreatePipe(&out_r, &out_w, &sa, 256 * 1024) ||
        !CreatePipe(&err_r, &err_w, &sa, 64 * 1024)) {
        close_h(&in_r); close_h(&in_w); close_h(&out_r); close_h(&out_w); close_h(&err_r); close_h(&err_w);
        free(wcmd); free(wcwd); free(wenv);
        return 0;
    }
    SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = in_r;
    si.StartupInfo.hStdOutput = out_w;
    si.StartupInfo.hStdError = err_w;
    HANDLE permitted[] = {in_r, out_w, err_w};
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    si.lpAttributeList = malloc(size);
    BOOL initialized = si.lpAttributeList && InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &size);

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    DWORD flags = CREATE_NO_WINDOW | CREATE_SUSPENDED | (wenv ? CREATE_UNICODE_ENVIRONMENT : 0);
    BOOL ok = initialized && UpdateProcThreadAttribute(si.lpAttributeList, 0,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, permitted, sizeof(permitted), NULL, NULL) &&
        CreateProcessW(NULL, wcmd, NULL, NULL, TRUE, flags | EXTENDED_STARTUPINFO_PRESENT,
                       wenv, wcwd, &si.StartupInfo, &pi);
    if (initialized) DeleteProcThreadAttributeList(si.lpAttributeList);
    free(si.lpAttributeList);
    close_h(&in_r); close_h(&out_w); close_h(&err_w);
    free(wcmd); free(wcwd); free(wenv);
    if (!ok) {
        close_h(&in_w); close_h(&out_r); close_h(&err_r);
        return 0;
    }

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jli;
        memset(&jli, 0, sizeof(jli));
        jli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jli, sizeof(jli)) ||
            !AssignProcessToJobObject(job, pi.hProcess)) close_h(&job);
    }
    if (!job || ResumeThread(pi.hThread) == (DWORD)-1) {
        TerminateProcess(pi.hProcess, 1);
        close_h(&pi.hThread); close_h(&pi.hProcess); close_h(&job);
        close_h(&in_w); close_h(&out_r); close_h(&err_r);
        return 0;
    }
    CloseHandle(pi.hThread);

    WinChild *ch = (WinChild *)calloc(1, sizeof(WinChild));
    if (!ch) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        close_h(&job); close_h(&in_w); close_h(&out_r); close_h(&err_r);
        return 0;
    }
    ch->proc = pi.hProcess;
    ch->job = job;
    ch->in_w = in_w;
    ch->out_r = out_r;
    ch->err_r = err_r;
    return (uint64_t)(uintptr_t)ch;
}

int64_t peek_win_proc_write(uint64_t h, const uint8_t *data, size_t len) {
    if (!h) return -1;
    WinChild *ch = (WinChild *)(uintptr_t)h;
    if (!ch->in_w) return -1;
    // A nonblocking write larger than the pipe quota can make no progress
    // even on an empty pipe. Keep each request below the quota.
    if (len > 65536) len = 65536;
    DWORD written = 0;
    if (!WriteFile(ch->in_w, data, (DWORD)len, &written, NULL))
        return GetLastError() == ERROR_NO_DATA ? 0 : -1;
    return (int64_t)written;
}

static int64_t read_pipe_nb(HANDLE pipe, uint8_t *out, size_t cap) {
    if (!pipe || !out || cap == 0) return -2;
    DWORD avail = 0;
    if (!PeekNamedPipe(pipe, NULL, 0, NULL, &avail, NULL)) {
        return -2; // broken pipe / EOF
    }
    if (avail == 0) return 0;
    DWORD want = avail < (DWORD)cap ? avail : (DWORD)cap;
    DWORD got = 0;
    if (!ReadFile(pipe, out, want, &got, NULL)) return -2;
    return (int64_t)got;
}

int64_t peek_win_proc_read_out(uint64_t h, uint8_t *out, size_t cap) {
    if (!h) return -2;
    return read_pipe_nb(((WinChild *)(uintptr_t)h)->out_r, out, cap);
}

int64_t peek_win_proc_read_err(uint64_t h, uint8_t *out, size_t cap) {
    if (!h) return -2;
    return read_pipe_nb(((WinChild *)(uintptr_t)h)->err_r, out, cap);
}

int32_t peek_win_proc_poll_exit(uint64_t h) {
    if (!h) return 0;
    WinChild *ch = (WinChild *)(uintptr_t)h;
    if (!ch->proc) return 0;
    console_started(ch);
    if (WaitForSingleObject(ch->proc, 0) != WAIT_OBJECT_0) return -1;
    DWORD code = 0;
    GetExitCodeProcess(ch->proc, &code);
    return (int32_t)(code & 0x7fffffffu);
}

void peek_win_proc_close(uint64_t h, uint32_t kill_it) {
    if (!h) return;
    WinChild *ch = (WinChild *)(uintptr_t)h;
    if (kill_it == 2 && ch->proc) {
        // Let the screen worker release held input on EOF. Closing the read
        // side also wakes one blocked in a large picture write.
        close_h(&ch->in_w);
        close_h(&ch->out_r);
        if (WaitForSingleObject(ch->proc, 500) == WAIT_OBJECT_0) kill_it = 0;
    }
    if (kill_it && ch->proc) {
        TerminateProcess(ch->proc, 1);
        WaitForSingleObject(ch->proc, 2000);
    }
    close_h(&ch->in_w);
    close_h(&ch->out_r);
    close_h(&ch->err_r);
    close_h(&ch->job);
    close_h(&ch->proc);
    for (int i = 0; i < 4; ++i) close_h(&ch->starting[i]);
    free(ch);
}

// curl and --version have bounded output. Reuse the hidden provider
// process, including its kill-on-close job and non-inheritable parent pipes.
int32_t peek_win_tool(const uint8_t *cmd, size_t len, uint32_t timeout,
                      uint8_t *out, size_t cap) {
    uint64_t h = peek_win_proc_spawn(cmd, len, NULL, 0, NULL, 0);
    if (!h) return -1;
    WinChild *ch = (WinChild *)(uintptr_t)h;
    close_h(&ch->in_w);
    if (WaitForSingleObject(ch->proc, timeout) != WAIT_OBJECT_0) {
        peek_win_proc_close(h, 1);
        return -2;
    }
    int32_t code = peek_win_proc_poll_exit(h);
    int64_t n = read_pipe_nb(code ? ch->err_r : ch->out_r, out, cap);
    if (n == (int64_t)cap) code = -3;
    peek_win_proc_close(h, 0);
    return code;
}

static int32_t spawn_hidden(const uint8_t *cmdline, size_t cmd_len, int replace) {
    if (!cmdline || !cmd_len || cmd_len >= 32768) return ERROR_BAD_LENGTH;
    wchar_t *wcmd = calloc(cmd_len + 1, sizeof(wchar_t));
    if (!wcmd) return ERROR_OUTOFMEMORY;
    if (!utf8_to_wide(cmdline, cmd_len, wcmd, (int)cmd_len + 1)) {
        free(wcmd);
        return ERROR_INVALID_PARAMETER;
    }
    wchar_t *env = NULL;
    if (replace) {
        char marker[64];
        int n = snprintf(marker, sizeof(marker), "PEEK_REPLACES=%lu", GetCurrentProcessId());
        env = provider_env((const uint8_t *)marker, n + 1);
        if (!env) { free(wcmd); return ERROR_OUTOFMEMORY; }
    }
    STARTUPINFOW si = { sizeof(si) };
    PROCESS_INFORMATION pi = {0};
    BOOL ok = CreateProcessW(NULL, wcmd, NULL, NULL, FALSE,
        CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
        env, NULL, &si, &pi);
    DWORD error = ok ? 0 : GetLastError();
    free(env);
    free(wcmd);
    if (ok) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
    return (int32_t)error;
}

int32_t peek_win_spawn_detached(const uint8_t *cmdline, size_t cmd_len) {
    return spawn_hidden(cmdline, cmd_len, 0) == 0;
}

int32_t peek_win_replace_process(const uint8_t *cmdline, size_t cmd_len) {
    return spawn_hidden(cmdline, cmd_len, 1);
}

void peek_win_wait_previous(void) {
    wchar_t value[32];
    DWORD size = GetEnvironmentVariableW(L"PEEK_REPLACES", value, 32);
    if (!size || size >= 32) return;
    SetEnvironmentVariableW(L"PEEK_REPLACES", NULL);
    DWORD pid = wcstoul(value, NULL, 10);
    if (!pid || pid == GetCurrentProcessId()) return;
    HANDLE previous = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (previous) {
        WaitForSingleObject(previous, 30000);
        CloseHandle(previous);
    }
}

int64_t peek_win_stdio_write(const uint8_t *data, size_t len) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!out || out == INVALID_HANDLE_VALUE) return -1;
    size_t done = 0;
    while (done < len) {
        DWORD w = 0;
        if (!WriteFile(out, data + done, (DWORD)(len - done), &w, NULL) || w == 0) return -1;
        done += w;
    }
    return (int64_t)done;
}

// Returns >0 bytes read, 0 on timeout, -1 on EOF/error.
int64_t peek_win_stdio_read_wait(int32_t timeout_ms, uint8_t *out, size_t cap) {
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    if (!in || in == INVALID_HANDLE_VALUE || !out || cap == 0) return -1;
    if (timeout_ms < 0) {
        DWORD got = 0;
        if (!ReadFile(in, out, (DWORD)cap, &got, NULL) || got == 0) return -1;
        return (int64_t)got;
    }
    ULONGLONG end = GetTickCount64() + (ULONGLONG)timeout_ms;
    for (;;) {
        DWORD avail = 0;
        if (!PeekNamedPipe(in, NULL, 0, NULL, &avail, NULL)) return -1;
        if (avail > 0) {
            DWORD want = avail < (DWORD)cap ? avail : (DWORD)cap;
            DWORD got = 0;
            if (!ReadFile(in, out, want, &got, NULL) || got == 0) return -1;
            return (int64_t)got;
        }
        ULONGLONG now = GetTickCount64();
        if (now >= end) return 0;
        ULONGLONG rem = end - now;
        Sleep((DWORD)(rem > 10 ? 10 : rem));
    }
}

// ---- Vitals (CPU, memory, fixed disks, uptime) ----

static inline uint64_t ft_u64(FILETIME ft) {
    return ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
}

// The short form is used by CPU and process samples. A full reading adds
// (used, total) for each fixed drive A through Z at out[7..59].
int32_t peek_win_vitals(uint64_t *out, size_t len) {
    if (!out || len < 7) return 0;
    memset(out, 0, len * sizeof(uint64_t));
    FILETIME idle, kernel, user;
    if (GetSystemTimes(&idle, &kernel, &user)) {
        uint64_t tot = ft_u64(kernel) + ft_u64(user);
        uint64_t idl = ft_u64(idle);
        out[0] = tot >= idl ? (tot - idl) : 0;
        out[1] = tot;
    }
    MEMORYSTATUSEX ms;
    memset(&ms, 0, sizeof(ms));
    ms.dwLength = sizeof(ms);
    if (GlobalMemoryStatusEx(&ms)) {
        out[2] = ms.ullTotalPhys >= ms.ullAvailPhys ? (ms.ullTotalPhys - ms.ullAvailPhys) : 0;
        out[3] = ms.ullTotalPhys;
    }
    out[6] = GetTickCount64() / 1000u;
    if (len < 59) return 1;
    DWORD mask = GetLogicalDrives();
    for (int i = 0; i < 26; i++) {
        if (!(mask & (1u << i))) continue;
        wchar_t root[4] = { (wchar_t)(L'A' + i), L':', L'\\', 0 };
        if (GetDriveTypeW(root) != DRIVE_FIXED) continue;
        ULARGE_INTEGER avail, total, free_b;
        if (GetDiskFreeSpaceExW(root, &avail, &total, &free_b)) {
            if (total.QuadPart < free_b.QuadPart) continue;
            out[7 + 2*i] = total.QuadPart - free_b.QuadPart;
            out[8 + 2*i] = total.QuadPart;
            out[4] += out[7 + 2*i];
            out[5] += out[8 + 2*i];
        }
    }
    return 1;
}

// ---- Power (S3/Modern sleep, wake timers, adapters, UDP WoL broadcast) ----

int32_t peek_win_power_caps(void) {
    SYSTEM_POWER_CAPABILITIES caps;
    memset(&caps, 0, sizeof(caps));
    if (CallNtPowerInformation(SystemPowerCapabilities, NULL, 0, &caps, sizeof(caps)) != 0) return 0;
    if (caps.AoAc) return 2; // modern standby
    if (caps.SystemS3 || caps.SystemS1 || caps.SystemS2) return 1; // s3
    return 0;
}

static DWORD WINAPI suspend_pc(void *unused) {
    HANDLE tok = NULL;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &tok)) {
        LUID luid;
        if (LookupPrivilegeValueW(NULL, SE_SHUTDOWN_NAME, &luid)) {
            TOKEN_PRIVILEGES tp;
            tp.PrivilegeCount = 1;
            tp.Privileges[0].Luid = luid;
            tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
            AdjustTokenPrivileges(tok, FALSE, &tp, 0, NULL, NULL);
        }
        CloseHandle(tok);
    } else return 0;
    return SetSuspendState(FALSE, FALSE, FALSE) ? 1 : 0;
}

static DWORD WINAPI sleep_after_reply(void *unused) {
    Sleep(1000);
    return suspend_pc(NULL);
}

// -1 pending, 0 refused/inconclusive, 1 ordinary resume, otherwise seconds
// to resume in a test. Consume a finished handle once.
int32_t peek_win_sleep_result(uint64_t handle) {
    HANDLE thread = (HANDLE)(uintptr_t)handle;
    if (WaitForSingleObject(thread, 0) == WAIT_TIMEOUT) return -1;
    DWORD result = 0;
    GetExitCodeThread(thread, &result);
    CloseHandle(thread);
    return (int32_t)result;
}

int32_t peek_win_wake_timers_allowed(void) {
    static const GUID SUB_SLEEP = { 0x238c9fa8, 0x0aad, 0x41ed, { 0x83, 0xf4, 0x97, 0xbe, 0x24, 0x2c, 0x8f, 0x20 } };
    static const GUID ALLOW_WT  = { 0xbd3b718a, 0x0680, 0x4d9d, { 0x8a, 0xb2, 0xe1, 0xd2, 0xb4, 0xac, 0x80, 0x6d } };
    GUID *scheme = NULL;
    if (PowerGetActiveScheme(NULL, &scheme) != ERROR_SUCCESS || !scheme) return 0;
    SYSTEM_POWER_STATUS st;
    int on_battery = (GetSystemPowerStatus(&st) && st.ACLineStatus == 0);
    DWORD val = 0;
    DWORD err = on_battery
        ? PowerReadDCValueIndex(NULL, scheme, &SUB_SLEEP, &ALLOW_WT, &val)
        : PowerReadACValueIndex(NULL, scheme, &SUB_SLEEP, &ALLOW_WT, &val);
    LocalFree(scheme);
    return (err == ERROR_SUCCESS && val == 1) ? 1 : 0;
}

static uint64_t wake_timer_set(uint64_t due_ticks) {
    if (!peek_win_wake_timers_allowed()) return 0;
    HANDLE h = CreateWaitableTimerW(NULL, TRUE, NULL);
    if (!h) return 0;
    LARGE_INTEGER due;
    due.QuadPart = (LONGLONG)due_ticks;
    if (!SetWaitableTimer(h, &due, 0, NULL, NULL, TRUE)) {
        CloseHandle(h);
        return 0;
    }
    return (uint64_t)(uintptr_t)h;
}

static void wake_timer_close(uint64_t h) {
    if (!h) return;
    HANDLE hh = (HANDLE)(uintptr_t)h;
    CancelWaitableTimer(hh);
    CloseHandle(hh);
}

static DWORD WINAPI stay_awake_thread(LPVOID param) {
    DWORD ms = (DWORD)(uintptr_t)param;
    SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
    Sleep(ms);
    SetThreadExecutionState(ES_CONTINUOUS);
    return 0;
}

static void stay_awake(uint32_t ms) {
    HANDLE t = CreateThread(NULL, 0, stay_awake_thread, (LPVOID)(uintptr_t)ms, 0, NULL);
    if (t) CloseHandle(t);
}

static uint64_t wall_ticks(void) {
    FILETIME now;
    GetSystemTimeAsFileTime(&now);
    return ft_u64(now);
}

// SetSuspendState can return before the machine actually sleeps. Watch
// wall time independently, even after a successful return, as in power.rs.
static DWORD WINAPI test_sleep(void *unused) {
    const uint64_t second = 10000000;
    uint64_t start = wall_ticks();
    uint64_t timer = wake_timer_set(start + 120 * second);
    Sleep(1000);
    uint64_t last = wall_ticks();
    HANDLE thread = CreateThread(NULL, 0, suspend_pc, NULL, 0, NULL);
    DWORD took = 0;
    while (thread) {
        Sleep(1000);
        uint64_t now = wall_ticks();
        if (now > last + 5 * second && now >= start) {
            uint64_t secs = (now - start) / second;
            took = (DWORD)min(secs, INT32_MAX);
            break;
        }
        DWORD result;
        if (WaitForSingleObject(thread, 0) == WAIT_OBJECT_0 &&
            (!GetExitCodeThread(thread, &result) || !result)) break;
        if (now > start + 120 * second || now < last) break;
        last = now;
    }
    if (thread) CloseHandle(thread);
    wake_timer_close(timer);
    if (took) stay_awake(600000);
    return took;
}

uint64_t peek_win_power_sleep(int32_t test) {
    return (uintptr_t)CreateThread(NULL, 0, test ? test_sleep : sleep_after_reply, NULL, 0, NULL);
}

int64_t peek_win_test_date(uint64_t seconds, uint8_t *out, size_t cap) {
    if (seconds > 253402300799ULL) return 0;
    ULARGE_INTEGER ticks;
    ticks.QuadPart = (seconds + 11644473600ULL) * 10000000ULL;
    FILETIME utc = { ticks.LowPart, ticks.HighPart };
    SYSTEMTIME time, local;
    if (!FileTimeToSystemTime(&utc, &time) || !SystemTimeToTzSpecificLocalTime(NULL, &time, &local)) return 0;
    wchar_t date[64];
    if (!GetDateFormatEx(L"en-US", 0, &local, L"d MMMM", date, 64, NULL)) return 0;
    return wide_to_utf8(date, -1, out, cap);
}

static IP_ADAPTER_ADDRESSES *ipv4_adapters(void) {
    ULONG size = 65536;
    ULONG flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST |
                  GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    for (;;) {
        IP_ADAPTER_ADDRESSES *list = malloc(size);
        if (!list) return NULL;
        DWORD rc = GetAdaptersAddresses(AF_INET, flags, NULL, list, &size);
        if (rc == NO_ERROR) return list;
        free(list);
        if (rc != ERROR_BUFFER_OVERFLOW) return NULL;
    }
}

static int virtual_adapter(const wchar_t *description) {
    static const wchar_t *names[] = {L"hyper-v", L"virtual", L"vmware", L"virtualbox",
        L"tap-", L"wintun", L"tailscale", L"wireguard", L"vpn", L"loopback"};
    for (size_t i = 0; i < _countof(names); i++)
        for (const wchar_t *p = description; *p; ++p)
            if (!_wcsnicmp(p, names[i], wcslen(names[i]))) return 1;
    return 0;
}

// Only the receiving card needs a gateway and a physical Ethernet link.
// Return mac, CIDR and the full description, or -1 for Wi-Fi only.
static int64_t wake_target(IP_ADAPTER_ADDRESSES *list, uint8_t *out, size_t cap) {
    int wifi = 0;
    for (IP_ADAPTER_ADDRESSES *a = list; a; a = a->Next) {
        if (a->OperStatus != IfOperStatusUp || a->PhysicalAddressLength != 6 ||
            !a->FirstGatewayAddress || !a->Description || virtual_adapter(a->Description)) continue;
        for (IP_ADAPTER_UNICAST_ADDRESS *u = a->FirstUnicastAddress; u; u = u->Next) {
            struct sockaddr_in *addr = (struct sockaddr_in *)u->Address.lpSockaddr;
            if (!addr || addr->sin_family != AF_INET) continue;
            if (a->IfType == IF_TYPE_IEEE80211) wifi = 1;
            if (a->IfType != IF_TYPE_ETHERNET_CSMACD) break;
            char ip[INET_ADDRSTRLEN];
            if (!InetNtopA(AF_INET, &addr->sin_addr, ip, sizeof(ip))) continue;
            BYTE *m = a->PhysicalAddress;
            int n = snprintf((char *)out, cap, "%02x:%02x:%02x:%02x:%02x:%02x\t%s/%u\t",
                m[0], m[1], m[2], m[3], m[4], m[5], ip, u->OnLinkPrefixLength);
            if (n < 0 || (size_t)n >= cap) return 0;
            int64_t desc = wide_to_utf8(a->Description, -1, out+n, cap-n);
            return desc < 0 ? 0 : n + desc;
        }
    }
    return wifi ? -1 : 0;
}

int64_t peek_win_wake_target(uint8_t *out, size_t cap) {
    IP_ADAPTER_ADDRESSES *list = ipv4_adapters();
    int64_t n = wake_target(list, out, cap);
    free(list);
    return n;
}

// Run the read-only system utility without a shell or console window.
int64_t peek_win_wake_armed(uint8_t *out, size_t cap) {
    wchar_t dir[MAX_PATH];
    UINT n = GetSystemDirectoryW(dir, MAX_PATH);
    if (!n || n >= MAX_PATH) return 0;
    char command[1024];
    int len = snprintf(command, sizeof(command), "\"%ls\\powercfg.exe\" /devicequery wake_armed", dir);
    if (len <= 0 || len >= sizeof(command)) return 0;
    uint64_t h = peek_win_proc_spawn((uint8_t *)command, len, NULL, 0, NULL, 0);
    if (!h) return 0;
    WinChild *child = (WinChild *)(uintptr_t)h;
    int64_t size = 0;
    if (WaitForSingleObject(child->proc, 3000) == WAIT_OBJECT_0 && peek_win_proc_poll_exit(h) == 0)
        size = peek_win_proc_read_out(h, out, cap);
    peek_win_proc_close(h, 0);
    return size;
}

// Writes tab-separated `mac\tip/prefix\n` lines for active IPv4 adapters with 6-byte MACs.
int64_t peek_win_adapters(uint8_t *out, size_t out_cap) {
    if (!out || out_cap == 0) return 0;
    IP_ADAPTER_ADDRESSES *list = ipv4_adapters();
    size_t pos = 0;
    for (IP_ADAPTER_ADDRESSES *a = list; a; a = a->Next) {
        if (a->OperStatus != IfOperStatusUp || a->PhysicalAddressLength != 6) continue;
        if (a->IfType == IF_TYPE_SOFTWARE_LOOPBACK || a->IfType == IF_TYPE_TUNNEL) continue;
        for (IP_ADAPTER_UNICAST_ADDRESS *u = a->FirstUnicastAddress; u; u = u->Next) {
            if (!u->Address.lpSockaddr || u->Address.lpSockaddr->sa_family != AF_INET) continue;
            struct sockaddr_in *sin = (struct sockaddr_in *)u->Address.lpSockaddr;
            uint32_t ip = ntohl(sin->sin_addr.s_addr);
            if ((ip >> 24) == 127 || (ip >> 16) == 0xa9fe) continue;
            int n = snprintf(
                (char *)out + pos, out_cap - pos,
                "%02x:%02x:%02x:%02x:%02x:%02x\t%u.%u.%u.%u/%u\n",
                a->PhysicalAddress[0], a->PhysicalAddress[1], a->PhysicalAddress[2],
                a->PhysicalAddress[3], a->PhysicalAddress[4], a->PhysicalAddress[5],
                (ip >> 24) & 255, (ip >> 16) & 255, (ip >> 8) & 255, ip & 255,
                (unsigned)u->OnLinkPrefixLength
            );
            if (n > 0 && pos + (size_t)n < out_cap) pos += (size_t)n;
        }
    }
    free(list);
    return (int64_t)pos;
}

static int32_t send_wol(uint32_t local, uint32_t dst_ipv4_host, const uint8_t *pkt, size_t len) {
    if (!pkt || len == 0) return 0;
    SOCKET s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s == INVALID_SOCKET) return 0;
    BOOL on = TRUE;
    struct sockaddr_in src = {0};
    src.sin_family = AF_INET;
    src.sin_addr.s_addr = htonl(local);
    if (bind(s, (const struct sockaddr *)&src, sizeof(src)) ||
        setsockopt(s, SOL_SOCKET, SO_BROADCAST, (const char *)&on, sizeof(on))) {
        closesocket(s);
        return 0;
    }
    struct sockaddr_in dst;
    memset(&dst, 0, sizeof(dst));
    dst.sin_family = AF_INET;
    dst.sin_port = htons(9);
    int ok = 1;
    for (int i = 0; i < 3 && ok; ++i) {
        dst.sin_addr.s_addr = htonl(dst_ipv4_host);
        ok = sendto(s, (const char *)pkt, (int)len, 0, (const struct sockaddr *)&dst, sizeof(dst)) == (int)len;
        dst.sin_addr.s_addr = INADDR_BROADCAST;
        sendto(s, (const char *)pkt, (int)len, 0, (const struct sockaddr *)&dst, sizeof(dst));
        Sleep(50);
    }
    closesocket(s);
    return ok;
}

// A standalone provider has not necessarily run the host's Winsock init.
int32_t peek_win_send_wol(uint32_t local, uint32_t dst, const uint8_t *pkt, size_t len) {
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data)) return 0;
    int ok = send_wol(local, dst, pkt, len);
    WSACleanup();
    return ok;
}

// ---- Windows Processes (NtQuerySystemInformation + TerminateProcess) ----

typedef struct {
    USHORT Length;
    USHORT MaximumLength;
    PWSTR  Buffer;
} PEEK_UNICODE_STRING;

typedef struct {
    ULONG NextEntryOffset;
    ULONG NumberOfThreads;
    int64_t WorkingSetPrivateSize;
    ULONG HardFaultCount;
    ULONG NumberOfThreadsHighWatermark;
    uint64_t CycleTime;
    int64_t CreateTime;
    int64_t UserTime;
    int64_t KernelTime;
    PEEK_UNICODE_STRING ImageName;
    LONG BasePriority;
    uintptr_t UniqueProcessId;
    uintptr_t InheritedFromUniqueProcessId;
    ULONG HandleCount;
    ULONG SessionId;
} PEEK_SYSTEM_PROCESS_INFO;

typedef LONG (NTAPI *fn_NtQuerySystemInformation)(ULONG, PVOID, ULONG, PULONG);

// Writes tab-separated lines: `pid\tppid\tstart\tcpu\tmem\tsession\tname\n`
int64_t peek_win_proc_snapshot(uint8_t *out, size_t out_cap) {
    if (!out || out_cap == 0) return -1;
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return -1;
    fn_NtQuerySystemInformation ntq = (fn_NtQuerySystemInformation)GetProcAddress(ntdll, "NtQuerySystemInformation");
    if (!ntq) return -1;

    ULONG bsz = 512 * 1024;
    uint8_t *buf = (uint8_t *)malloc(bsz);
    if (!buf) return -1;
    LONG status = 0;
    for (int tries = 0; tries < 4; tries++) {
        ULONG need = 0;
        status = ntq(5, buf, bsz, &need);
        if (status == (LONG)0xC0000004L) { // STATUS_INFO_LENGTH_MISMATCH
            bsz = need + 65536;
            free(buf);
            buf = (uint8_t *)malloc(bsz);
            if (!buf) return -1;
            continue;
        }
        break;
    }
    if (status < 0) { free(buf); return -1; }

    size_t pos = 0;
    size_t at = 0;
    while (at + sizeof(PEEK_SYSTEM_PROCESS_INFO) <= bsz) {
        PEEK_SYSTEM_PROCESS_INFO p;
        memcpy(&p, buf + at, sizeof(p));
        uint32_t pid = (uint32_t)p.UniqueProcessId;
        if (pid != 0) {
            char name_utf8[260];
            if (p.ImageName.Buffer && p.ImageName.Length > 0) {
                int wchars = (int)(p.ImageName.Length / 2);
                int n = WideCharToMultiByte(CP_UTF8, 0, p.ImageName.Buffer, wchars, name_utf8, sizeof(name_utf8) - 1, NULL, NULL);
                if (n < 0) n = 0;
                name_utf8[n] = 0;
                for (int k = 0; k < n; k++) {
                    if (name_utf8[k] == '\t' || name_utf8[k] == '\n' || name_utf8[k] == '\r') name_utf8[k] = ' ';
                }
            } else if (pid == 4) {
                strcpy(name_utf8, "System");
            } else {
                snprintf(name_utf8, sizeof(name_utf8), "pid %u", pid);
            }
            int64_t cpu = p.UserTime + p.KernelTime;
            if (cpu < 0) cpu = 0;
            int64_t mem = p.WorkingSetPrivateSize;
            if (mem < 0) mem = 0;
            int n = snprintf(
                (char *)out + pos, out_cap - pos,
                "%u\t%u\t%llu\t%llu\t%llu\t%u\t%s\n",
                pid, (uint32_t)p.InheritedFromUniqueProcessId,
                (unsigned long long)(uint64_t)p.CreateTime,
                (unsigned long long)(uint64_t)cpu,
                (unsigned long long)(uint64_t)mem,
                (unsigned)p.SessionId, name_utf8
            );
            if (n > 0 && pos + (size_t)n < out_cap) pos += (size_t)n;
        }
        if (p.NextEntryOffset == 0) break;
        at += p.NextEntryOffset;
    }
    free(buf);
    return (int64_t)pos;
}

static int is_service_account(HANDLE proc) {
    HANDLE tok = NULL;
    if (!OpenProcessToken(proc, TOKEN_QUERY, &tok)) return 1;
    uint64_t buf[64];
    DWORD len = 0;
    int res = 1;
    if (GetTokenInformation(tok, TokenUser, buf, sizeof(buf), &len)) {
        PSID sid = ((TOKEN_USER *)buf)->User.Sid;
        res = (IsWellKnownSid(sid, WinLocalSystemSid) ||
               IsWellKnownSid(sid, WinLocalServiceSid) ||
               IsWellKnownSid(sid, WinNetworkServiceSid)) ? 1 : 0;
    }
    CloseHandle(tok);
    return res;
}

// Returns 0=ok, 1=already ended, 2=critical/system, 3=system/service policy, 4=access denied
int32_t peek_win_proc_end(uint32_t pid, uint64_t start, uint32_t end_any) {
    if (pid == 0 || pid == 4) return 2;
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, FALSE, pid);
    if (!proc) {
        DWORD err = GetLastError();
        if (err == ERROR_INVALID_PARAMETER) return 1;
        return 4;
    }
    FILETIME cr, ex, kn, us;
    if (!GetProcessTimes(proc, &cr, &ex, &kn, &us)) {
        DWORD err = GetLastError();
        CloseHandle(proc);
        return err == ERROR_INVALID_PARAMETER ? 1 : 4;
    }
    if (ft_u64(cr) != start) {
        CloseHandle(proc);
        return 1;
    }
    BOOL crit = FALSE;
    if (!IsProcessCritical(proc, &crit) || crit) {
        CloseHandle(proc);
        return 2;
    }
    if (!end_any) {
        DWORD sess = 0;
        if (!ProcessIdToSessionId(pid, &sess) || sess == 0 || is_service_account(proc)) {
            CloseHandle(proc);
            return 3;
        }
    }
    BOOL ok = TerminateProcess(proc, 1);
    DWORD err = ok ? 0 : GetLastError();
    CloseHandle(proc);
    return ok ? 0 : (err == ERROR_INVALID_PARAMETER ? 1 : 4);
}

// ---- DXGI Desktop Duplication capture (with GDI first-frame fallback) ----

// Define COM IIDs inline so linking never requires dxguid.lib.
static const GUID PEEK_IID_IDXGIFactory1 = { 0x770aae78, 0xf26f, 0x4dba, { 0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87 } };
static const GUID PEEK_IID_IDXGIOutput1  = { 0x00cddea8, 0x939b, 0x4b83, { 0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc } };
static const GUID PEEK_IID_IDXGIDevice = { 0x54ec77fa, 0x1377, 0x44e6, { 0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c } };
static const GUID PEEK_IID_ID3D11Texture2D = { 0x6f15aaf2, 0xd208, 0x4e89, { 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c } };

#define MAX_WIN_MONITORS 16
// Two refreshes at 60 Hz: a changing screen has given a picture by then.
#define CATCH_UP_MS 35

// What `peek_win_capture_wait` found.
enum { NO_PICTURE = 0, SCREENSHOT = 1, DUPLICATED = 2 };

typedef struct {
    IDXGIAdapter1 *adapter;
    IDXGIOutput1 *output;
    HMONITOR hmon;
    int32_t x, y;
    uint32_t w, h;
    ID3D11Device *dev;
    ID3D11DeviceContext *ctx;
    IDXGIOutputDuplication *dup;
    ID3D11Texture2D *staging;
    DXGI_MODE_ROTATION rotation;
    RECT previous;       // damage on the last successful DXGI picture
    RECT area;           // damage on the one in `staging`, until it is taken
    int waiting;         // what `peek_win_capture_take` is to fetch
    int seeded;          // GDI or duplication has given a picture since the last release
    int no_screenshot;   // the first GDI one failed
    HANDLE opening;      // the thread creating `dev` and `ctx`, which are its own until it ends
    int catch_up;        // what changed while `dev` was being created is still to be looked at
    ULONGLONG dup_since; // when `dup` started, in ms
} WinOutput;

typedef struct {
    WinOutput outs[MAX_WIN_MONITORS];
    uint32_t count;
    int attached;
} WinCapture;

// A desktop switch invalidates the duplication, but the device can stay.
static void end_duplication(WinOutput *o) {
    if (o->staging) { ID3D11Texture2D_Release(o->staging); o->staging = NULL; }
    if (o->dup) { IDXGIOutputDuplication_Release(o->dup); o->dup = NULL; }
    o->seeded = 0;
    o->no_screenshot = 0;
    o->waiting = NO_PICTURE;
    o->catch_up = 0;
}

static void release_output_dup(WinOutput *o) {
    if (o->opening) {
        WaitForSingleObject(o->opening, INFINITE);
        CloseHandle(o->opening);
        o->opening = NULL;
    }
    end_duplication(o);
    if (o->ctx) { ID3D11DeviceContext_Release(o->ctx); o->ctx = NULL; }
    if (o->dev) { ID3D11Device_Release(o->dev); o->dev = NULL; }
}

// Match Rust's monitor numbers: primary first, then left to right.
static int monitor_order(const void *a, const void *b) {
    const WinOutput *l = a, *r = b;
    int lp = !l->x && !l->y, rp = !r->x && !r->y;
    if (lp != rp) return rp - lp;
    if (l->x != r->x) return l->x < r->x ? -1 : 1;
    return (l->y > r->y) - (l->y < r->y);
}

static int bounds_current(const WinOutput *o) {
    MONITORINFO m = { sizeof(m) };
    if (!GetMonitorInfoW(o->hmon, &m)) return 0;
    RECT r = m.rcMonitor;
    return r.left == o->x && r.top == o->y &&
           (uint32_t)(r.right - r.left) == o->w && (uint32_t)(r.bottom - r.top) == o->h;
}

uint64_t peek_win_capture_open(void) {
    WinCapture *c = (WinCapture *)calloc(1, sizeof(WinCapture));
    if (!c) return 0;
    c->attached = GetSystemMetrics(SM_CMONITORS);
    IDXGIFactory1 *factory = NULL;
    if (FAILED(CreateDXGIFactory1(&PEEK_IID_IDXGIFactory1, (void **)&factory)) || !factory) {
        free(c);
        return 0;
    }
    for (UINT ai = 0; c->count < MAX_WIN_MONITORS; ai++) {
        IDXGIAdapter1 *adapter = NULL;
        if (IDXGIFactory1_EnumAdapters1(factory, ai, &adapter) == DXGI_ERROR_NOT_FOUND) break;
        if (!adapter) break;
        for (UINT oi = 0; c->count < MAX_WIN_MONITORS; oi++) {
            IDXGIOutput *out0 = NULL;
            if (IDXGIAdapter1_EnumOutputs(adapter, oi, &out0) == DXGI_ERROR_NOT_FOUND) break;
            if (!out0) break;
            DXGI_OUTPUT_DESC desc;
            memset(&desc, 0, sizeof(desc));
            MONITORINFO m = { sizeof(m) };
            if (SUCCEEDED(IDXGIOutput_GetDesc(out0, &desc)) && desc.AttachedToDesktop &&
                GetMonitorInfoW(desc.Monitor, &m)) {
                IDXGIOutput1 *out1 = NULL;
                if (SUCCEEDED(IDXGIOutput_QueryInterface(out0, &PEEK_IID_IDXGIOutput1, (void **)&out1)) && out1) {
                    WinOutput *slot = &c->outs[c->count++];
                    IDXGIAdapter1_AddRef(adapter);
                    slot->adapter = adapter;
                    slot->output = out1;
                    slot->hmon = desc.Monitor;
                    slot->x = m.rcMonitor.left;
                    slot->y = m.rcMonitor.top;
                    slot->w = (uint32_t)(m.rcMonitor.right - m.rcMonitor.left);
                    slot->h = (uint32_t)(m.rcMonitor.bottom - m.rcMonitor.top);
                }
            }
            IDXGIOutput_Release(out0);
        }
        IDXGIAdapter1_Release(adapter);
    }
    IDXGIFactory1_Release(factory);
    qsort(c->outs, c->count, sizeof(WinOutput), monitor_order);
    return (uint64_t)(uintptr_t)c;
}

uint32_t peek_win_monitor_count(uint64_t handle) {
    if (!handle) return 0;
    return ((WinCapture *)(uintptr_t)handle)->count;
}

int32_t peek_win_monitor_bounds(uint64_t handle, uint32_t idx, int32_t *out4) {
    if (!handle || !out4) return 0;
    WinCapture *c = (WinCapture *)(uintptr_t)handle;
    if (idx >= c->count) return 0;
    out4[0] = c->outs[idx].x;
    out4[1] = c->outs[idx].y;
    out4[2] = (int32_t)c->outs[idx].w;
    out4[3] = (int32_t)c->outs[idx].h;
    return 1;
}

static DWORD WINAPI open_device(LPVOID param) {
    WinOutput *o = (WinOutput *)param;
    HRESULT hr = D3D11CreateDevice(
        (IDXGIAdapter *)o->adapter, D3D_DRIVER_TYPE_UNKNOWN, NULL,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT, NULL, 0, D3D11_SDK_VERSION,
        &o->dev, NULL, &o->ctx
    );
    // Best effort, as in Rust. Raising priority may require elevation.
    IDXGIDevice *dxgi = NULL;
    if (SUCCEEDED(hr) && SUCCEEDED(ID3D11Device_QueryInterface(o->dev, &PEEK_IID_IDXGIDevice, (void **)&dxgi))) {
        IDXGIDevice_SetGPUThreadPriority(dxgi, 7);
        IDXGIDevice_Release(dxgi);
    }
    return 0;
}

// Creating the device takes about 200 ms, so a thread does it, and the server
// goes on meanwhile. Returns 1 once duplication runs, 0 while the device is
// being created, -1 on error.
static int ensure_dup(WinOutput *o) {
    if (o->dup) return 1;
    // The worker owns dev and ctx until the wait below succeeds.
    if (!o->opening && !o->dev) {
        o->opening = CreateThread(NULL, 0, open_device, o, 0, NULL);
        return o->opening ? 0 : -1;
    }
    if (o->opening) {
        if (WaitForSingleObject(o->opening, 0) != WAIT_OBJECT_0) return 0;
        CloseHandle(o->opening);
        o->opening = NULL;
    }
    if (!o->dev || !o->ctx) { release_output_dup(o); return -1; }
    // Here and not in the thread: it takes under a millisecond, and the desktop
    // it needs is the one this thread follows.
    HRESULT hr = IDXGIOutput1_DuplicateOutput(o->output, (IUnknown *)o->dev, &o->dup);
    if (FAILED(hr) || !o->dup) { release_output_dup(o); return -1; }
    DXGI_OUTDUPL_DESC desc;
    IDXGIOutputDuplication_GetDesc(o->dup, &desc);
    o->rotation = desc.Rotation;
    o->catch_up = 1;
    o->dup_since = GetTickCount64();
    return 1;
}

static int64_t gdi_grab(WinOutput *o, uint8_t *out, size_t out_cap) {
    size_t need = (size_t)o->w * (size_t)o->h * 4u;
    if (need > out_cap) return -1;
    HDC screen = GetDC(NULL);
    if (!screen) return -1;
    HDC mem = CreateCompatibleDC(screen);
    BITMAPINFO bi;
    memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = (LONG)o->w;
    bi.bmiHeader.biHeight = -(LONG)o->h; // top-down BGRX
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    void *pixels = NULL;
    HBITMAP bmp = CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &pixels, NULL, 0);
    if (!mem || !bmp) {
        if (bmp) DeleteObject(bmp);
        if (mem) DeleteDC(mem);
        ReleaseDC(NULL, screen);
        return -1;
    }
    HGDIOBJ prev = SelectObject(mem, bmp);
    BOOL copied = prev && BitBlt(mem, 0, 0, (int)o->w, (int)o->h, screen, o->x, o->y, SRCCOPY | CAPTUREBLT)
                       && GdiFlush();
    if (copied) memcpy(out, pixels, need);
    if (prev) SelectObject(mem, prev);
    DeleteObject(bmp);
    DeleteDC(mem);
    ReleaseDC(NULL, screen);
    return copied ? (int64_t)need : -1;
}

// Duplication returns the unrotated surface. GDI already gives upright pixels.
static void rotate_frame(const WinOutput *o, uint32_t *out, const D3D11_MAPPED_SUBRESOURCE *map) {
    const uint32_t *src = map->pData;
    size_t pitch = map->RowPitch / 4;
    for (uint32_t y = 0; y < o->h; y++) {
        for (uint32_t x = 0; x < o->w; x++) {
            if (o->rotation == DXGI_MODE_ROTATION_ROTATE90)
                *out++ = src[(o->w - 1 - x) * pitch + y];
            else if (o->rotation == DXGI_MODE_ROTATION_ROTATE270)
                *out++ = src[x * pitch + o->h - 1 - y];
            else
                *out++ = src[(o->h - 1 - y) * pitch + o->w - 1 - x];
        }
    }
}

// Screen compares the enclosing rectangle. Include move destinations as
// well as dirty pixels, taking both directly from the new texture. If the
// metadata is missing, too large or invalid, take the whole picture.
static RECT frame_damage(WinOutput *o, RECT full) {
    DXGI_OUTDUPL_MOVE_RECT moves[64];
    RECT dirty[64], area = {0};
    UINT nm, nd;
    if (FAILED(IDXGIOutputDuplication_GetFrameMoveRects(o->dup, sizeof(moves), moves, &nm)) ||
        FAILED(IDXGIOutputDuplication_GetFrameDirtyRects(o->dup, sizeof(dirty), dirty, &nd)) ||
        nm > sizeof(moves) || nm % sizeof(*moves) || nd > sizeof(dirty) || nd % sizeof(*dirty))
        return full;
    for (UINT i = 0; i < nm / sizeof(*moves); i++)
        UnionRect(&area, &area, &moves[i].DestinationRect);
    for (UINT i = 0; i < nd / sizeof(*dirty); i++)
        UnionRect(&area, &area, &dirty[i]);
    if (!IntersectRect(&area, &area, &full)) return full;
    return area;
}

static void copy_frame(const WinOutput *o, uint8_t *out, const D3D11_MAPPED_SUBRESOURCE *map, RECT area) {
    // The back buffer is two pictures old. Staging is current everywhere,
    // so read both changes from it. Only this picture's damage needs diffing.
    RECT copy;
    UnionRect(&copy, &area, &o->previous);
    size_t left = (size_t)copy.left * 4, bytes = (size_t)(copy.right - copy.left) * 4;
    for (LONG y = copy.top; y < copy.bottom; y++) {
        memcpy(out + (size_t)y * o->w * 4 + left,
               (const uint8_t *)map->pData + (size_t)y * map->RowPitch + left, bytes);
    }
}

// Whether monitor `idx` has a picture to take, without needing memory for one:
// 0 when nothing is new, -1 on error (re-open), otherwise one that
// `peek_win_capture_take` is to fetch before the next call.
int32_t peek_win_capture_wait(uint64_t handle, uint32_t idx) {
    if (!handle) return -1;
    WinCapture *c = (WinCapture *)(uintptr_t)handle;
    if (idx >= c->count) return -1;
    WinOutput *o = &c->outs[idx];
    o->waiting = NO_PICTURE;

    // A mode change while idle cannot invalidate a duplication we dropped.
    if (!o->dup && !o->opening) {
        if (c->attached != GetSystemMetrics(SM_CMONITORS)) return -1;
        for (uint32_t i = 0; i < c->count; i++) {
            if (!bounds_current(&c->outs[i])) return -1;
        }
    }

    // A screenshot takes some 40 ms, the device about 200: show one first, and
    // start on the device with the next call.
    if (!o->seeded && !o->no_screenshot) return o->waiting = SCREENSHOT;
    int ready = ensure_dup(o);
    if (ready <= 0) return ready;

    DXGI_OUTDUPL_FRAME_INFO info;
    IDXGIResource *res = NULL;
    HRESULT hr = IDXGIOutputDuplication_AcquireNextFrame(o->dup, 0, &info, &res);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
        // Duplication only tells of changes after it started. What changed
        // between the screenshot and then, on a screen still since, takes
        // another screenshot.
        if (o->catch_up && GetTickCount64() - o->dup_since >= CATCH_UP_MS) {
            o->catch_up = 0;
            return o->waiting = SCREENSHOT;
        }
        return 0;
    }
    if (hr == DXGI_ERROR_ACCESS_LOST) {
        // Input may have moved already. Try the new desktop immediately,
        // checking for a mode change before the next screenshot.
        peek_win_desktop_follow();
        end_duplication(o);
        return 0;
    }
    if (FAILED(hr) || !res) return -1;

    // The first frame of a duplication is black, and one for the pointer alone
    // is no news: neither was presented.
    if (info.LastPresentTime.QuadPart == 0) {
        IDXGIResource_Release(res);
        IDXGIOutputDuplication_ReleaseFrame(o->dup);
        return 0;
    }

    ID3D11Texture2D *tex = NULL;
    hr = IDXGIResource_QueryInterface(res, &PEEK_IID_ID3D11Texture2D, (void **)&tex);
    IDXGIResource_Release(res);
    if (FAILED(hr) || !tex) {
        IDXGIOutputDuplication_ReleaseFrame(o->dup);
        return -1;
    }

    D3D11_TEXTURE2D_DESC td;
    ID3D11Texture2D_GetDesc(tex, &td);
    int swap = o->rotation == DXGI_MODE_ROTATION_ROTATE90 || o->rotation == DXGI_MODE_ROTATION_ROTATE270;
    if (td.Width != (swap ? o->h : o->w) || td.Height != (swap ? o->w : o->h)) {
        ID3D11Texture2D_Release(tex);
        IDXGIOutputDuplication_ReleaseFrame(o->dup);
        return -1;
    }
    // The first real frame must replace GDI in full, even if DXGI reports
    // only a tiny change made since duplication started.
    RECT full = { 0, 0, (LONG)o->w, (LONG)o->h };
    RECT area = full;
    if (o->staging && o->rotation == DXGI_MODE_ROTATION_IDENTITY && info.TotalMetadataBufferSize)
        area = frame_damage(o, full);
    if (!o->staging) {
        o->previous = full;
        td.Usage = D3D11_USAGE_STAGING;
        td.BindFlags = 0;
        td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        td.MiscFlags = 0;
        if (FAILED(ID3D11Device_CreateTexture2D(o->dev, &td, NULL, &o->staging))) {
            o->staging = NULL;
            ID3D11Texture2D_Release(tex);
            IDXGIOutputDuplication_ReleaseFrame(o->dup);
            return -1;
        }
    }

    if (EqualRect(&area, &full)) {
        ID3D11DeviceContext_CopyResource(o->ctx, (ID3D11Resource *)o->staging, (ID3D11Resource *)tex);
    } else {
        D3D11_BOX box = { area.left, area.top, 0, area.right, area.bottom, 1 };
        ID3D11DeviceContext_CopySubresourceRegion(o->ctx, (ID3D11Resource *)o->staging, 0,
            box.left, box.top, 0, (ID3D11Resource *)tex, 0, &box);
    }
    ID3D11Texture2D_Release(tex);
    if (FAILED(IDXGIOutputDuplication_ReleaseFrame(o->dup))) return -1;
    o->area = area;
    return o->waiting = DUPLICATED;
}

// Fetch what was waiting as BGRX into `out` (tight stride `w * 4`).
// Returns 1 with the part that changed in `damage`, 0 when there is no picture
// after all, -1 on error (re-open).
int32_t peek_win_capture_take(uint64_t handle, uint32_t idx, uint8_t *out, size_t out_cap, uint32_t *damage) {
    if (!handle || !out) return -1;
    WinCapture *c = (WinCapture *)(uintptr_t)handle;
    if (idx >= c->count) return -1;
    WinOutput *o = &c->outs[idx];
    int waiting = o->waiting;
    o->waiting = NO_PICTURE;
    if (waiting == NO_PICTURE) return 0;
    if ((size_t)o->w * (size_t)o->h * 4u > out_cap) return -1;

    RECT area = { 0, 0, (LONG)o->w, (LONG)o->h };
    if (waiting == SCREENSHOT) {
        if (gdi_grab(o, out, out_cap) <= 0) {
            // Where a first one fails, duplication may still work.
            if (o->seeded || o->no_screenshot) return -1;
            o->no_screenshot = 1;
            return 0;
        }
    } else {
        D3D11_MAPPED_SUBRESOURCE map;
        if (FAILED(ID3D11DeviceContext_Map(o->ctx, (ID3D11Resource *)o->staging, 0, D3D11_MAP_READ, 0, &map))) return -1;
        area = o->area;
        if (o->rotation >= DXGI_MODE_ROTATION_ROTATE90) {
            rotate_frame(o, (uint32_t *)out, &map);
        } else {
            copy_frame(o, out, &map, area);
        }
        o->previous = area;
        ID3D11DeviceContext_Unmap(o->ctx, (ID3D11Resource *)o->staging, 0);
        o->catch_up = 0;
    }
    o->seeded = 1;
    damage[0] = area.left;
    damage[1] = area.top;
    damage[2] = area.right - area.left;
    damage[3] = area.bottom - area.top;
    return 1;
}

void peek_win_capture_release(uint64_t handle, int32_t keep) {
    if (!handle) return;
    WinCapture *c = (WinCapture *)(uintptr_t)handle;
    for (uint32_t i = 0; i < c->count; i++) {
        if (keep) end_duplication(&c->outs[i]);
        else release_output_dup(&c->outs[i]);
    }
}

void peek_win_capture_close(uint64_t handle) {
    if (!handle) return;
    WinCapture *c = (WinCapture *)(uintptr_t)handle;
    for (uint32_t i = 0; i < c->count; i++) {
        release_output_dup(&c->outs[i]);
        if (c->outs[i].output) IDXGIOutput1_Release(c->outs[i].output);
        if (c->outs[i].adapter) IDXGIAdapter1_Release(c->outs[i].adapter);
    }
    free(c);
}

#endif // _WIN32
