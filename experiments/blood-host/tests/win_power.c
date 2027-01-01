// Synthetic Windows provider checks. Build like win_capture.c.
// Replace Win32 calls at compile time. Never target a running process.
#define UNICODE
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <powrprof.h>
#include <assert.h>
#include <stdio.h>
static int critical, session, service, ended, denied, times_ok = 1;
static HANDLE fake_open(DWORD access, BOOL inherit, DWORD pid) {
    assert(pid != 0 && pid != 4 && !inherit);
    assert(access == (PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE));
    SetLastError(ERROR_ACCESS_DENIED);
    return denied ? NULL : (HANDLE)123;
}
static BOOL fake_end(HANDLE h, UINT code) {
    assert(h == (HANDLE)123 && code == 1);
    ended++;
    return TRUE;
}
#define OpenProcess fake_open
#define GetProcessTimes(h,c,e,k,u) (*(c) = (FILETIME){42,0}, times_ok)
#define IsProcessCritical(h,c) (*(c) = critical > 0, critical >= 0)
#define ProcessIdToSessionId(p,s) (*(s) = session, session >= 0)
#define OpenProcessToken(h,a,t) (*(t) = (HANDLE)124, service >= 0)
#define GetTokenInformation(h,c,b,n,l) (((TOKEN_USER *)(b))->User.Sid = NULL, service != 2)
#define IsWellKnownSid(s,k) (service == 1)
#define TerminateProcess fake_end
#define CloseHandle(h) TRUE
static int sends, bind_error, send_error, closed, pauses;
static int fake_bind(const struct sockaddr_in *a) {
    assert(a->sin_family == AF_INET && !a->sin_port && ntohl(a->sin_addr.s_addr) == 0xc0a80103);
    return bind_error;
}
static int fake_send(const struct sockaddr_in *a, int len) {
    assert(ntohs(a->sin_port) == 9 && len == 102);
    assert(ntohl(a->sin_addr.s_addr) == (sends % 2 ? INADDR_BROADCAST : 0xc0a801ff));
    sends++;
    return send_error ? -1 : len;
}
#define socket(a,b,c) 7
#define bind(s,a,n) fake_bind((const struct sockaddr_in *)(a))
#define setsockopt(s,l,o,v,n) (assert(l == SOL_SOCKET && o == SO_BROADCAST && *(v)), 0)
#define sendto(s,p,n,f,a,z) fake_send((const struct sockaddr_in *)(a),n)
#define closesocket(s) (++closed)
#define Sleep(ms) (assert((ms) == 50), ++pauses)
#include "../c/win_platform.c"

static void broadcasts(void) {
    uint8_t packet[102] = {0};
    bind_error = 1;
    assert(!peek_win_send_wol(0xc0a80103,0xc0a801ff,packet,102) && !sends && closed == 1);
    bind_error = 0;
    send_error = 1;
    assert(!peek_win_send_wol(0xc0a80103,0xc0a801ff,packet,102) && sends == 2 && closed == 2);
    send_error = 0;
    assert(peek_win_send_wol(0xc0a80103,0xc0a801ff,packet,102) && sends == 8 && closed == 3 && pauses == 4);
}

static void processes(void) {
    assert(peek_win_proc_end(0,42,1) == 2 && peek_win_proc_end(4,42,1) == 2);
    denied = 1;
    assert(peek_win_proc_end(7,42,1) == 4);
    denied = 0;
    times_ok = 0;
    assert(peek_win_proc_end(7,42,1) == 4);
    times_ok = 1;
    assert(peek_win_proc_end(7,43,1) == 1);
    for (critical = -1; critical <= 1; critical += 2)
        assert(peek_win_proc_end(7,42,1) == 2);
    critical = 0;
    for (session = -1; session <= 0; session++)
        assert(peek_win_proc_end(7,42,0) == 3);
    for (service = -1; service <= 2; service++)
        if (service) assert(peek_win_proc_end(7,42,0) == 3);
    assert(!ended);
    session = 0;
    assert(!peek_win_proc_end(7,42,1) && ended == 1);
    session = 1;
    service = 0;
    assert(!peek_win_proc_end(2,42,0) && ended == 2);
}

int main(void) {
    processes();
    broadcasts();
    puts("Windows provider fakes passed");
}
