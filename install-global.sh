#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")"

pnpm build

pack_dir="$(mktemp -d)"
trap 'rm -rf -- "$pack_dir"' EXIT
tarball="$pack_dir/c4-archdiff.tgz"

pnpm pack --out "$tarball"
npm install --global "$tarball"

message='Success: c4ad is installed globally. Run c4ad --help to get started.'
if [[ -t 1 && -z ${NO_COLOR:-} ]]; then
  printf '\n\033[1;32m%s\033[0m\n' "$message"
else
  printf '\n%s\n' "$message"
fi
