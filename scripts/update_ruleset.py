#!/usr/bin/env python3
"""Check (or --write) the fingerprint of price-critical extension sources."""
from __future__ import annotations
import argparse
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCES = ('extractor.js', 'stability.js', 'content.js')

def digest() -> str:
    value = hashlib.sha256()
    for name in SOURCES:
        value.update(name.encode('ascii') + b'\0')
        value.update((ROOT / 'extension' / name).read_bytes())
        value.update(b'\0')
    return value.hexdigest()

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write', action='store_true', help='Update the bundled digest after reviewing changes.')
    args = parser.parse_args()
    target = ROOT / 'extension' / 'ruleset.mjs'
    text, expected = target.read_text(encoding='utf-8'), digest()
    updated, count = re.subn(r'RULESET_DIGEST = "[^"]+"', f'RULESET_DIGEST = "{expected}"', text)
    if count != 1:
        raise SystemExit('Could not locate the unique RULESET_DIGEST declaration.')
    if args.write:
        target.write_text(updated, encoding='utf-8')
    elif updated != text:
        print('FAIL: ruleset digest is stale; review changes then run python3 scripts/update_ruleset.py --write')
        return 1
    print(f'OK: ruleset digest {expected}')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
