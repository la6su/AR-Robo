#!/bin/sh
cd "$(dirname "$0")/.."
. ./scripts/source.sh
cc -O2 -I"$src" src/read-jpeg.c "$src"/common/*.c -lpthread -lm -o .work/read-jpeg
node scripts/photos.js "$src/test/data"
