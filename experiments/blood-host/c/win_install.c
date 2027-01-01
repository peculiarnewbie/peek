// Windows-only file operations for installation and updates.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincrypt.h>
#include <stdint.h>
#include <stdlib.h>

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
