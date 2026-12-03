#!/bin/bash
set -e
cd "$(dirname "$0")"
exec /usr/bin/env python3 -B copy_pairing.py
