#!/usr/bin/env bash
# OpenTunes task runner — run `argc <command>` (or `argc` for the menu).
set -euo pipefail

IMAGE="${OPENTUNES_IMAGE:-opentunes-web}"
CONTAINER="${OPENTUNES_CONTAINER:-opentunes}"
PORT="${PORT:-8321}"

# @cmd Build the web Docker image.
build() {
    docker build -t "$IMAGE" .
}

# @cmd Run the web container (music mounted read-only, library in a named volume).
# @option --music=~/Music  Host music folder, mounted at /music inside the container.
# @option --data=opentunes-data  Named volume (or host path) for the library + caches.
# @flag --rw  Mount music read-write so the app can write tags back to files.
# @flag --foreground  Run in the foreground instead of detached.
run() {
    local music_mode=":ro"
    [[ "${argc_rw:-}" == 1 ]] && music_mode=""
    local mode="-d"
    [[ "${argc_foreground:-}" == 1 ]] && mode="--rm"
    # Expand a leading ~ in the music path (defaults/quoted args aren't expanded by the shell).
    local music="${argc_music/#\~/$HOME}"
    docker run $mode --name "$CONTAINER" \
        -p "$PORT:8321" \
        -v "$argc_data:/data" \
        -v "$music:/music$music_mode" \
        "$IMAGE"
    [[ "$mode" == "-d" ]] && echo "OpenTunes running at http://localhost:$PORT (add /music as a folder)"
}

# @cmd Follow the container logs.
logs() {
    docker logs -f "$CONTAINER"
}

# @cmd Stop and remove the container.
stop() {
    docker rm -f "$CONTAINER"
}

# @cmd Open a shell inside the running container.
shell() {
    docker exec -it "$CONTAINER" sh
}

# @cmd Run the web server locally (no Docker).
web() {
    node web/server.js
}

# @cmd Run the Electron desktop app (via nix, per this machine's setup).
desktop() {
    nix shell nixpkgs#electron --command electron .
}

eval "$(argc --argc-eval "$0" "$@")"
