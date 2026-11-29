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
# It accepts only the shapes the demo needs, and refuses the rest loudly:
#   - an inlined file must end with exactly one newline after a line that is
#     not blank, and hold only printable UTF-8 (no CR, no control character,
#     no U+2028/U+2029, no BOM);
#   - a service may mount named volumes only (`NAME:/path` or
#     `NAME:/path:ro`, NAME under the top-level `volumes:`, each a plain
#     name); no bind mount, no long syntax;
#   - only the gateway publishes a port, on 127.0.0.1;
#   - only `init` builds, with `context: .` and `dockerfile_inline`;
#   - no network_mode, privileged, cap_add, devices, pid, ipc, userns_mode,
#     volumes_from, env_file, include, extends, secrets, develop or file;
#   - the tools image is visp-gate-demo-tools:<the gateway's version>.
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
FORBIDDEN = {
    "network_mode", "privileged", "cap_add", "devices", "pid", "ipc", "userns_mode",
    "volumes_from", "env_file", "include", "extends", "secrets", "develop", "file",
    "dockerfile", "label_file", "models",
}
KEY = re.compile(r"^(?P<indent> *)(?P<dash>- )?(?P<key>[A-Za-z_<][\w.<-]*):(?: +(?P<value>.*))?$")
SHORT_VOLUME = re.compile(r"(?P<name>[A-Za-z0-9][A-Za-z0-9_.-]*):(?P<target>/[^:]*)(?::ro)?")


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


def unquote(item):
    item = item.strip()
    if len(item) >= 2 and item[0] == item[-1] and item[0] in "'\"":
        return item[1:-1]
    return item


def flow_items(value, number):
    items = [item.strip() for item in value[1:-1].split(",") if item.strip()]
    if not (value.startswith("[") and value.endswith("]")) or any(item.startswith("{") for item in items):
        fail(f"line {number} of the output: write the list as ['a', 'b'] of plain strings: {value}")
    return [unquote(item) for item in items]


def check_shape(out, version):
    """Refuses every shape the demo does not need (see the top of the script)."""
    def refuse(number, message):
        fail(f"line {number} of the output: {message}: {out[number - 1][0].strip()}")

    top = service = key4 = None
    scalar = None  # indentation of the key whose block scalar body follows
    named, mounts, ports, tools_images = set(), [], [], 0
    volume_block = ports_block = False
    for number, (line, is_yaml) in enumerate(out, start=1):
        if not is_yaml:
            continue
        stripped = line.strip()
        indent = len(line) - len(line.lstrip(" "))
        if scalar is not None:
            if stripped == "" or indent > scalar:
                continue
            scalar = None
        if stripped == "" or stripped.startswith("#"):
            continue
        if re.search(r"(^|: |- )[|>][0-9+-]*$", stripped):
            scalar = indent
        if (volume_block or ports_block) and indent > 4:
            if not re.match(r"^ {6}- \S", line) or re.match(r"^ {6}- [\w-]+: ", line):
                refuse(number, "only short items (`- NAME:/path`) are allowed here")
            (mounts if volume_block else ports).append((number, service, unquote(stripped[2:])))
            continue
        volume_block = ports_block = False
        match = KEY.match(line)
        if not match:
            continue
        key, value = match["key"], (match["value"] or "").strip()
        level = len(match["indent"]) + (2 if match["dash"] else 0)
        if key in FORBIDDEN:
            refuse(number, f"`{key}:` is not allowed in the one file")
        if level == 0:
            top, service, key4 = key, None, None
            continue
        if top == "volumes":
            if level != 2 or value:
                refuse(number, "a volume must be a plain name, with no driver or options")
            named.add(key)
        elif top == "configs":
            if not ((level == 2 and not value) or (level == 4 and key == "content")):
                refuse(number, "a config may have `content:` only")
        elif top == "services":
            if level == 2:
                service, key4 = key, None
                continue
            if level == 4:
                key4 = key
                if key == "volumes":
                    if value:
                        mounts.extend((number, service, item) for item in flow_items(value, number))
                    else:
                        volume_block = True
                elif key == "ports":
                    if service != "gateway":
                        refuse(number, "only the gateway publishes a port")
                    if value:
                        ports.extend((number, service, item) for item in flow_items(value, number))
                    else:
                        ports_block = True
                elif key == "build" and (service != "init" or value):
                    refuse(number, "only `init` builds, from `context: .` and `dockerfile_inline`")
                continue
            if key4 == "build" and level == 6:
                if not ((key == "context" and value == ".") or key == "dockerfile_inline"):
                    refuse(number, "only `context: .` and `dockerfile_inline` are allowed in the build")
        elif top and top.startswith("x-"):
            if key == "image" and level == 2:
                if value != f"visp-gate-demo-tools:{version}":
                    refuse(number, f"the tools image must be visp-gate-demo-tools:{version}, the gateway's version")
                tools_images += 1
            elif level == 2 and key != "image":
                refuse(number, "an x- block may hold `image:` only")
        if key == "volumes" and not (level == 0 or (top == "services" and level == 4)):
            refuse(number, "`volumes:` belongs under a service or at the top level only")
    if tools_images != 1:
        fail(f"{CHECKOUT_NAME}: needs exactly one `image: visp-gate-demo-tools:{version}` in an x- block (found {tools_images})")
    for number, owner, item in mounts:
        found = SHORT_VOLUME.fullmatch(item)
        if not found or found["name"] not in named:
            fail(f"line {number} of the output: service {owner} mounts '{item}'; in the one file a service may mount only a named volume (one of: {', '.join(sorted(named))}) as NAME:/path or NAME:/path:ro")
    for number, owner, item in ports:
        if not item.startswith("127.0.0.1:"):
            fail(f"line {number} of the output: service {owner} publishes '{item}'; publish on 127.0.0.1 only")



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
            lines = block(read_text(path, name), name)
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
    check_shape(out, version)
    return "".join(line + "\n" for line, _ in out)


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
