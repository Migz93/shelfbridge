#!/bin/sh
set -eu

# xvfb-run reserves and closes descriptor 3. Preserve Playwright's control
# pipe on descriptor 7 and restore it when launching Chromium.
exec 7<&3
exec xvfb-run --auto-servernum --server-args="-screen 0 1280x900x24 -nolisten tcp" \
  sh -c 'exec /usr/bin/chromium "$@" 3<&7 7<&-' chromium "$@"
