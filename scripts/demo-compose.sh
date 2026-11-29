#!/usr/bin/env bash
# Makes visp-gate-demo.yml: the demo of deploy/demo/docker-compose.yml in one
# Compose file that needs no clone of this repository. Each release carries
# it (.github/workflows/release.yml).
#
#   scripts/demo-compose.sh [OUTPUT]    # default: standard output
#
# It changes the checkout's file in three ways:
#   - each `file:` under the top-level `configs:` becomes `content:` with the
#     file's bytes in a literal block with an explicit indentation (`|2`), so
#     leading blanks keep their meaning, and every `$` written as `$$` so that
#     Compose keeps it;
#   - the gateway's `build: ../..` and the comment above it are left out, so
#     the gateway is always the released image;
#   - the file names itself visp-gate-demo.yml, and links to docs/*.md point
#     at the release's tag on GitHub.
# It refuses what it cannot carry exactly: a file with no visible content,
# a character that YAML or Compose would change or refuse, and a relative
# host path left in the output (Docker would make it a directory on the
# visitor's machine). Nothing is written unless the whole file is good.
#
# The same checkout always gives the same bytes. It needs bash and python3
# (standard library only), and no network.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
[[ $# -le 1 ]] || { printf 'usage: scripts/demo-compose.sh [OUTPUT]\n' >&2; exit 2; }
command -v python3 >/dev/null || { printf 'demo-compose: needs python3\n' >&2; exit 1; }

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
INIT_CONTEXT = "      context: ."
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
    """`text` as a literal block for `content:`, with the right chomping."""
    if not text.strip(" \t\n"):
        fail(f"{name}: has no visible content (Compose would make a directory at its target)")
    if text.endswith("\n\n"):
        chomp, body = "+", text[:-1]  # keep: the trailing empty lines are content
    elif text.endswith("\n"):
        chomp, body = "", text[:-1]  # clip: one final line break
    else:
        chomp, body = "-", text  # strip: no final line break
    lines = [f"    content: |2{chomp}"]
    for line in body.split("\n"):
        line = line.replace("$", "$$")
        lines.append(CONTENT_INDENT + line if line else "")
    return lines


DOC_LINK = re.compile(r"docs/[A-Z][A-Z_-]*\.md")
# A host path relative to where Compose runs: ./x, ../x, ~/x, or . and ..
# as a whole value or as the host side of a short volume.
RELATIVE = re.compile(r"(?<![\w/.~$-])(?:\.{1,2}|~)(?:/|:|\s|$|['\"\],}])")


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

    out = [  # (line, is YAML of this file rather than inlined content)
        (f"# visp-gate {version}: the demo in one file. Made by scripts/demo-compose.sh", True),
        (f"# from {CHECKOUT_NAME} in {REPOSITORY}", True),
        ("# To change the demo, change that file and make this one again.", True),
        ("#", True),
    ]
    held, section, builds, contents = [], None, 0, 0

    def flush():
        out.extend((retarget(c, version), True) for c in held)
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
            out.append(("# The files that the services read, inline. Compose reads `$$` as one `$`,", True))
            out.append(("# so each file arrives in its container byte for byte as in the release.", True))
            out.append((line, True))
            continue
        if section == "configs:" and line.startswith("    file: "):
            flush()
            path = os.path.normpath(os.path.join(demo_dir, line[len("    file: "):]))
            name = os.path.relpath(path, root)
            text = read_text(path, name)
            lines = block(text, name)
            out.append((lines[0], True))
            out.extend((content, False) for content in lines[1:])
            contents += 1
            continue
        flush()
        out.append((retarget(line, version), True))
    flush()

    if builds != 1:
        fail(f"{CHECKOUT_NAME}: the gateway needs exactly one line '{GATEWAY_BUILD}', the short form, so that it can be left out (found {builds})")
    if contents < 1:
        fail(f"{CHECKOUT_NAME}: no `file:` under the top-level `configs:`")
    contexts = 0
    for number, (line, is_yaml) in enumerate(out, start=1):
        if not is_yaml or re.match(r"^ *#", line):
            continue
        if line == INIT_CONTEXT and contexts == 0:
            contexts += 1  # the tools image of `init` builds from an empty context
            continue
        if RELATIVE.search(line):
            fail(f"{CHECKOUT_NAME}: line {number} of the output holds a relative host path, which the one file cannot carry; give the file to the service under `configs:` instead: {line.strip()}")
    return "".join(line + "\n" for line, _ in out)


def main(root, output=None):
    text = generate(root)
    if output is None:
        sys.stdout.write(text)
        return
    if os.path.isdir(output):
        fail(f"{output}: is a directory; give the path of the file to write")
    directory = os.path.dirname(os.path.abspath(output))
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
