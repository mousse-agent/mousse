#!/bin/sh
# Each container's first process. `relay`: the local mousse-relay (its state in /data/relay, made on first start).
# Otherwise one Mousse computer: the fake model server on 127.0.0.1:11434, a git daemon for the fake `gh`, then the
# Mousse service in the foreground, its home in /data/home. A restart of the container (a "wake") keeps them all.
set -eu
if [ "${1:-}" = relay ]; then
  export MOUSSE_RELAY_STATE=/data/relay
  if [ ! -d /data/relay ] || [ -z "$(ls -A /data/relay 2>/dev/null)" ]; then
    mkdir -p /data/relay
    mousse-relay init --public "${XDEV_RELAY_PUBLIC:-relay:7443}" > /data/relay-init.txt
  fi
  exec mousse-relay run
fi
mkdir -p "$MOUSSE_HOME" /data/projects /data/git
node /opt/mousse/scripts/xdev-e2e/fake-model.mjs > /data/fake-model.log 2>&1 &
# The fake `gh`'s "GitHub": the repositories under /data/git, at git://localhost/<owner>/<name>.git.
git daemon --base-path=/data/git --export-all --reuseaddr --listen=127.0.0.1 --detach
exec node /opt/mousse/out/cli/index.js --home "$MOUSSE_HOME" service run
