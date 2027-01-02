#!/bin/bash
# Run serially, including across browsers. Each part owns its rig and profile.
set -eu
cd "$(dirname "$0")"
if [ "$#" = 0 ]; then set -- input pixels cache preview selection flows provider controls screen codecs; fi
for part in "$@"; do
  case "$part" in
    input|pixels)
      file=test.ts
      if [ "$part" = pixels ]; then file=pixels.ts; fi
      for host in blood rust; do
        for browser in chromium firefox; do
          echo "$part $host $browser"
          nice bun "$file" "$host" "$browser"
        done
      done
      if [ "$part" = pixels ]; then nice bun pixels.ts vp8; fi ;;
    flows)
      for host in blood rust; do
        nice bun flows.ts "$host" chromium
        nice bun flows.ts "$host" firefox
        nice bun flows.ts "$host" chromium hosted
        nice bun flows.ts "$host" firefox hosted
      done ;;
    provider) nice bun provider.ts; nice bun provider.ts mixed; nice bun provider.ts rust ;;
    hosted) nice bun measure.ts hosted ;;
    docs) python3 site_test.py ;;
    shots) python3 shots/run.py ;;
    controls) nice bun controls.ts ;;
    screen) nice bun screen.ts ;;
    codecs) nice bun codecs.ts ;;
    assets) nice bun assets.ts ;;
    cache) nice bun cache.ts; nice bun cache.ts rust ;;
    preview) nice bun preview.ts ;;
    selection) nice bun selection.ts ;;
    split) nice bun measure.ts compare fast ;;
    loads) nice bun measure.ts compare ;;
    frames) nice bun measure.ts frames ;;
    *) echo "Unknown part $part" >&2; exit 1 ;;
  esac
done
