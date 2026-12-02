#!/usr/bin/env bash
# OpenTunes task runner — run `argc <command>` (or `argc` for the menu).
set -euo pipefail

IMAGE="${OPENTUNES_IMAGE:-opentunes-web}"
CONTAINER="${OPENTUNES_CONTAINER:-opentunes}"
PORT="${PORT:-8321}"

# @cmd
docker() { :; }

# @cmd Build the web Docker image.
docker::build() {
    command docker build -t "$IMAGE" .
}

# @cmd Run the web container (music mounted read-only, library in a named volume).
# @option --music=~/Music  Host music folder, mounted at /music inside the container.
# @option --data=opentunes-data  Named volume (or host path) for the library + caches.
# @flag --rw  Mount music read-write so the app can write tags back to files.
# @flag --foreground  Run in the foreground instead of detached.
# @flag --lan  Publish the port on all interfaces (no authentication!) instead of localhost only.
docker::run() {
    local music_mode=":ro"
    [[ "${argc_rw:-}" == 1 ]] && music_mode=""
    local mode="-d"
    [[ "${argc_foreground:-}" == 1 ]] && mode="--rm"
    local bind="127.0.0.1:"
    [[ "${argc_lan:-}" == 1 ]] && bind=""
    # Expand a leading ~ in the music path (defaults/quoted args aren't expanded by the shell).
    local music="${argc_music/#\~/$HOME}"
    command docker run $mode --name "$CONTAINER" \
        -p "$bind$PORT:8321" \
        -v "$argc_data:/data" \
        -v "$music:/music$music_mode" \
        "$IMAGE"
    [[ "$mode" == "-d" ]] && echo "OpenTunes running at http://localhost:$PORT (add /music as a folder)"
}

# @cmd Follow the container logs.
docker::logs() {
    command docker logs -f "$CONTAINER"
}

# @cmd Stop and remove the container.
docker::stop() {
    command docker rm -f "$CONTAINER"
}

# @cmd Open a shell inside the running container.
docker::shell() {
    command docker exec -it "$CONTAINER" sh
}

# @cmd Run the web server locally (no Docker).
# @flag --open  Open the app in the default browser once the server is up.
# @flag --lan  Listen on all interfaces (no authentication!) instead of localhost only.
web() {
    [[ "${argc_lan:-}" == 1 ]] && export HOST=0.0.0.0
    if [[ "${argc_open:-}" == 1 ]]; then
        local url="http://localhost:$PORT"
        local opener=xdg-open
        [[ "$(uname)" == Darwin ]] && opener=open
        # Wait (up to ~10s) for the server to answer, then open the browser.
        (
            for _ in {1..50}; do
                curl -s -o /dev/null "$url" && { "$opener" "$url" >/dev/null 2>&1; exit; }
                sleep 0.2
            done
        ) &
    fi
    node web/server.js
}

# @cmd Run the Electron desktop app (via nix, per this machine's setup).
desktop() {
    nix shell nixpkgs#electron --command electron .
}

eval "$(argc --argc-eval "$0" "$@")"
