#!/usr/bin/env bash
# Makes visp-gate-demo.yml: the demo of deploy/demo/docker-compose.yml in one
# Compose file that needs no clone of this repository. Each release carries
# it (.github/workflows/release.yml).
#
#   scripts/demo-compose.sh [OUTPUT]    # default: standard output
#
# It changes the checkout's file in three ways:
#   - each `file:` under the top-level `configs:` becomes `content:` with the
#     file's bytes, every `$` written as `$$` so that Compose keeps it;
#   - the gateway's `build: ../..` and the comment above it are left out, so
#     the gateway is always the released image;
#   - the file names itself visp-gate-demo.yml, and links to docs/*.md point
#     at the release's tag on GitHub.
# The same checkout always gives the same bytes. It needs bash, sed and awk,
# and no network.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
demo_dir=$root/deploy/demo
source_file=$demo_dir/docker-compose.yml
own_name=visp-gate-demo.yml
repository=https://github.com/visplabs/visp-gate

fail() { printf 'demo-compose: %s\n' "$*" >&2; exit 1; }

[[ $# -le 1 ]] || fail 'usage: scripts/demo-compose.sh [OUTPUT]'
output=${1:-}

version=$(sed -n 's|^    image: ghcr.io/visplabs/visp-gate:\(.*\)$|\1|p' "$source_file")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
  fail "no gateway image version found in $source_file (found: '$version')"

# The files to put inline. A block scalar keeps them byte for byte only when
# each ends with exactly one newline, its first line does not start with a
# blank, and it holds no carriage return or other control character.
mapfile -t files < <(LC_ALL=C awk '
  /^[^ #]/ { section = $0 }
  section == "configs:" && /^    file: / { sub(/^    file: /, ""); print }
' "$source_file")
[[ ${#files[@]} -gt 0 ]] || fail "no configs with file: in $source_file"
for file in "${files[@]}"; do
  path=$demo_dir/$file
  [[ -f $path && -s $path ]] || fail "$file: not found, or empty"
  [[ $(tail -c 1 -- "$path" | od -An -c | tr -d ' ') == '\n' ]] || fail "$file: does not end with a newline"
  [[ $(tail -c 2 -- "$path" | od -An -c | tr -d ' ') != '\n\n' ]] || fail "$file: ends with an empty line"
  [[ $(head -c 1 -- "$path") != [[:blank:]] ]] || fail "$file: starts with a blank"
  if LC_ALL=C grep -q '[[:cntrl:]]' <(tr -d '\t\n' < "$path"); then
    fail "$file: holds a control character (only tab and newline may appear)"
  fi
done

generate() {
  LC_ALL=C awk -v dir="$demo_dir" -v version="$version" -v own_name="$own_name" -v repository="$repository" '
    # Replace every literal `from` in `text` with `to`.
    function literal(text, from, to,    at, out) {
      out = ""
      while ((at = index(text, from)) > 0) {
        out = out substr(text, 1, at - 1) to
        text = substr(text, at + length(from))
      }
      return out text
    }
    # The checkout names its own file and its docs by path in the repository.
    function retarget(text,    out) {
      text = literal(text, "deploy/demo/docker-compose.yml", own_name)
      out = ""
      while (match(text, /docs\/[A-Z][A-Z_-]*\.md/)) {
        out = out substr(text, 1, RSTART - 1) repository "/blob/v" version "/" substr(text, RSTART, RLENGTH)
        text = substr(text, RSTART + RLENGTH)
      }
      return out text
    }
    function flush(    i) {
      for (i = 1; i <= held; i++) print retarget(comment[i])
      held = 0
    }
    BEGIN {
      print "# visp-gate " version ": the demo in one file. Made by scripts/demo-compose.sh"
      print "# from deploy/demo/docker-compose.yml in " repository
      print "# To change the demo, change that file and make this one again."
      print "#"
    }
    # Comment lines wait, so that a construct below them can drop them.
    /^ *#/ { comment[++held] = $0; next }
    /^[^ ]/ { section = $0 }
    $0 == "    build: ../.." { held = 0; builds++; next }
    $0 == "configs:" {
      held = 0
      print "# The files that the services read, inline. Compose reads `$$` as one `$`,"
      print "# so each file arrives in its container byte for byte as in the release."
      print
      next
    }
    section == "configs:" && /^    file: / {
      flush()
      path = dir "/" substr($0, length("    file: ") + 1)
      print "    content: |"
      while ((status = (getline line < path)) > 0) {
        gsub(/\$/, "$$", line)
        print (line == "" ? "" : "      " line)
      }
      if (status < 0) { print "cannot read " path > "/dev/stderr"; exit 2 }
      close(path)
      contents++
      next
    }
    { flush(); print retarget($0) }
    END {
      flush()
      if (builds != 1) { print "expected one gateway build: ../.., found " builds > "/dev/stderr"; exit 2 }
      if (contents < 1) { print "no config file was put inline" > "/dev/stderr"; exit 2 }
    }
  ' "$source_file"
}

if [[ -z $output ]]; then
  generate
else
  partial=$(mktemp "$output.XXXXXX")
  trap 'rm -f -- "$partial"' EXIT
  generate > "$partial"
  chmod 0644 -- "$partial"
  mv -- "$partial" "$output"
  trap - EXIT
fi
