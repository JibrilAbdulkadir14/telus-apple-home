#!/usr/bin/env bash
# Copy an existing Homebridge backup to a trusted, preferably encrypted drive.
# Never contacts a Homebridge server, collects credentials, or uploads files.
set -euo pipefail
umask 077

if [[ $# -ne 2 ]]; then
  echo "Usage: bash prepare-trusted-backup.command <local Homebridge .tar.gz> <trusted destination directory>" >&2
  exit 2
fi
src="$1"
destination="$2"
if [[ ! -f "$src" || -L "$src" || "$src" != *.tar.gz ]]; then
  echo "Choose a regular local Homebridge .tar.gz backup that you personally exported." >&2
  exit 2
fi
if [[ ! -d "$destination" ]]; then
  echo "Choose an existing private destination, such as an encrypted USB drive." >&2
  exit 2
fi
name="$(basename "$src")"
out="$destination/$name"
if [[ -e "$out" || -L "$out" || -e "$out.sha256" || -L "$out.sha256" ]]; then
  echo "Refusing to overwrite an existing backup or checksum. Choose another directory." >&2
  exit 2
fi
digest="$(shasum -a 256 < "$src" | awk '{print $1}')"
( set -o noclobber; cat "$src" > "$out" )
chmod 600 "$out" 2>/dev/null || true
copied="$(shasum -a 256 < "$out" | awk '{print $1}')"
if [[ "$copied" != "$digest" ]]; then
  echo "Backup copy failed verification; do not restore it." >&2
  exit 1
fi
( set -o noclobber; printf '%s\n' "$digest" > "$out.sha256" )
echo "Backup copied and verified. Keep both files on the trusted drive."
echo "The checksum detects accidental corruption; physical trust and encryption protect confidentiality."
