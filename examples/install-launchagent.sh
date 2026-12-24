#!/bin/sh
set -eu
DIR=$(CDPATH='' cd -- "$(dirname "$0")" && pwd)
REPO=$(CDPATH='' cd -- "$DIR/.." && pwd)
NODE=${1:-$(command -v node || true)}
LABEL=com.alexa-echo-mcp.server
test -x "$NODE" || { echo "Node 22.5+ binary not found; pass its absolute path" >&2; exit 1; }
test -f "$REPO/dist/cli.js" || { echo "Build first: npm install && npm run build" >&2; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
plist="$HOME/Library/LaunchAgents/$LABEL.plist"
sed -e "s#REPLACE_NODE#$NODE#g" -e "s#REPLACE_REPO#$REPO#g" -e "s#REPLACE_HOME#$HOME#g" "$DIR/$LABEL.plist" > "$plist.tmp"
plutil -lint "$plist.tmp" >/dev/null
installed() { plutil -extract "ProgramArguments.$1" raw -o - "$plist" 2>/dev/null; }
if [ -e "$plist" ]; then
  flag=1
  while [ "$flag" -lt 32 ] && [ "$(installed "$flag")" != --no-deprecation ]; do flag=$((flag + 1)); done
  before=$(installed $((flag - 1))) || before=
  case "${before##*/}" in
    node | nodejs | node[0-9]* | node-[0-9]*) ;;
    *) flag=0 ;;
  esac
  case "$(installed "$flag") $(installed $((flag + 1))) $(installed $((flag + 2)))" in
    "--no-deprecation "*"/bin/alexa-echo-mcp.js serve") ;;
    *) flag=0 ;;
  esac
  if [ "$flag" -eq 0 ] || installed $((flag + 3)) >/dev/null; then
    rm -f "$plist.tmp"
    echo "Left $plist as it is: its command is not one this script wrote. Move it aside to replace it." >&2
    exit 1
  fi
  i=0
  while [ "$i" -lt $((flag - 1)) ]; do
    plutil -insert "ProgramArguments.$i" -string "$(installed "$i")" "$plist.tmp"
    i=$((i + 1))
  done
fi
mv "$plist.tmp" "$plist"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
i=0
while launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && [ $i -lt 20 ]; do sleep 0.5; i=$((i + 1)); done
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "Loaded $LABEL"
