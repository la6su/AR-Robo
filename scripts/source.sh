# Run from the project root. Retain the verified source for repeat builds.
set -eu
version=3.4.5
src=".work/apriltag-$version"
mkdir -p .work
if ! test -f "$src/apriltag.c"; then
  curl -fsSL "https://codeload.github.com/AprilRobotics/apriltag/tar.gz/refs/tags/v$version" -o .work/apriltag.tgz
  echo '3749f48220db78c29c375a373861f4e1f4138e5dbae3c298584e96cfcc556515  .work/apriltag.tgz' | shasum -c -
  tar xzf .work/apriltag.tgz -C .work
fi
