#!/bin/sh
# loadout installer for Linux and macOS (POSIX sh, no bashisms).
#   sh install.sh [--no-modify-path] [--no-setup]
# Environment: LOADOUT_VERSION (default: latest), LOADOUT_INSTALL_DIR (default: ~/.local/bin),
#              LOADOUT_BASE_URL (default: the GitHub release downloads), HTTPS_PROXY (used by curl and wget).
set -eu

BASE="${LOADOUT_BASE_URL:-https://github.com/AdithyaK3106/loadout/releases}"
VERSION="${LOADOUT_VERSION:-latest}"
DIR="${LOADOUT_INSTALL_DIR:-$HOME/.local/bin}"
MODIFY_PATH=1
SETUP=1
for a in "$@"; do
  case "$a" in
    --no-modify-path) MODIFY_PATH=0 ;;
    --no-setup) SETUP=0 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "loadout install: unknown option: $a" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf 'loadout install: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# Which build? CPU features and libc pick the variant (ARCH 4.10).
os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "unsupported system $os (Windows: use install.ps1)" ;;
esac
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die "unsupported CPU $arch" ;;
esac
target="$os-$arch"
if [ "$os" = linux ]; then
  if have ldd && ldd --version 2>&1 | grep -qi musl; then target="$target-musl"
  elif [ "$arch" = x64 ] && [ -r /proc/cpuinfo ] && ! grep -qw avx2 /proc/cpuinfo; then target="$target-baseline"
  fi
fi

if [ "$VERSION" = latest ]; then URL="$BASE/latest/download"; else URL="$BASE/download/$VERSION"; fi
name="loadout-$target"

tmp=$(mktemp -d "${TMPDIR:-/tmp}/loadout-install.XXXXXX")
# EXIT does the cleanup; a signal only has to turn into an exit (a bare cleanup trap would carry on after Ctrl-C).
trap 'rm -rf "$tmp"; rm -f "$DIR/.loadout.$$"' EXIT
trap 'exit 130' INT TERM

fetch() { # url, output file
  if have curl; then
    # An https base may not be downgraded by a redirect; a custom http:// base (a mirror, a test) is the user's own choice.
    case "$BASE" in
      https://*) curl -fsSL --retry 2 --proto '=https' --tlsv1.2 -o "$2" "$1" ;;
      *) curl -fsSL --retry 2 -o "$2" "$1" ;;
    esac
  elif have wget; then wget -q -O "$2" "$1"
  else die "need curl or wget"
  fi
}

say "downloading $name ($VERSION)"
fetch "$URL/$name" "$tmp/$name" || die "download failed: $URL/$name"
fetch "$URL/SHA256SUMS" "$tmp/SHA256SUMS" || die "download failed: $URL/SHA256SUMS"

want=$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1; exit }' "$tmp/SHA256SUMS")
[ -n "$want" ] || die "SHA256SUMS has no entry for $name"
if have sha256sum; then got=$(sha256sum "$tmp/$name" | awk '{ print $1 }')
elif have shasum; then got=$(shasum -a 256 "$tmp/$name" | awk '{ print $1 }')
else die "need sha256sum or shasum to verify the download"
fi
[ "$got" = "$want" ] || die "checksum mismatch for $name (expected $want, got $got); nothing was installed"
say "checksum ok"

mkdir -p "$DIR"
# Staged inside $DIR: a rename within one filesystem is atomic, a move from $TMPDIR may be a copy.
cp "$tmp/$name" "$DIR/.loadout.$$"
chmod 755 "$DIR/.loadout.$$"
mv -f "$DIR/.loadout.$$" "$DIR/loadout"
say "installed $DIR/loadout"

case ":$PATH:" in
  *":$DIR:"*) ;;
  *)
    if [ "$MODIFY_PATH" = 1 ]; then
      changed=0
      seen=0
      for rc in "$HOME/.profile" "$HOME/.zshrc" "$HOME/.bashrc"; do
        [ -f "$rc" ] || continue
        if grep -qs "loadout installer" "$rc"; then seen=1; continue; fi
        # shellcheck disable=SC2016  # the literal $PATH is meant for the profile file
        printf '\n# added by the loadout installer\nexport PATH="%s:$PATH"\n' "$DIR" >> "$rc" && changed=1
      done
      if [ "$changed" = 1 ]; then say "added $DIR to PATH in your shell profile; open a new terminal"
      elif [ "$seen" = 1 ]; then say "$DIR is already in your shell profile; open a new terminal"
      else say "no shell profile found to edit: add $DIR to your PATH to run 'loadout'"
      fi
    else
      say "add $DIR to your PATH to run 'loadout'"
    fi
    ;;
esac

if [ "$SETUP" = 1 ]; then
  # `curl | sh` occupies stdin, so the picker at the end of install reads the terminal itself, when there is one.
  if (: </dev/tty) 2>/dev/null; then tty=/dev/tty; else tty=/dev/null; fi
  "$DIR/loadout" install <"$tty" || die "the binary is installed but 'loadout install' failed; run it again to see why"
  say "next: loadout library sync && loadout registry build, then restart Claude Code"
fi
