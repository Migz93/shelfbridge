#!/bin/sh
set -eu

# Keep the temporary display local and let xvfb-run clean it up when Chromium exits.
exec xvfb-run --auto-servernum --server-args="-screen 0 1280x900x24 -nolisten tcp" /usr/bin/chromium "$@"
