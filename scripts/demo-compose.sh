#!/usr/bin/env bash
# Makes visp-gate-demo.yml: the demo of deploy/demo/docker-compose.yml in one
# Compose file that needs no clone of this repository. Each release carries
# it (.github/workflows/release.yml).
#
#   scripts/demo-compose.sh [OUTPUT]    # default: standard output
#
# It changes the checkout's file in three ways:
#   - each `file:` under the top-level `configs:` becomes `content: |2` with
#     the file's bytes (an explicit indentation, so leading blanks keep their
#     meaning), every `$` written as `$$` so that Compose keeps it;
#   - the gateway's `build: ../..` and the comment above it are left out, so
#     the gateway is always the released image;
#   - the file names itself visp-gate-demo.yml, and links to docs/*.md point
#     at the release's tag on GitHub.
#
# It refuses what it cannot carry exactly: an inlined file must end with
# exactly one newline after a line that is not blank, and hold only printable
# UTF-8 (no CR, no control character, no U+2028/U+2029, no BOM). It also
# requires the tools image to be visp-gate-demo-tools:<the gateway's
# version>, so that each release builds its own. It does not judge what the
# services do: scripts/demo-smoke.sh checks that on Compose's own model.
# Nothing is written, to a file or to standard output, unless the whole file
# is good. The same checkout always gives the same bytes. It needs bash and
# python3 3.6 or newer (standard library only), and no network.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
[[ $# -le 1 ]] || { printf 'usage: scripts/demo-compose.sh [OUTPUT]\n' >&2; exit 2; }
command -v python3 >/dev/null || { printf 'demo-compose: needs python3 (3.6 or newer)\n' >&2; exit 1; }
python3 -c 'import sys; sys.exit(sys.version_info < (3, 6))' ||
  { printf 'demo-compose: needs python3 3.6 or newer, found %s\n' "$(python3 --version 2>&1)" >&2; exit 1; }

exec python3 -I - "$root" "$@" <<'PYTHON'
import os
import re
import sys
import tempfile

PREFIX = "demo-compose: "
OWN_NAME = "visp-gate-demo.yml"
REPOSITORY = "https://github.com/visplabs/visp-gate"
CHECKOUT_NAME = "deploy/demo/docker-compose.yml"
GATEWAY_BUILD = "    build: ../.."
CONTENT_INDENT = " " * 6  # `content:` sits at 4; `|2` puts its text at 6.


def fail(message):
    sys.stderr.write(PREFIX + message + "\n")
    sys.exit(1)


def read_text(path, name):
    """The file as text, or a clear refusal of what cannot go into YAML."""
    try:
        data = open(path, "rb").read()
    except OSError as error:
        fail(f"{name}: cannot read it ({error.strerror})")
    if b"\r" in data:
        fail(f"{name}: has a carriage return (CR, Windows line ends?); use LF line ends only")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        fail(f"{name}: is not valid UTF-8 (byte {error.start})")
    for number, line in enumerate(text.split("\n"), start=1):
        for char in line:
            code = ord(char)
            if char == "\t" or 0x20 <= code <= 0x7E:
                continue
            bad = (
                code < 0x20
                or 0x7F <= code <= 0x9F  # DEL and C1 controls, NEL (U+0085) among them
                or code in (0x2028, 0x2029, 0xFEFF, 0xFFFE, 0xFFFF)
            )
            if bad:
                fail(f"{name}: line {number} holds U+{code:04X}, which YAML or Compose would change or refuse")
    return text


def block(text, name):
    """`text` as a literal block for `content:`. Only one shape is accepted:
    a last line that is not blank, then exactly one newline. With that, the
    default (clip) chomping keeps exactly that newline, and blank lines that
    follow the block in the YAML cannot join it."""
    if not text.endswith("\n"):
        fail(f"{name}: does not end with a newline; end it with exactly one")
    last = text[:-1].rsplit("\n", 1)[-1]
    if last.strip(" \t") == "":
        fail(f"{name}: ends with an empty line, or a line of blanks; end it with one newline after its last visible line")
    lines = ["    content: |2"]
    for line in text[:-1].split("\n"):
        line = line.replace("$", "$$")
        lines.append(CONTENT_INDENT + line if line else "")
    return lines


DOC_LINK = re.compile(r"docs/[A-Z][A-Z_-]*\.md")


def retarget(line, version):
    line = line.replace(CHECKOUT_NAME, OWN_NAME)
    return DOC_LINK.sub(lambda m: f"{REPOSITORY}/blob/v{version}/{m.group(0)}", line)


def generate(root):
    demo_dir = os.path.join(root, "deploy", "demo")
    source = read_text(os.path.join(demo_dir, "docker-compose.yml"), CHECKOUT_NAME)
    if not source.endswith("\n"):
        fail(f"{CHECKOUT_NAME}: does not end with a newline")
    found = re.findall(r"^    image: ghcr\.io/[^/\s]+/visp-gate:(\S*)$", source, re.M)
    if len(found) != 1 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?", found[0]):
        fail(f"{CHECKOUT_NAME}: needs exactly one line '    image: ghcr.io/<owner>/visp-gate:<version>' (found: {found!r})")
    version = found[0]

    out = [
        f"# visp-gate {version}: the demo in one file. Made by scripts/demo-compose.sh",
        f"# from {CHECKOUT_NAME} in {REPOSITORY}",
        "# To change the demo, change that file and make this one again.",
        "#",
    ]
    held, section, builds, contents = [], None, 0, 0

    def flush():
        out.extend(retarget(c, version) for c in held)
        held.clear()

    for line in source[:-1].split("\n"):
        if re.match(r"^ *#", line):
            held.append(line)  # a construct below may drop its comment
            continue
        if line[:1] not in ("", " "):
            section = line
        if line == GATEWAY_BUILD:
            held.clear()
            builds += 1
            continue
        if line == "configs:":
            held.clear()
            out.append("# The files that the services read, inline. Compose reads `$$` as one `$`,")
            out.append("# so each file arrives in its container byte for byte as in the release.")
            out.append(line)
            continue
        if section == "configs:" and line.startswith("    file: "):
            flush()
            path = os.path.normpath(os.path.join(demo_dir, line[len("    file: "):]))
            name = os.path.relpath(path, root)
            out.extend(block(read_text(path, name), name))
            contents += 1
            continue
        flush()
        out.append(retarget(line, version))
    flush()

    if builds != 1:
        fail(f"{CHECKOUT_NAME}: the gateway needs exactly one line '{GATEWAY_BUILD}', the short form, so that it can be left out (found {builds})")
    if contents < 1:
        fail(f"{CHECKOUT_NAME}: no `file:` under the top-level `configs:`")
    tools = re.findall(r"^  image: visp-gate-demo-tools:(\S*)$", source, re.M)
    if tools != [version]:
        fail(f"{CHECKOUT_NAME}: needs exactly one line '  image: visp-gate-demo-tools:{version}', the gateway's version (found: {tools!r})")
    return "".join(line + "\n" for line in out)


def main(root, output=None):
    text = generate(root)
    if output is None:
        sys.stdout.write(text)
        return
    if os.path.isdir(output):
        fail(f"{output}: is a directory; give the path of the file to write")
    directory = os.path.dirname(os.path.abspath(output))
    if not os.path.isdir(directory):
        fail(f"{output}: the directory {directory} does not exist")
    handle, partial = tempfile.mkstemp(prefix=".visp-gate-demo.", dir=directory)
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        os.chmod(partial, 0o644)
        os.replace(partial, output)
    except BaseException:
        os.unlink(partial)
        raise


main(*sys.argv[1:])
PYTHON
