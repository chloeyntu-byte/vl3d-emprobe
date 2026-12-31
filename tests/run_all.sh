#!/bin/sh
# Every test of this repository that needs no browser (Node 18 or later).
set -e
cd "$(dirname "$0")/.."
"${NODE:-node}" --test tests/*.test.mjs
