#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p .work lab/vendor
npm install --prefix .work --no-audit --no-fund --ignore-scripts --no-save three@0.188.0 esbuild@0.28.2
NODE_PATH="$PWD/.work/node_modules" .work/node_modules/.bin/esbuild src/three.js --minify --bundle --format=esm --outfile=lab/vendor/three.module.js
cp .work/node_modules/three/LICENSE lab/vendor/three-LICENSE.txt
