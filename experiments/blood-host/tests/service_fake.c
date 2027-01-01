// Compile as a standalone Windows test. No live SCM, token, process,
// session, or desktop operation. Replace the boundary before including it.
#define UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <wtsapi32.h>
#include <shlobj.h>
#include <stdint.h>
#include <stdio.h>
#include <assert.h>
#include <stdlib.h>

static volatile LONG epoch = 1, g_stop_requested;
static BOOL console_child;
static DWORD session, reported;
static int fail, stage, killed, starts, query, stop, acked;
typedef struct { HANDLE proc, job, in_w, out_r, err_r, starting[4]; ULONGLONG start_by; } WinChild;
static uint32_t desktop_tag(const wchar_t *name) { return 1; }
static void close_h(HANDLE *h) { *h = NULL; }
static int peek_win_is_system(void) { return 0; }
static int desk_name(HDESK d, wchar_t *s, DWORD n) { return 0; }
static int utf8_to_wide(const uint8_t *cmd, size_t n, wchar_t *wide, int cap) {
    wcscpy_s(wide, cap, L"fake");
    return 4;
}

static BOOL create_fake(BOOL inherit, DWORD flags, wchar_t *env, STARTUPINFOW *si, PROCESS_INFORMATION *pi) {
    assert(!inherit && (flags & CREATE_SUSPENDED) && (flags & CREATE_UNICODE_ENVIRONMENT));
    assert(!wcscmp(si->lpDesktop, L"winsta0\\default"));
    assert(!wcsncmp(env, L"PATH=", 5));
    env += wcslen(env) + 1;
    assert(!wcsncmp(env, L"PEEK_SCREEN_PIPE=", 17));
    DWORD pid;
    HANDLE a,b,c,d;
    assert(swscanf_s(env+17, L"%lu:%p:%p:%p:%p", &pid,&a,&b,&c,&d) == 5);
    assert(stage == 1);
    stage = 2;
    pi->hProcess = pi->hThread = (HANDLE)1;
    return fail != 2;
}

static BOOL query_fake(SERVICE_STATUS *s) {
    s->dwCurrentState = query++ == 0 ? SERVICE_RUNNING :
        (query == 2 || fail == 7 ? SERVICE_STOP_PENDING : SERVICE_STOPPED);
    return TRUE;
}

static ULONGLONG clock_fake(void) { static ULONGLONG tick; return tick += 1000; }
#define GetTickCount64 clock_fake
#define Sleep(ms) ((void)0)
#define SetServiceStatus(h,s) (reported=(s)->dwCurrentState, TRUE)
static DWORD active_session(void) { return session; }
#define WTSGetActiveConsoleSessionId() active_session()
#define OpenSCManagerW(...) ((SC_HANDLE)1)
#define OpenServiceW(...) ((SC_HANDLE)1)
#define CloseServiceHandle(h) TRUE
#define QueryServiceStatus(h,s) query_fake(s)
#define ControlService(h,c,s) (assert((c)==SERVICE_CONTROL_STOP),stop++,TRUE)
#define StartServiceW(...) (assert(stop && query>=3),starts++,TRUE)
#define CreateJobObjectW(...) ((HANDLE)1)
#define CreateEventW(...) ((HANDLE)2)
#define OpenProcessToken(...) TRUE
#define LookupPrivilegeValueW(...) TRUE
#define AdjustTokenPrivileges(...) (SetLastError(0),TRUE)
#define DuplicateTokenEx(...) TRUE
#define SetTokenInformation(t,k,v,n) (assert(*(DWORD*)(v)==session),stage=1,fail!=1)
#define SetInformationJobObject(h,k,l,n) ((l)->BasicLimitInformation.LimitFlags == JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
#define CreatePipe(a,b,s,n) (assert(!(s)),*(a)=(HANDLE)3,*(b)=(HANDLE)4,TRUE)
#define SetNamedPipeHandleState(...) TRUE
#define CreateProcessAsUserW(tok,img,line,a,b,inherit,flags,env,cwd,si,pi) create_fake(inherit,flags,env,si,pi)
#define AssignProcessToJobObject(h,p) (assert(stage==2),stage=3,fail!=3)
#define ResumeThread(t) (assert(stage==3),stage=4,fail==4?(DWORD)-1:0)
#define WaitForMultipleObjects(...) WAIT_OBJECT_0
#define WaitForSingleObject(h,ms) ((h)==(HANDLE)2&&!acked?WAIT_TIMEOUT:WAIT_OBJECT_0)
#define TerminateProcess(...) (killed++)
#include "../c/win_service.h"

int main(void) {
    scm = (SERVICE_STATUS_HANDLE)1;
    session = 0xffffffff;
    assert((DWORD)peek_win_console() == 0);
    assert(!peek_win_console_spawn(NULL, 0, 0));
    session = 7;
    uint64_t now = peek_win_console();
    assert((DWORD)now == 7);
    WTSSESSION_NOTIFICATION notice = {sizeof(notice), 7}, other = {sizeof(other), 9};
    // A lock, an unlock, and another person's session leave the child alone.
    control(SERVICE_CONTROL_SESSIONCHANGE, WTS_SESSION_LOCK, &notice, NULL);
    control(SERVICE_CONTROL_SESSIONCHANGE, WTS_SESSION_UNLOCK, &notice, NULL);
    control(SERVICE_CONTROL_SESSIONCHANGE, WTS_SESSION_LOGOFF, &other, NULL);
    assert(peek_win_console() == now);
    control(SERVICE_CONTROL_SESSIONCHANGE, WTS_SESSION_LOGOFF, &notice, NULL);
    assert((DWORD)peek_win_console() == 0);
    control(SERVICE_CONTROL_SESSIONCHANGE, WTS_SESSION_LOGON, &other, NULL);
    assert(peek_win_console() == 7);
    assert(!peek_win_console_spawn(NULL, 0, 8));
    for (fail=0; fail<=4; fail++) {
        stage = killed = 0;
        WinChild *c = (WinChild *)(uintptr_t)peek_win_console_spawn(NULL, 0, 7);
        assert(stage == (fail && fail < 4 ? fail : 4));
        assert((c != NULL) == !fail);
        assert(killed == (fail >= 3));
        free(c);
    }
    // The launch does not wait. The child's pipe ends stay until it has them,
    // and a child that never takes them is ended.
    for (fail=acked=0; acked<=1; acked++) {
        stage = killed = 0;
        WinChild *c = (WinChild *)(uintptr_t)peek_win_console_spawn(NULL, 0, 7);
        assert(c && c->starting[0] && c->starting[3] == (HANDLE)2);
        console_started(c);
        assert(!killed && (c->starting[0] == NULL) == acked);
        for (int i=0; i<9; i++) console_started(c);
        assert(killed == !acked && !c->starting[0] && !c->starting[3]);
        free(c);
    }
    for (fail=6; fail<=7; ++fail) {
        query = stop = starts = 0;
        assert(peek_win_service_restart() == (fail == 6));
        assert(stop == 1 && starts == (fail == 6));
    }
    report_status(SERVICE_RUNNING);
    assert(reported == SERVICE_RUNNING);
    control(SERVICE_CONTROL_STOP, 0, NULL, NULL);
    assert(g_stop_requested && reported == SERVICE_STOP_PENDING);
    report_status(SERVICE_STOPPED);
    assert(reported == SERVICE_STOPPED);
    puts("ok: simulated launch, failures, session, stop and restart");
}
