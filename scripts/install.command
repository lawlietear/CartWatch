#!/bin/bash
set -e
cd "$(dirname "$0")/.."
exec python3 scripts/install_macos.py "$@"
