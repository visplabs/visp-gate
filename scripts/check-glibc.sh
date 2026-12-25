#!/usr/bin/env bash
# Checks that a Linux build of visp-gate runs on every system the release
# promises (docs/DEPLOYMENT.md, "Docker"): it may need no glibc newer than
# $max, and it must start on a system that has exactly that one. The Release
# workflow runs this before it publishes anything. Needs objdump and Docker.
# Usage: scripts/check-glibc.sh target/release/visp-gate
set -euo pipefail

max=2.28
old_system=almalinux:8 # glibc 2.28

binary=$(realpath "${1:?usage: check-glibc.sh BINARY}")
newest=$(objdump -p "$binary" | grep -o 'GLIBC_[A-Za-z0-9_.]*' | LC_ALL=C sort -V | tail -n 1) || {
  echo "::error::$binary names no glibc version; is it the Linux binary?"
  exit 1
}
echo "Newest glibc version needed: $newest (allowed: GLIBC_$max)"
# A name that is no number (GLIBC_ABI_DT_RELR, glibc 2.36) sorts last, so it
# fails here too.
if [[ $(printf '%s\n' "GLIBC_$max" "$newest" | LC_ALL=C sort -V | tail -n 1) != "GLIBC_$max" ]]; then
  echo "::error::The binary needs $newest; the release promises glibc $max or newer."
  exit 1
fi

echo "Start on $old_system:"
docker run --rm -v "$binary:/visp-gate:ro" "$old_system" /visp-gate --version
