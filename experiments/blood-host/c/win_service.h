// Included by win_platform.c for the WinChild transport and stop flag.
#include <aclapi.h>
#include <wtsapi32.h>
#include <shlobj.h>

static const wchar_t service_name[] = L"peek-blood";
static SERVICE_STATUS_HANDLE scm;
static HANDLE registered, finished, dispatcher;
static SRWLOCK status_lock = SRWLOCK_INIT;
static DWORD state = SERVICE_START_PENDING;
static volatile LONG ending_session;
static volatile LONG64 ending_until;

static BOOL report_status(DWORD next) {
    AcquireSRWLockExclusive(&status_lock);
    if (next && (state != SERVICE_STOP_PENDING || next == SERVICE_STOPPED)) state = next;
    SERVICE_STATUS s = {0};
    s.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    s.dwCurrentState = state;
    if (state == SERVICE_RUNNING)
        s.dwControlsAccepted = SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN |
                               SERVICE_ACCEPT_SESSIONCHANGE;
    if (state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING) {
        s.dwCheckPoint = 1;
        s.dwWaitHint = 30000;
    }
    BOOL ok = SetServiceStatus(scm, &s);
    ReleaseSRWLockExclusive(&status_lock);
    return ok;
}

static DWORD WINAPI control(DWORD code, DWORD event, void *data, void *ctx) {
    switch (code) {
    case SERVICE_CONTROL_STOP:
    case SERVICE_CONTROL_SHUTDOWN:
        report_status(SERVICE_STOP_PENDING);
        InterlockedExchange(&g_stop_requested, 1);
        break;
    case SERVICE_CONTROL_SESSIONCHANGE: {
        // Locks, sleep and other people's sessions are for the screen child,
        // which watches them itself. Only the end of the console's ends it.
        DWORD id = data ? ((WTSSESSION_NOTIFICATION *)data)->dwSessionId : 0;
        if (!id) break;
        if (event == WTS_SESSION_LOGOFF && id == WTSGetActiveConsoleSessionId()) {
            InterlockedExchange(&ending_session, id);
            InterlockedExchange64(&ending_until, GetTickCount64() + 2000);
        } else if (event == WTS_SESSION_LOGON && id == (DWORD)ending_session) {
            InterlockedExchange64(&ending_until, 0);
        }
        break;
    }
    case SERVICE_CONTROL_INTERROGATE: report_status(0); break;
    default: return ERROR_CALL_NOT_IMPLEMENTED;
    }
    return NO_ERROR;
}

static void WINAPI service_main(DWORD argc, LPWSTR *argv) {
    scm = RegisterServiceCtrlHandlerExW(service_name, control, NULL);
    if (!scm || !report_status(SERVICE_START_PENDING)) return;
    SetEvent(registered);
    WaitForSingleObject(finished, INFINITE);
    report_status(SERVICE_STOPPED);
}

static DWORD WINAPI dispatch(void *unused) {
    SERVICE_TABLE_ENTRYW table[] = {{(LPWSTR)service_name, service_main}, {NULL, NULL}};
    return StartServiceCtrlDispatcherW(table) ? 0 : GetLastError();
}

// SCM supplies the machine environment. Do not propagate test overrides,
// a user PATH, or a shared temporary directory to privileged workers.
static BOOL service_environment(void) {
    wchar_t sys[MAX_PATH], program[MAX_PATH], data[MAX_PATH], exe[MAX_PATH];
    if (!GetSystemDirectoryW(sys, MAX_PATH) ||
        FAILED(SHGetFolderPathW(NULL, CSIDL_PROGRAM_FILES, NULL, 0, program)) ||
        FAILED(SHGetFolderPathW(NULL, CSIDL_COMMON_APPDATA, NULL, 0, data)) ||
        wcscat_s(program, MAX_PATH, L"\\peek-blood\\peek-blood.exe") ||
        !GetModuleFileNameW(NULL, exe, MAX_PATH) || _wcsicmp(program, exe)) return FALSE;
    if (!SetEnvironmentVariableW(L"ProgramData", data) ||
        wcscat_s(data, MAX_PATH, L"\\peek-blood")) return FALSE;
    SetEnvironmentVariableW(L"PEEK_CONFIG_DIR", NULL);
    return SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_APPLICATION_DIR) &&
           SetCurrentDirectoryW(sys) && SetEnvironmentVariableW(L"PATH", sys) &&
           SetEnvironmentVariableW(L"PEEK_UPDATE_TARGET", program) &&
           SetEnvironmentVariableW(L"TEMP", data) && SetEnvironmentVariableW(L"TMP", data);
}

int32_t peek_win_service_begin(void) {
    DWORD id;
    if (!peek_win_is_system() || !ProcessIdToSessionId(GetCurrentProcessId(), &id) || id || !service_environment())
        return 0;
    registered = CreateEventW(NULL, TRUE, FALSE, NULL);
    finished = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!registered || !finished) return 0;
    dispatcher = CreateThread(NULL, 0, dispatch, NULL, 0, NULL);
    HANDLE wait[] = {registered, dispatcher};
    return dispatcher && WaitForMultipleObjects(2, wait, FALSE, 20000) == WAIT_OBJECT_0;
}

int32_t peek_win_service_ready(void) { return report_status(SERVICE_RUNNING); }

int32_t peek_win_service_end(void) {
    SetEvent(finished);
    return WaitForSingleObject(dispatcher, 10000) == WAIT_OBJECT_0;
}

int32_t peek_win_has_service(void) {
    SC_HANDLE mgr = OpenSCManagerW(NULL, NULL, SC_MANAGER_CONNECT);
    if (!mgr) return -1;
    SC_HANDLE svc = OpenServiceW(mgr, service_name, SERVICE_QUERY_STATUS);
    int result = svc ? 1 : (GetLastError() == ERROR_SERVICE_DOES_NOT_EXIST ? 0 : -1);
    if (svc) CloseServiceHandle(svc);
    CloseServiceHandle(mgr);
    return result;
}

int32_t peek_win_service_restart(void) {
    SC_HANDLE mgr = OpenSCManagerW(NULL, NULL, SC_MANAGER_CONNECT);
    if (!mgr) return 0;
    SC_HANDLE svc = OpenServiceW(mgr, service_name, SERVICE_QUERY_STATUS | SERVICE_STOP | SERVICE_START);
    CloseServiceHandle(mgr);
    if (!svc) return 0;
    SERVICE_STATUS s;
    BOOL ok = FALSE;
    ULONGLONG until = GetTickCount64() + 30000;
    if (QueryServiceStatus(svc, &s) && s.dwCurrentState == SERVICE_RUNNING)
        ControlService(svc, SERVICE_CONTROL_STOP, &s);
    while (GetTickCount64() < until && QueryServiceStatus(svc, &s)) {
        if (s.dwCurrentState == SERVICE_STOPPED) {
            ok = StartServiceW(svc, 0, NULL);
            break;
        }
        if (s.dwCurrentState != SERVICE_STOP_PENDING) break;
        Sleep(100);
    }
    CloseServiceHandle(svc);
    return ok;
}

// Reject planted directories, including ones whose owner could rewrite the DACL.
// Created by the elevated installer with a protected, inheritable allowlist.
int32_t peek_win_machine_safe(const uint8_t *path, size_t n) {
    wchar_t wide[4096];
    if (!n || n >= 4096 || utf8_to_wide(path, n, wide, 4096) <= 0) return 0;
    HANDLE h = CreateFileW(wide, READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (h == INVALID_HANDLE_VALUE) return 0;
    BY_HANDLE_FILE_INFORMATION info;
    PSID owner;
    PACL acl;
    PSECURITY_DESCRIPTOR sd = NULL;
    BOOL ok = GetFileInformationByHandle(h, &info) &&
        (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) == FILE_ATTRIBUTE_DIRECTORY &&
        GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                        &owner, NULL, &acl, NULL, &sd) == ERROR_SUCCESS && acl &&
        (IsWellKnownSid(owner, WinLocalSystemSid) || IsWellKnownSid(owner, WinBuiltinAdministratorsSid));
    SECURITY_DESCRIPTOR_CONTROL bits;
    DWORD revision;
    ok = ok && GetSecurityDescriptorControl(sd, &bits, &revision) && (bits & SE_DACL_PROTECTED);
    for (DWORD i = 0; ok && i < acl->AceCount; ++i) {
        ACCESS_ALLOWED_ACE *a;
        ok = GetAce(acl, i, (void **)&a) && a->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
            (IsWellKnownSid(&a->SidStart, WinLocalSystemSid) || IsWellKnownSid(&a->SidStart, WinBuiltinAdministratorsSid));
    }
    if (sd) LocalFree(sd);
    CloseHandle(h);
    return ok;
}

// The session at the screen and keyboard, 0 while there is none.
uint64_t peek_win_console(void) {
    DWORD id = WTSGetActiveConsoleSessionId();
    if (id == (DWORD)ending_session && GetTickCount64() < (ULONGLONG)ending_until) id = 0;
    return id == 0xffffffff ? 0 : id;
}

// Keep windows and hooks off the thread which calls SetThreadDesktop.
static LRESULT CALLBACK notify_window(HWND w, UINT m, WPARAM a, LPARAM b) {
    if (m == WM_WTSSESSION_CHANGE || m == WM_POWERBROADCAST) InterlockedIncrement(&epoch);
    return DefWindowProcW(w, m, a, b);
}

static void CALLBACK switched(HWINEVENTHOOK hook, DWORD ev, HWND w, LONG obj, LONG child, DWORD tid, DWORD time) {
    InterlockedIncrement(&epoch);
}

static DWORD WINAPI notifications(void *unused) {
    WNDCLASSW cls = {0};
    cls.lpfnWndProc = notify_window;
    cls.lpszClassName = L"peek-blood-notifications";
    cls.hInstance = GetModuleHandleW(NULL);
    if (!RegisterClassW(&cls)) return 1;
    HWND w = CreateWindowExW(0, cls.lpszClassName, L"", 0, 0,0,0,0,NULL,NULL,cls.hInstance,NULL);
    if (!w) return 1;
    WTSRegisterSessionNotification(w, NOTIFY_FOR_THIS_SESSION);
    SetWinEventHook(EVENT_SYSTEM_DESKTOPSWITCH, EVENT_SYSTEM_DESKTOPSWITCH, NULL, switched,
                    0, 0, WINEVENT_OUTOFCONTEXT);
    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) DispatchMessageW(&msg);
    return 0;
}

int32_t peek_win_watch_desktop(void) {
    HANDLE t = CreateThread(NULL, 0, notifications, NULL, 0, NULL);
    if (!t) return 0;
    CloseHandle(t);
    return 1;
}

uint64_t peek_win_desktop_epoch(void) {
    DWORD id;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &id) || !id || id != WTSGetActiveConsoleSessionId()) return 0;
    HDESK input = OpenInputDesktop(0, FALSE, GENERIC_ALL);
    if (!input) return 0;
    wchar_t name[128] = {0};
    BOOL ok = desk_name(input, name, sizeof(name));
    CloseDesktop(input);
    if (!ok) return 0;
    // A screensaver or another program may have a desktop of its own.
    if (!console_child && !_wcsicmp(name, L"Winlogon")) return 0;
    return ((uint64_t)(DWORD)InterlockedCompareExchange(&epoch, 0, 0) << 32) | desktop_tag(name);
}

// Terminal Services forbids inheriting handles across sessions. Keep these
// anonymous pipe ends alive until the child has duplicated them. No listening
// endpoint, named rendezvous, user token, or inheritable handle.
int32_t peek_win_console_attach(void) {
    wchar_t spec[256];
    DWORD n = GetEnvironmentVariableW(L"PEEK_SCREEN_PIPE", spec, 256);
    if (!n) return !peek_win_is_system();
    if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32)) return 0;
    DWORD pid;
    HANDLE src[4], dst[4];
    if (n >= 256 || !peek_win_is_system() ||
        swscanf_s(spec, L"%lu:%p:%p:%p:%p", &pid, &src[0], &src[1], &src[2], &src[3]) != 5) return 0;
    SetEnvironmentVariableW(L"PEEK_SCREEN_PIPE", NULL);
    HANDLE parent = OpenProcess(PROCESS_DUP_HANDLE, FALSE, pid);
    if (!parent) return 0;
    for (int i = 0; i < 4; ++i) {
        if (!DuplicateHandle(parent, src[i], GetCurrentProcess(), &dst[i], 0, FALSE, DUPLICATE_SAME_ACCESS)) {
            CloseHandle(parent);
            return 0;
        }
    }
    CloseHandle(parent);
    console_child = SetStdHandle(STD_INPUT_HANDLE, dst[0]) &&
                    SetStdHandle(STD_OUTPUT_HANDLE, dst[1]) &&
                    SetStdHandle(STD_ERROR_HANDLE, dst[2]) && SetEvent(dst[3]);
    CloseHandle(dst[3]);
    return console_child;
}

static BOOL enable_tcb(HANDLE token) {
    TOKEN_PRIVILEGES p = {0};
    p.PrivilegeCount = 1;
    p.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    return LookupPrivilegeValueW(NULL, SE_TCB_NAME, &p.Privileges[0].Luid) &&
        AdjustTokenPrivileges(token, FALSE, &p, 0, NULL, NULL) && GetLastError() == ERROR_SUCCESS;
}

// Let go of the child's pipe ends once it has them. One that never says so ends.
static void console_started(WinChild *ch) {
    if (!ch->starting[3]) return;
    if (WaitForSingleObject(ch->starting[3], 0) != WAIT_OBJECT_0) {
        if (GetTickCount64() < ch->start_by) return;
        TerminateProcess(ch->proc, 1);
    }
    for (int i = 0; i < 4; ++i) close_h(&ch->starting[i]);
}

// Does not wait for the child: console_started, on later turns, does.
uint64_t peek_win_console_spawn(const uint8_t *cmd, size_t n, DWORD session) {
    if (!scm || !session || session != WTSGetActiveConsoleSessionId()) return 0;
    wchar_t image[4096], line[8192], root[MAX_PATH], sys[MAX_PATH], env[2048] = {0};
    DWORD len = GetModuleFileNameW(NULL, image, 4096);
    if (!len || len >= 4096 || n >= 8192 || utf8_to_wide(cmd, n, line, 8192) <= 0 ||
        !GetWindowsDirectoryW(root, MAX_PATH) || !GetSystemDirectoryW(sys, MAX_PATH)) return 0;
    WinChild *ch = calloc(1, sizeof(*ch));
    if (!ch) return 0;
    HANDLE own = NULL, token = NULL, in = NULL, out = NULL, err = NULL, ack = NULL;
    PROCESS_INFORMATION pi = {0};
    STARTUPINFOW si = {0};
    si.cb = sizeof(si);
    si.lpDesktop = L"winsta0\\default";
    DWORD mode = PIPE_NOWAIT;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    ch->job = CreateJobObjectW(NULL, NULL);
    ack = CreateEventW(NULL, TRUE, FALSE, NULL);
    BOOL ok = FALSE;
    if (!ch->job || !ack ||
        !SetInformationJobObject(ch->job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
        !OpenProcessToken(GetCurrentProcess(), TOKEN_DUPLICATE | TOKEN_ADJUST_PRIVILEGES, &own) ||
        !enable_tcb(own) ||
        !DuplicateTokenEx(own, TOKEN_ALL_ACCESS, NULL, SecurityImpersonation, TokenPrimary, &token) ||
        !SetTokenInformation(token, TokenSessionId, &session, sizeof(session)) ||
        !CreatePipe(&in, &ch->in_w, NULL, 262144) ||
        !SetNamedPipeHandleState(ch->in_w, &mode, NULL, NULL) ||
        !CreatePipe(&ch->out_r, &out, NULL, 262144) ||
        !CreatePipe(&ch->err_r, &err, NULL, 65536)) goto done;
    if (swprintf_s(env, 2048, L"PATH=%ls%cPEEK_SCREEN_PIPE=%lu:%p:%p:%p:%p%cSystemRoot=%ls%cwindir=%ls",
                   sys, 0, GetCurrentProcessId(), in, out, err, ack, 0, root, 0, root) < 0) goto done;
    if (!CreateProcessAsUserW(token, image, line, NULL, NULL, FALSE,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED, env, sys, &si, &pi)) goto done;
    ok = AssignProcessToJobObject(ch->job, pi.hProcess) && ResumeThread(pi.hThread) != (DWORD)-1;
    if (!ok) {
        TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 2000);
        close_h(&pi.hProcess);
    }
    close_h(&pi.hThread);
done:
    close_h(&own); close_h(&token);
    if (!ok) {
        close_h(&ack); close_h(&in); close_h(&out); close_h(&err);
        close_h(&ch->job); close_h(&ch->in_w); close_h(&ch->out_r); close_h(&ch->err_r);
        free(ch);
        return 0;
    }
    ch->proc = pi.hProcess;
    ch->starting[0] = in; ch->starting[1] = out; ch->starting[2] = err; ch->starting[3] = ack;
    ch->start_by = GetTickCount64() + 5000;
    return (uintptr_t)ch;
}
