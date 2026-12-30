#!/bin/sh
cd "$(dirname "$0")/.."
. ./scripts/source.sh
mkdir -p lab/vendor
emcc -I"$src" src/bridge.c "$src"/apriltag.c "$src"/apriltag_pose.c "$src"/apriltag_quad_thresh.c \
  "$src"/tag36h11.c "$src"/common/*.c -O3 -flto -msimd128 -DNDEBUG \
  -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=web,worker,node -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=16777216 -sSTACK_SIZE=524288 \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF64 -o lab/vendor/detector.js
cp "$src/LICENSE.md" lab/vendor/apriltag-LICENSE.txt
