#!/bin/sh
# Usage: run.sh [mutant [invariant to drop]]. TLA2TOOLS is the path to tla2tools.jar (default: next to this script).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
jar=${TLA2TOOLS:-$here/tla2tools.jar}
[ -f "$jar" ] || { echo "no tla2tools.jar at $jar: set TLA2TOOLS" >&2; exit 2; }
jar=$(realpath "$jar")
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
trap 'exit 130' INT TERM
cp "$here/HubTask.tla" "$dir"
grep -vx "INVARIANT ${2:-}" "$here/HubTask.cfg" > "$dir/HubTask.cfg"
[ $# -eq 0 ] || patch -s "$dir/HubTask.tla" "$here/mut/$1.patch"
cd "$dir"
java -cp "$jar" tlc2.TLC -workers auto -metadir states HubTask.tla
