#!/bin/sh
# Regenerate container/requirements.txt from requirements.in and overrides.txt, in the image's own
# base. Arguments go to uv (for example --upgrade, or --upgrade-package <name>).
# usage: sh container/relock.sh [uv pip compile arguments]
set -eu
cd "$(dirname "$0")/.."
base=$(sed -n '/^FROM node:/{s/^FROM \([^ ]*@sha256:[0-9a-f]*\).*/\1/p;q;}' container/Dockerfile)
[ -n "$base" ] || { echo "relock: container/Dockerfile names no pinned base image" >&2; exit 2; }
exec docker run --rm -e OWNER="$(id -u):$(id -g)" -v "$PWD:/src" -w /src "$base" sh -euc '
  cp container/debian.sources /etc/apt/sources.list.d/debian.sources
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends ca-certificates python3-venv >/dev/null
  python3 -m venv /tmp/v
  /tmp/v/bin/pip install -q uv==0.14.0
  /tmp/v/bin/uv pip compile -q --generate-hashes --annotation-style=line --override container/overrides.txt \
    -o container/requirements.txt "$@" container/requirements.in
  chown "$OWNER" container/requirements.txt' relock "$@"
