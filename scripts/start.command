#!/bin/bash
set -e
cd "$(dirname "$0")/.."
if [ -d runtime/app/cartwatch ]; then
  cd runtime/app
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "需要先安装 Python 3.10 或以上版本。"
  exit 1
fi
if [ -f .cartwatch-managed ] || [[ "$PWD" == */runtime/app ]]; then
  CARTWATCH_DATA="$(cd .. && pwd)/data"
elif [ -e .git ] || [ -d runtime ]; then
  CARTWATCH_DATA="$PWD/runtime/data"
else
  python3 -m cartwatch pairing
  exec python3 -m cartwatch serve
fi
python3 -m cartwatch --data-dir "$CARTWATCH_DATA" pairing
exec python3 -m cartwatch --data-dir "$CARTWATCH_DATA" serve
