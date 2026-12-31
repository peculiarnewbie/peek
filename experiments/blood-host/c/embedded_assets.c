#include <stdint.h>
#include <stddef.h>
#include <string.h>

typedef struct { const char *name; const uint8_t *data; size_t len; } EmbeddedAsset;
// Generated from the Blood client by bun scripts/embed.ts.
#include "embedded_data.inc"

int64_t peek_embedded_size(const uint8_t *name, size_t name_len) {
  for (size_t i = 0; i < sizeof(ASSETS) / sizeof(ASSETS[0]); i++) {
    if (strlen(ASSETS[i].name) == name_len && memcmp(ASSETS[i].name, name, name_len) == 0) {
      return (int64_t)ASSETS[i].len;
    }
  }
  return -1;
}

int64_t peek_embedded_copy(const uint8_t *name, size_t name_len, uint8_t *out, size_t out_cap) {
  for (size_t i = 0; i < sizeof(ASSETS) / sizeof(ASSETS[0]); i++) {
    if (strlen(ASSETS[i].name) == name_len && memcmp(ASSETS[i].name, name, name_len) == 0) {
      if (!out || out_cap < ASSETS[i].len) return -1;
      memcpy(out, ASSETS[i].data, ASSETS[i].len);
      return (int64_t)ASSETS[i].len;
    }
  }
  return -1;
}
