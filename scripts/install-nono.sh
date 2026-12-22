#!/usr/bin/env bash
# Usage: scripts/install-nono.sh <dir>   Installs the pinned nono release into <dir>, replacing any there, after its checksum matches.
set -euo pipefail
dir=${1:?usage: $0 <dir>}

version=v0.84.0
# Checksums: SHA256SUMS.txt of the release. Keep v0.83.0 or later: before it a session can race its way to host sockets (GHSA-vwvh-p2j9-535r).
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-gnu sum=2d113ca50d83caf8c8ce3e04a7cc563c5a7e27056f591eaf44dc0d555baf7b85 ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-gnu sum=537361bf7d6d442e393f7879c7dd0867a451141a0f7523857c5da068fe7a5d11 ;;
  Darwin-x86_64) target=x86_64-apple-darwin sum=e4f1a453dc85dd5c7778bf495068071498ff108ec7271de4fc7e6336fbd1a586 ;;
  Darwin-arm64) target=aarch64-apple-darwin sum=7979b3eeb3d3c13338e55ddeb05a2a9208cd637567c4bc16be28c377cdc5527a ;;
  *) echo "no nono release for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/nono.tar.gz" "https://github.com/nolabs-ai/nono/releases/download/$version/nono-$version-$target.tar.gz"
if command -v sha256sum >/dev/null; then got=$(sha256sum <"$tmp/nono.tar.gz"); else got=$(shasum -a 256 <"$tmp/nono.tar.gz"); fi
[ "${got%% *}" = "$sum" ] || { echo "nono $version not installed: its download has checksum ${got%% *}, not $sum" >&2; exit 1; }
tar -xzf "$tmp/nono.tar.gz" -C "$tmp" nono
mkdir -p "$dir"
install -m 755 "$tmp/nono" "$dir/nono"
echo "install nono $version -> $dir"
