#!/usr/bin/env bash
# Launch tuicr (full-screen review TUI) in a terminal beside the caller and block until it exits.
#
# tuicr needs a real controlling TTY: run inline from a tool call (or via the `!` prefix) it fails
# with "No such device or address (os error 6)". So it is hosted in a multiplexer terminal, tried in
# this order:
#   1. hc (herdr-core). `hc run --bg` parents the new terminal to the calling terminal, so it
#      inherits the caller's space (labels.where) and lands where the user is already looking.
#   2. the old `herdr` CLI. It talks to a DIFFERENT server than hc, so a review opened this way is
#      invisible from an hc session; use it only when hc is absent or its server is down.
#   3. ghostty, for hosts with no running multiplexer server.
#
# tuicr persists the session to ~/.local/share/tuicr/reviews/sessions/*.json, so this launcher does
# NOT capture annotations from stdout. After it returns, read them with `tuicr review comments`.
#
# usage:  launch-tuicr.sh <tuicr args...>
#   e.g.  launch-tuicr.sh pr 70 --no-update-check
#         launch-tuicr.sh -w --no-update-check
#         launch-tuicr.sh --file docs/plan.md --no-update-check
#
# output: a single line  TUICR_RC=<n>  (tuicr's exit code; 0 = clean quit)
set -euo pipefail

TUICR_BIN=$(command -v tuicr 2>/dev/null || true)
if [ -z "$TUICR_BIN" ]; then
    echo "error: tuicr not found in PATH." >&2
    echo "install: add 'tuicr' to ~/nix/modules/shared/packages.nix and rebuild, or 'nix run nixpkgs#tuicr --'." >&2
    exit 1
fi

TMPBASE="${TMPDIR:-/tmp}"
CWD="$(pwd)"
SENTINEL=$(mktemp "$TMPBASE/tuicr-done-XXXXXX"); rm -f "$SENTINEL"
trap 'rm -f "$SENTINEL" "$SENTINEL.tmp"' EXIT

# shell-quote one arg for safe embedding in the command line the tuicr host shell will run.
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
INNER="cd $(sq "$CWD") && $(sq "$TUICR_BIN")"
for arg in "$@"; do
    INNER="$INNER $(sq "$arg")"
done
# capture tuicr's exit code to a sentinel (atomic write) so we can report it after the tab closes.
INNER="$INNER; rc=\$?; printf '%s' \"\$rc\" > $(sq "$SENTINEL").tmp && mv -f $(sq "$SENTINEL").tmp $(sq "$SENTINEL")"

# block until the wrapper writes the sentinel (tuicr quit), then report the exit code.
# $1 (optional) is a liveness probe: when it fails twice running, the pane is gone and no sentinel
# can ever arrive. TUICR_WAIT_MAX caps the wait (seconds); on expiry the TUI is left open, not killed.
WAIT_MAX="${TUICR_WAIT_MAX:-1800}"
wait_and_report() {
    local alive="${1:-}" where="${2:-the review window}" ticks=0 dead=0 rc
    while [ ! -f "$SENTINEL" ]; do
        sleep 0.3
        ticks=$((ticks + 1))
        if [ -n "$alive" ] && [ $((ticks % 5)) = 0 ]; then
            if "$alive"; then dead=0; else dead=$((dead + 1)); fi
            if [ "$dead" -ge 2 ] && [ ! -f "$SENTINEL" ]; then
                echo "launch-tuicr: $where closed before tuicr exited — nothing was reviewed" >&2
                echo "TUICR_RC=closed"
                return 0
            fi
        fi
        if [ $((ticks * 3 / 10)) -ge "$WAIT_MAX" ]; then
            echo "launch-tuicr: review still open after ${WAIT_MAX}s in $where — left open, not relaunched;" \
                "read it after the human quits with resolve-session.sh + 'tuicr review comments'" >&2
            exit 3
        fi
    done
    rc=$(cat "$SENTINEL" 2>/dev/null || echo 1)
    echo "TUICR_RC=${rc:-1}"
}

# ------------------------------------------------------------------ hc (preferred)
launch_via_hc() {
    local out addr where
    command -v hc >/dev/null 2>&1 || return 1
    command -v jq >/dev/null 2>&1 || return 1
    hc server status >/dev/null 2>&1 || return 1

    # --outlive-parent: the review must survive the caller's turn ending; --rm: no finished
    # terminal left behind. INNER writes the sentinel before tuicr's terminal exits, and
    # wait_and_report reads the sentinel before it ever consults the probe, so removal can't race it.
    if ! out=$(hc run --bg --json --rm --outlive-parent --name "tuicr-$$" --cwd "$CWD" sh -c "$INNER" 2>&1); then
        echo "launch-tuicr: could not start tuicr via hc: $out" >&2
        exit 2
    fi
    addr=$(printf '%s' "$out" | jq -r '.address // empty' 2>/dev/null || true)
    [ -n "$addr" ] || { echo "launch-tuicr: hc run printed no address: $out" >&2; exit 2; }
    # labels.where is attached a moment after the terminal starts; a fast-exiting tuicr may beat it.
    where=""
    for _ in 1 2 3 4 5; do
        where=$(hc get "$addr" --json 2>/dev/null | jq -r '.labels.where // empty' 2>/dev/null || true)
        [ -n "$where" ] && break
        sleep 0.2
    done
    where="${where:-no space}"

    echo "launch-tuicr: waiting for review in hc terminal $addr ($where) — quit tuicr to continue" >&2
    # a --rm'd or killed terminal makes `hc get` fail, which also reads as not alive.
    hc_alive() { hc get "$addr" --json 2>/dev/null | jq -e '.state == "live" and .finished_ms == null' >/dev/null 2>&1; }
    wait_and_report hc_alive "hc terminal $addr"
    return 0
}

# ------------------------------------------------------------------ herdr (second: separate server from hc)
launch_via_herdr() {
    local herdr created tab_id pane_id
    herdr=$(command -v herdr 2>/dev/null || true)
    [ -n "$herdr" ] || return 1
    command -v jq >/dev/null 2>&1 || return 1
    # no running server → the socket API calls would fail; fall back instead.
    "$herdr" tab list >/dev/null 2>&1 || return 1

    # created UNFOCUSED on purpose: tuicr needs ~1.4s to fetch + paint, and `tab.create` has no
    # command param, so a focused tab would show a bare shell prompt for that whole time. We focus
    # only once the diff is on screen, so the user's first sight of the tab is the rendered review.
    local ws_args=()
    [ -n "${HERDR_WORKSPACE_ID:-}" ] && ws_args=(--workspace "$HERDR_WORKSPACE_ID")
    created=$("$herdr" tab create "${ws_args[@]}" --cwd "$CWD" --label tuicr --no-focus 2>/dev/null || true)
    tab_id=$(printf '%s' "$created" | jq -r '.result.tab.tab_id // empty' 2>/dev/null || true)
    pane_id=$(printf '%s' "$created" | jq -r '.result.root_pane.pane_id // empty' 2>/dev/null || true)
    if [ -z "$pane_id" ]; then
        [ -n "$tab_id" ] && "$herdr" tab close "$tab_id" >/dev/null 2>&1
        return 1
    fi

    # the pane's shell may not be ready the instant the tab appears; wait for its pid.
    for _ in $(seq 1 25); do
        "$herdr" pane process-info --pane "$pane_id" 2>/dev/null \
            | jq -e '.result.process_info.shell_pid' >/dev/null 2>&1 && break
        sleep 0.2
    done

    # `pane run` joins its COMMAND words with spaces and types the result into the pane's shell, so
    # the whole pipeline must be handed over as ONE already-quoted argument.
    local err
    if ! err=$("$herdr" pane run "$pane_id" "$INNER" 2>&1 >/dev/null); then
        "$herdr" tab close "$tab_id" >/dev/null 2>&1 || true
        echo "launch-tuicr: could not start tuicr in herdr pane $pane_id: ${err:-pane run failed}" >&2
        exit 2
    fi

    # Wait for tuicr to paint its first frame (box-drawing border), then reveal the tab. Capped at
    # ~10s, and we bail early if the sentinel already exists (tuicr died on startup). On timeout we
    # focus anyway — better a visibly-loading tab than a review the user never sees.
    for _ in $(seq 1 100); do
        [ -f "$SENTINEL" ] && break
        "$herdr" pane read "$pane_id" 2>/dev/null | grep -q '┌' && break
        sleep 0.1
    done
    [ -f "$SENTINEL" ] || "$herdr" tab focus "$tab_id" >/dev/null 2>&1 || true

    # Say where the review is BEFORE blocking: the caller sees nothing else until tuicr quits, and a
    # tab in another workspace is easy to miss.
    echo "launch-tuicr: waiting for review in herdr tab $tab_id (workspace ${HERDR_WORKSPACE_ID:-current}) — quit tuicr to continue" >&2
    pane_alive() { "$herdr" pane get "$pane_id" >/dev/null 2>&1; }
    wait_and_report pane_alive "herdr tab $tab_id"
    "$herdr" tab close "$tab_id" >/dev/null 2>&1 || true
    return 0
}

# ------------------------------------------------------------------ ghostty (fallback)
launch_via_ghostty() {
    local ghostty hypr=0 before="" addr="" shown=""
    ghostty=$(command -v ghostty 2>/dev/null || true)
    if [ -z "$ghostty" ]; then
        echo "error: no reachable hc or herdr server and ghostty not found in PATH." >&2
        echo "start hc ('hc server start') or herdr, or install ghostty, then retry." >&2
        exit 2
    fi

    # On Hyprland (omarchy): drop the review window into the existing `special:scratchpad` workspace
    # and reveal it (Super+S toggles it, so it never traps focus). ghostty ignores --class here and
    # the `sh -c` wrapper makes the title "sh", so match by diffing the ghostty window set instead.
    if command -v hyprctl >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then hypr=1; fi
    ghostty_addrs() {
        hyprctl clients -j 2>/dev/null \
            | jq -r '.[] | select(.class=="com.mitchellh.ghostty") | .address' 2>/dev/null || true
    }
    [ "$hypr" = 1 ] && before=$(ghostty_addrs)

    # setsid detaches it from this script's session so it survives and owns its window; the sentinel
    # (not this PID) is what we wait on.
    setsid "$ghostty" --class=tuicr-review -e sh -c "$INNER" >/dev/null 2>&1 &

    if [ "$hypr" = 1 ]; then
        for _ in $(seq 1 25); do
            addr=$(comm -13 <(printf '%s\n' "$before" | sort -u) <(ghostty_addrs | sort -u) 2>/dev/null | head -1)
            [ -n "$addr" ] && break
            sleep 0.4
        done
        if [ -n "$addr" ]; then
            hyprctl dispatch movetoworkspacesilent "special:scratchpad,address:$addr" >/dev/null 2>&1 || true
            shown=$(hyprctl monitors -j 2>/dev/null | jq -r 'first(.[] | select(.focused)) | .specialWorkspace.name // ""' 2>/dev/null || true)
            [ "$shown" != "special:scratchpad" ] && hyprctl dispatch togglespecialworkspace scratchpad >/dev/null 2>&1 || true
            hyprctl dispatch focuswindow "address:$addr" >/dev/null 2>&1 || true
        fi
    fi

    echo "launch-tuicr: waiting for review in a ghostty window — quit tuicr to continue" >&2
    wait_and_report "" "the ghostty review window"
}

launch_via_hc || launch_via_herdr || launch_via_ghostty
exit 0
