#!/usr/bin/env bash
# The visual test (scripts/ci-visual.sh) as CI runs it, in the same Docker image:
# pictures made here are valid there, whatever this computer's fonts are.
#
#   bash scripts/visual-docker.sh            # compare
#   bash scripts/visual-docker.sh --update   # make the pictures anew; look at them, then commit
#
# Works on a copy of the files git knows; only tests/visual/ comes back.
set -euo pipefail
cd "$(dirname "$0")/.."
image="$(sed -n 's/^ *container: *//p' .github/workflows/ci.yml)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' f; do [ ! -f "$f" ] || printf '%s\0' "$f"; done | tar --null -T - -cf "$work/src.tar"
mkdir "$work/out"
code=0
docker run --rm --ipc=host -v "$work:/x" "$image" bash -c '
  mkdir /src && cd /src && tar -xf /x/src.tar
  { apt-get update -qq && apt-get install -y -qq tmux make g++ fonts-noto-core && npm ci --no-audit --no-fund; } >/x/setup.log 2>&1 || { tail -20 /x/setup.log; exit 2; }
  code=0; bash scripts/ci-visual.sh "$@" || code=$?
  cp -r tests/visual/. /x/out/ && chown -R '"$(id -u):$(id -g)"' /x
  exit $code' visual "$@" || code=$?
if [ -d "$work/out/diff" ]; then mkdir -p tests/visual/diff && cp -r "$work/out/diff/." tests/visual/diff/; echo "→ what differs: tests/visual/diff/"; fi
if [ "${1:-}" = --update ] && [ "$code" = 0 ]; then mkdir -p tests/visual/baseline && cp -r "$work/out/baseline/." tests/visual/baseline/; fi
exit "$code"
