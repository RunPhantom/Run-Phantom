#!/bin/sh
# Installs Run Phantom from its newest GitHub release, or updates it:
#
#   curl -fsSL https://raw.githubusercontent.com/RunPhantom/Run-Phantom/main/install.sh | sh
#
# It writes only into the install folder, never uses sudo and starts nothing.
# Everything is a function until the last line, so that a download that was cut off runs nothing.

REPOSITORY=https://github.com/RunPhantom/Run-Phantom

usage() {
  cat <<EOF
Installs Run Phantom from a GitHub release, or updates it.

  install.sh [--version X.Y.Z] [--install-dir DIR]
  curl -fsSL https://raw.githubusercontent.com/RunPhantom/Run-Phantom/main/install.sh | sh -s -- [options]

  --version X.Y.Z     Install this release and not the newest one.
  --install-dir DIR   Install into this folder and not into ~/.local/bin. An empty file
                      .runphantom-installed beside the program tells "runphantom uninstall"
                      that it may delete the program there.

RUNPHANTOM_RELEASES_URL replaces $REPOSITORY/releases, for a mirror.
EOF
}

misuse() {
  printf '%s See install.sh --help.\n' "$1" >&2
  exit 2
}

# What happened, and what to do now.
fail() {
  printf 'Run Phantom was not installed, and nothing was changed: %s\n%s\n' "$1" "$2" >&2
  exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

checksum() {
  if have sha256sum; then sha256sum <"$1"; else shasum -a 256 <"$1"; fi
}

clean() {
  [ -z "$stage" ] || rm -rf "$stage"
  # The folders that this run created, unless the program is in them now.
  while [ "$dir" != "$kept" ] && rmdir "$dir" 2>/dev/null; do dir=$(dirname "$dir"); done
}

# Saves a file from the server. Returns 1 if the server does not have it. Any other problem ends the installation.
fetch() {
  url=$1 file=$2
  if have curl; then
    # A redirect must not lead from https to http, because the checksums come from the same place.
    case $url in https://*) protocols='=https' ;; *) protocols='=http,https' ;; esac
    set -- curl -fsSL --proto "$protocols" --retry 2 --connect-timeout 20 --speed-limit 1 --speed-time 60 -o "$file" "$url"
  else
    set -- -T 60 -O "$file" "$url"
    # Without a number, GNU wget tries twenty times. Other ones do not know these options.
    if wget --version 2>/dev/null | grep -q GNU; then set -- -nv -t 2 "$@"; fi
    set -- wget "$@"
  fi
  said=$("$@" 2>&1) && return
  last=$(printf '%s\n' "$said" | tail -n 1)
  case $said in
    *' 404'*) return 1 ;;
    *'(23)'* | *'No space'* | *'annot write'* | *'write error'*) fail "the download could not be written to $dir." "Is the disk full? Free some space, then run this again. $last" ;;
  esac
  fail "$url could not be downloaded." "Check the network, then run this again. $last"
}

main() {
  set -eu
  dir='' version='' stage=''
  while [ $# -gt 0 ]; do
    case $1 in
      --version | --install-dir)
        [ $# -gt 1 ] || misuse "$1 needs a value."
        option=$1 value=$2
        shift 2
        set -- "$option=$value" "$@"
        continue
        ;;
      --version=*)
        version=${1#*=}
        version=${version#v}
        case $version in '' | *[!0-9A-Za-z.+-]*) misuse "--version needs a version such as 0.1.0." ;; esac
        ;;
      --install-dir=*)
        dir=${1#*=}
        case $dir in '' | -*) misuse "--install-dir needs a folder." ;; esac
        ;;
      -h | --help)
        usage
        return
        ;;
      *) misuse "Unknown option: $1." ;;
    esac
    shift
  done

  from_source="Install it from source instead: $REPOSITORY#install"
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "there is no build for $(uname -s)." "$from_source" ;;
  esac
  machine=$(uname -m)
  # A shell under Rosetta says x86_64 on a Mac with an Apple chip.
  if [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then machine=arm64; fi
  case $machine in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "there is no build for a $machine processor." "$from_source" ;;
  esac
  if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
    fail "there is no build for Alpine and other systems with musl, only for those with glibc." "$from_source"
  fi
  have curl || have wget || fail "curl or wget is needed." "Install one of them, then run this again."
  have sha256sum || have shasum || fail "sha256sum or shasum is needed to check the download." "Install one of them, then run this again."
  have tar || fail "tar is needed." "Install it, then run this again."

  usual=${HOME:+$HOME/.local/bin}
  # The shell leaves the ~ of --install-dir=~/bin as it is.
  # shellcheck disable=SC2088
  case $dir in
    '') dir=${usual:-$(fail "HOME is not set." "Name a folder with --install-dir DIR.")} || exit ;;
    '~/'*) dir=${HOME:-}/${dir#??} ;;
    /*) ;;
    *) dir=$PWD/$dir ;;
  esac
  [ "$dir" = / ] || dir=${dir%/}
  [ ! -d "$dir/runphantom" ] || fail "$dir/runphantom is a folder." "Choose another folder with --install-dir DIR."

  kept=$dir
  while [ ! -e "$kept" ]; do kept=$(dirname "$kept"); done
  trap clean EXIT
  trap 'exit 130' INT
  trap 'exit 143' HUP TERM
  # Beside the old file, so that the new one can take its place in one step.
  if ! mkdir -p "$dir" 2>/dev/null || ! stage=$(mktemp -d "$dir/.runphantom-install.XXXXXX" 2>/dev/null); then
    fail "$dir cannot be written." "Choose a folder of your own with --install-dir DIR, after \"sh -s --\" if you use curl | sh."
  fi

  releases=${RUNPHANTOM_RELEASES_URL:-$REPOSITORY/releases}
  from=${releases%/}/latest/download
  [ -z "$version" ] || from=${releases%/}/download/v$version
  archive=runphantom-$os-$arch.tar.gz
  if ! fetch "$from/SHA256SUMS" "$stage/SHA256SUMS"; then
    [ -z "$version" ] || fail "there is no release $version." "These exist: $releases"
    fail "there is no release to download yet." "$from_source"
  fi
  grep -Eq '^[0-9a-f]{64} [ *]runphantom-' "$stage/SHA256SUMS" ||
    fail "$from/SHA256SUMS is not a list of checksums." "Something between this computer and the server may have changed it. Try another network."
  expected=$(awk -v name="$archive" '$2 == name || $2 == "*" name { print $1 }' "$stage/SHA256SUMS")
  [ -n "$expected" ] || fail "this release has no build for $os-$arch." "$from_source"

  echo "Downloading $archive. This can take a minute."
  fetch "$from/$archive" "$stage/$archive" || fail "the release does not have $archive, although it should." "$from_source"
  actual=$(checksum "$stage/$archive")
  [ "${actual%% *}" = "$expected" ] || fail "the checksum of $archive is wrong, so the download is broken or was changed." "Run this again. If it happens again, report it: $REPOSITORY/issues"

  tar -xzof "$stage/$archive" -C "$stage" runphantom 2>/dev/null || fail "$archive could not be unpacked in $dir." "Is the disk full? Free some space, then run this again."
  chmod 755 "$stage/runphantom"
  if ! installed=$("$stage/runphantom" version 2>"$stage/error"); then
    fail "the program does not start on this computer. $(head -n 1 "$stage/error")" "$from_source"
  fi
  mv -f "$stage/runphantom" "$dir/runphantom" 2>/dev/null || fail "$dir/runphantom could not be replaced." "Choose a folder of your own with --install-dir DIR."
  # An installation that was killed, or lost power, could not remove its folder. One that is younger may still be at work.
  find "$dir" -maxdepth 1 -type d -name '.runphantom-install.??????' -mtime +1 -exec rm -rf {} + 2>/dev/null || :
  # "runphantom uninstall" deletes a program only from the usual folder or beside this file.
  [ "$dir" = "$usual" ] || touch "$dir/.runphantom-installed" 2>/dev/null || :

  echo "Run Phantom $installed is installed: $dir/runphantom"
  next
}

next() {
  start=runphantom
  case ":$PATH:" in
    *":$dir:"* | *":$dir/:"*)
      # An older copy in another folder may come first.
      found=$(command -v runphantom)
      if [ "$(checksum "$found")" != "$(checksum "$dir/runphantom")" ]; then
        echo "Your PATH finds another runphantom first: $found"
        start="\"$dir/runphantom\""
      fi
      ;;
    *)
      quoted=$(printf '%s\n' "$dir" | sed 's/[\\"$`]/\\&/g')
      # shellcheck disable=SC2088
      case ${SHELL:-} in
        */zsh) file='~/.zshrc' ;;
        */bash) if [ "$os" = darwin ]; then file='~/.bash_profile'; else file='~/.bashrc'; fi ;;
        *) file='~/.profile' ;;
      esac
      how="Type this line now, and add it to $file for new terminals:" line="export PATH=\"$quoted:\$PATH\""
      case ${SHELL:-} in */fish) how='Type this line once:' line="fish_add_path \"$quoted\"" ;; esac
      printf '%s is not in your PATH yet. %s\n\n  %s\n\n' "$dir" "$how" "$line"
      ;;
  esac
  if "$dir/runphantom" status >/dev/null 2>&1; then
    printf 'Run Phantom is still running from before this installation. Restart it, your runs are kept:\n\n  %s stop\n  %s\n' "$start" "$start"
  else
    printf 'Start it, and it opens in your browser:\n\n  %s\n' "$start"
  fi
}

# In braces, because a cut after "main" would otherwise install without the options.
{ main "$@"; }
