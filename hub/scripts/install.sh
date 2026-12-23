#!/bin/sh
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
cd "$repo"

npm ci --no-audit --no-fund
npm run build

mkdir -p "$HOME/.local/bin" "$HOME/.config/orfoni" "$HOME/.config/systemd/user"
chmod +x hub/bin/orfoni-hub.js cli/bin/orfoni.js
ln -sfn "$repo/hub/bin/orfoni-hub.js" "$HOME/.local/bin/orfoni-hub"
ln -sfn "$repo/cli/bin/orfoni.js" "$HOME/.local/bin/orfoni"
cp hub/tmux.conf "$HOME/.config/orfoni/tmux.conf"
cp hub/systemd/orfoni-tmux.service hub/systemd/orfoni-hub.socket hub/systemd/orfoni-hub.service "$HOME/.config/systemd/user/"

systemctl --user daemon-reload
systemctl --user enable orfoni-tmux.service orfoni-hub.socket orfoni-hub.service
# Restarting the tmux server would end every session, so it is only ever started.
systemctl --user start orfoni-tmux.service
tmux -L orfoni source-file "$HOME/.config/orfoni/tmux.conf"
# systemd holds the socket for Claude Code's hooks open, so what sessions report while the hub restarts waits for it. It cannot start the socket next to a hub that opened its own, as versions before this one did.
systemctl --user is-active --quiet orfoni-hub.socket || systemctl --user stop orfoni-hub.service
systemctl --user start orfoni-hub.socket
systemctl --user restart orfoni-hub.service
