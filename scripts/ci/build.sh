#!/usr/bin/env bash
# Compatibility entry point; the portable Node runner owns the environment.
set -euo pipefail
cd "$(dirname "$0")/../.."
exec node scripts/ci/build.mjs
