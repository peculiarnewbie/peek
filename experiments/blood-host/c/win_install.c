// Windows-only file operations for installation and updates.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincrypt.h>
#include <sddl.h>
#include <aclapi.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>

static wchar_t *wide(const uint8_t *path, size_t len) {
    if (!len || len > 32767 || memchr(path, 0, len)) return NULL;
    wchar_t *w = calloc(len + 1, sizeof(*w));
    if (w && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)path, (int)len, w, (int)len)) {
        free(w);
        return NULL;
    }
    return w;
}

int32_t peek_win_hash_file(const uint8_t *path, size_t len, uint8_t *digest, size_t cap) {
    wchar_t *w = wide(path, len);
    if (!w) return 0;
    HANDLE f = CreateFileW(w, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    free(w);
    if (f == INVALID_HANDLE_VALUE) return 0;
    HCRYPTPROV prov = 0;
    HCRYPTHASH hash = 0;
    DWORD n;
    BYTE buf[65536];
    int ok = cap == 32 && CryptAcquireContextW(&prov, NULL, NULL, PROV_RSA_AES, CRYPT_VERIFYCONTEXT)
             && CryptCreateHash(prov, CALG_SHA_256, 0, 0, &hash);
    while (ok) {
        ok = ReadFile(f, buf, sizeof(buf), &n, NULL);
        if (!ok || !n) break;
        ok = CryptHashData(hash, buf, n, 0);
    }
    n = 32;
    if (ok) ok = CryptGetHashParam(hash, HP_HASHVAL, digest, &n, 0) && n == 32;
    if (hash) CryptDestroyHash(hash);
    if (prov) CryptReleaseContext(prov, 0);
    CloseHandle(f);
    return ok;
}

// Never overwrite a sibling owned by another update. Renaming a running
// executable is allowed, opening it for writes is not.
int32_t peek_win_stage(const uint8_t *from, size_t flen, const uint8_t *to, size_t tlen, int32_t copy) {
    wchar_t *src = wide(from, flen), *dst = wide(to, tlen);
    DWORD error = ERROR_INVALID_NAME;
    if (src && dst) {
        BOOL ok = copy ? CopyFileW(src, dst, TRUE) : MoveFileW(src, dst);
        error = ok ? 0 : GetLastError();
    }
    free(src);
    free(dst);
    return (int32_t)error;
}

// Restrict only our own config directory and identity files. Never follow
// reparse points or change a file with other hard links. An elevated token
// may create files owned by Administrators, so grant the actual user by SID.
int32_t peek_win_private(const uint8_t *path, size_t len, int32_t directory) {
    wchar_t *w = wide(path, len);
    if (!w) return ERROR_INVALID_NAME;
    HANDLE h = CreateFileW(w, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    DWORD error = h == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_ACCESS_DENIED;
    free(w);
    if (h == INVALID_HANDLE_VALUE) return error;
    BY_HANDLE_FILE_INFORMATION info;
    HANDLE token = NULL;
    PSECURITY_DESCRIPTOR original = NULL, descriptor = NULL;
    PSID owner = NULL;
    LPWSTR sid = NULL;
    uint64_t storage[32];
    TOKEN_USER *user = (TOKEN_USER *)storage;
    DWORD n;
    wchar_t sddl[512];
    if (!GetFileInformationByHandle(h, &info) ||
        (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
        !!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != !!directory ||
        (!directory && info.nNumberOfLinks != 1)) goto done;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) ||
        !GetTokenInformation(token, TokenUser, storage, sizeof(storage), &n) ||
        !ConvertSidToStringSidW(user->User.Sid, &sid)) { error = GetLastError(); goto done; }
    error = GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, &owner, NULL, NULL, NULL, &original);
    if (error) goto done;
    if (!EqualSid(owner, user->User.Sid) && !IsWellKnownSid(owner, WinBuiltinAdministratorsSid) &&
        !IsWellKnownSid(owner, WinLocalSystemSid)) { error = ERROR_ACCESS_DENIED; goto done; }
    swprintf_s(sddl, 512, L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;%ls)", sid);
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &descriptor, NULL) ||
        !SetKernelObjectSecurity(h, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, descriptor))
        error = GetLastError();
done:
    if (original) LocalFree(original);
    if (descriptor) LocalFree(descriptor);
    if (sid) LocalFree(sid);
    if (token) CloseHandle(token);
    CloseHandle(h);
    return (int32_t)error;
}

// Compare normalized paths without opening the Rust installation.
int32_t peek_win_config_safe(const uint8_t *path, size_t len) {
    wchar_t full[32768], root[32768];
    wchar_t *w = wide(path, len);
    if (!w) return 0;
    DWORD n = GetFullPathNameW(w, 32768, full, NULL);
    free(w);
    if (!n || n >= 32768) return 0;
    const wchar_t *bases[] = { L"APPDATA", L"PROGRAMDATA" };
    for (int i = 0; i < 2; i++) {
        DWORD r = GetEnvironmentVariableW(bases[i], root, 32768);
        if (!r) continue;
        if (r >= 32760) return 0;
        while (r && root[r - 1] == L'\\') root[--r] = 0;
        wcscat_s(root, 32768, L"\\peek");
        r += 5;
        if (!_wcsnicmp(full, root, r) && (!full[r] || full[r] == L'\\')) return 0;
    }
    return 1;
}
