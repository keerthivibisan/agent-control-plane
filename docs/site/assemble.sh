#!/usr/bin/env bash
# Builds the published site into a folder: the landing page at the root, the roadmap under roadmap/ and the guide under docs/.
# The Pages workflow (.github/workflows/pages.yml) runs exactly this, so a local preview matches
# what is deployed:
#   docs/site/assemble.sh /tmp/acp-site && python3 -m http.server 8765 --bind 127.0.0.1 --directory /tmp/acp-site
set -euo pipefail

out="${1:?usage: assemble.sh <output folder>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
guide="$here/../knowledge-transfer/site"

rm -rf "$out"
mkdir -p "$out/docs"
cp -R "$here/index.html" "$here/assets" "$here/roadmap" "$out/"
cp -R "$guide/." "$out/docs/"
: >"$out/.nojekyll"
