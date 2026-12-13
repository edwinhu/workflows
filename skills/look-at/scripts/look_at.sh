#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROUTE_TS="$(cd "$SCRIPT_DIR/../../.." && pwd)/scripts/lib/route.ts"

usage() {
  cat <<'EOF'
Usage: look_at.sh --file <path> --goal <prompt> [OPTIONS]

Send an image or document to a vision model for evaluation.

Required:
  --file, -f       Path to image/PDF file
  --goal, -g       Vision prompt / goal text

Options:
  --backend, -b    Vision backend: claude (default), gemini, codex, agy,
                   codex-exec, copilot, api
  --consensus [L]  Run several backends in parallel and label each result.
                   L is a comma-separated list; default is claude,gemini,codex.
  --model, -m      Model for the backend (all but copilot). Without it, claude
                   uses the calling session's model, and every other backend
                   its own default.
  --agentic, -a    Enable agentic mode (only for api backend)
  --verbose, -v    Debug output to stderr
  -h, --help       Show this help

Backends (gemini and codex are the same Read-only claude-code -p call on
another CLIProxyAPI wrapper, so --model picks among that wrapper's models):
  claude      claude-code -p over the pooled Claude OAuth accounts, NOT plain
              `claude`. DEFAULT. Unmetered. Runs on the model of the session
              that called look-at (its transcript's last assistant turn), so
              the reader is the model that asked. Reads images and PDFs.
  gemini      gemini-code -p (Gemini via Antigravity OAuth). Unmetered.
  codex       codex-code -p (the ChatGPT/Codex subscription). Unmetered.
  agy         agy -p (Antigravity CLI), on route.ts kind 'vision'
              (scripts/lib/routing.json). Reads images, PDFs and video.
  codex-exec  codex exec (attaches the image with -i, no read tool needed).
              PDFs are rasterized and every page attached.
  copilot  GitHub Copilot CLI (GPT-5.4). PDFs are rasterized first.
  api      Python google-genai SDK on the 'vision' role in
           scripts/lib/gemini-models.json, at thinking_level=high.
           METERED — spends GOOGLE_API_KEY. Audio routes here automatically
           because no unmetered backend handles it; otherwise opt-in.
EOF
  exit "${1:-0}"
}

FILE="" GOAL="" BACKEND="claude" CONSENSUS=false CONSENSUS_LIST="claude,gemini,codex"
MODEL="" AGENTIC=false VERBOSE=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --file|-f)      FILE="$2"; shift 2 ;;
    --goal|-g)      GOAL="$2"; shift 2 ;;
    --backend|-b)   BACKEND="$2"; shift 2 ;;
    --consensus)
      CONSENSUS=true; shift
      # Optional argument: consume the next token only if it is not a flag.
      if [[ $# -gt 0 && "$1" != -* ]]; then CONSENSUS_LIST="$1"; shift; fi ;;
    --model|-m)     MODEL="$2"; shift 2 ;;
    --agentic|-a)   AGENTIC=true; shift ;;
    --verbose|-v)   VERBOSE=true; shift ;;
    -h|--help)      usage 0 ;;
    *) echo "Error: unknown option: $1" >&2; usage 1 ;;
  esac
done

# Audio is the one modality no unmetered backend handles: agy's Read tool
# errors on .wav (verified 2026-08-23), and claude/codex/copilot have no audio
# path at all. Route it to api rather than failing, but say so -- api spends
# GOOGLE_API_KEY and the caller did not ask for that.
route_audio_to_api() {
  case "${FILE,,}" in
    *.mp3|*.wav|*.aac|*.ogg|*.flac|*.m4a|*.opus)
      if [[ "$BACKEND" != "api" ]]; then
        echo "[look-at] audio: no unmetered backend supports it; using --backend api (METERED)." >&2
        BACKEND="api"
      fi ;;
  esac
}

# Video: the claude-code wrappers' Read tool has no video path, and agy reads it natively.
route_video_to_agy() {
  case "${FILE,,}" in
    *.mp4|*.mov|*.webm|*.mkv|*.avi|*.m4v)
      case "$BACKEND" in
        claude|gemini|codex)
          echo "[look-at] video: using --backend agy (the claude-code wrappers cannot read video)." >&2
          BACKEND="agy" ;;
      esac ;;
  esac
}

[[ -z "$FILE" ]] && { echo "Error: --file is required" >&2; usage 1; }
[[ -z "$GOAL" ]] && { echo "Error: --goal is required" >&2; usage 1; }
[[ -f "$FILE" ]] || { echo "Error: file not found: $FILE" >&2; exit 1; }

FILE="$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")"
route_audio_to_api
route_video_to_agy
IMAGE_DIR="$(dirname "$FILE")"
FULL_PROMPT="Read the file at $FILE. $GOAL"

# Rasterize a PDF to page PNGs for backends that cannot ingest PDFs. Echoes the
# temp directory; the caller owns removing it.
rasterize_pdf() {
  local tmpdir pages
  command -v pdftoppm >/dev/null 2>&1 || {
    echo "Error: pdftoppm (poppler-utils) is required to send a PDF to this backend." >&2
    echo "Use --backend claude, which reads PDFs natively." >&2
    return 1
  }
  tmpdir="$(mktemp -d)"
  pdftoppm -r 200 -png "$FILE" "$tmpdir/page" >/dev/null 2>&1 || {
    rm -rf "$tmpdir"; echo "Error: failed to rasterize PDF." >&2; return 1
  }
  pages=("$tmpdir"/page*.png)
  [[ -e "${pages[0]}" ]] || { rm -rf "$tmpdir"; echo "Error: PDF produced no pages." >&2; return 1; }
  printf '%s' "$tmpdir"
}

# The model of the Claude Code session that called this script: the latest assistant turn in its
# transcript, so a /model switch mid-session is followed. Empty outside a session or when the
# transcript cannot be found, and the wrapper then uses its own default.
parent_model() {
  local sid="${CLAUDE_CODE_SESSION_ID:-}" t
  [[ -n "$sid" ]] || return 0
  for t in "$HOME"/.claude/projects/*/"$sid".jsonl; do
    [[ -f "$t" ]] || continue
    # <synthetic> marks harness-written turns, which name no real model.
    jq -r 'select(.type == "assistant") | .message.model // empty | select(startswith("claude-"))' "$t" 2>/dev/null | tail -n 1
    return 0
  done
}

# claude, gemini and codex: one Read-only claude-code -p call on a CLIProxyAPI wrapper. The
# wrappers bill their pooled subscriptions, never this session's own account (plain `claude`).
#
# LOOK_AT_NESTED tells image-read-guard.ts to stand down inside this child. Without it the
# guard denies the child's Read and points it back at this script, which spawns another child:
# unbounded recursion, not a slow call.
run_wrapper() {
  local wrapper="$1" model="$2"
  if $VERBOSE; then echo "[look-at] backend=$wrapper${model:+ model=$model}" >&2; fi
  local args=(-p "$FULL_PROMPT" --allowed-tools Read --add-dir "$IMAGE_DIR")
  [[ -n "$model" ]] && args+=(--model "$model")
  LOOK_AT_NESTED=1 "$wrapper" "${args[@]}"
}

run_claude() { run_wrapper claude-code "${MODEL:-$(parent_model)}"; }

run_copilot() {
  if $VERBOSE; then echo "[look-at] backend=copilot model=gpt-5.4" >&2; fi
  # agy reads PDFs and video natively through its Read tool -- verified
  # 2026-08-23 on a 2-page PDF and a 3s mp4. No rasterization needed.
  local dir="$IMAGE_DIR" prompt="$FULL_PROMPT" tmpdir="" pages=()
  if false; then
    :
    prompt="The document has been rendered to ${#pages[@]} page image(s): ${pages[*]}. Read them all. $GOAL"
  fi
  LOOK_AT_NESTED=1 copilot --model gpt-5.4 --allow-all-tools --add-dir "$dir" -p "$prompt"
}

run_agy() {
  # Gemini Flash at high reasoning, via Antigravity OAuth. Unmetered. The default is the
  # first available gemini candidate of routing.json's 'vision' kind (route.ts), the one
  # table --refresh keeps current: agy's ids spell the reasoning level into the name, so
  # the API's 'vision' role is not interchangeable. MODEL stays the explicit override.
  local model="$MODEL" decision
  if [[ -z "$model" ]]; then
    decision="$(bun "$ROUTE_TS" --row '{"kind":"vision","provider":"gemini"}')" || {
      echo "Error: route.ts could not route kind 'vision' on provider gemini ($ROUTE_TS)." >&2
      echo "Run 'bun $ROUTE_TS --refresh', or pass --model explicitly." >&2
      return 1
    }
    model="$(jq -r '.model // empty' <<<"$decision")"
    # Empty is checked as well as the exit status: a bare `--model ""` would reach
    # agy as a silent fallback to whatever its own default happens to be.
    [[ -n "$model" ]] || {
      echo "Error: route.ts returned no model for kind 'vision': $decision" >&2
      echo "Pass --model explicitly, or repair $ROUTE_TS." >&2
      return 1
    }
  fi
  if $VERBOSE; then echo "[look-at] backend=agy model=$model" >&2; fi
  # agy reads PDFs and video natively through its Read tool -- verified
  # 2026-08-23 on a 2-page PDF and a 3s mp4, both correct. No rasterization,
  # which loses selectable text and costs a 200dpi render per page.
  local args=(-p "$FULL_PROMPT" --add-dir "$IMAGE_DIR" --dangerously-skip-permissions --model "$model")
  LOOK_AT_NESTED=1 agy "${args[@]}"
}

run_codex() {
  if $VERBOSE; then echo "[look-at] backend=codex${MODEL:+ model=$MODEL}" >&2; fi
  # codex attaches images directly with -i, so it never needs a read tool --
  # and never trips image-read-guard. `-p` here would mean --profile, not print;
  # the non-interactive entry point is the `exec` subcommand.
  local dir="$IMAGE_DIR" images=("$FILE") tmpdir=""
  if [[ "${FILE,,}" == *.pdf ]]; then
    tmpdir="$(rasterize_pdf)" || return 1
    # shellcheck disable=SC2064
    trap "rm -rf '$tmpdir'" RETURN
    images=("$tmpdir"/page*.png)
    dir="$tmpdir"
  fi
  local args=(exec -s read-only --skip-git-repo-check -C "$dir")
  for img in "${images[@]}"; do args+=(-i "$img"); done
  [[ -n "$MODEL" ]] && args+=(-m "$MODEL")
  # `--` is load-bearing: `-i/--image` is variadic, so a bare trailing prompt is
  # swallowed as another image path and codex then blocks reading stdin.
  args+=(-- "$GOAL")
  LOOK_AT_NESTED=1 codex "${args[@]}" < /dev/null
}

run_api() {
  if $VERBOSE; then echo "[look-at] backend=api (METERED)" >&2; fi
  local args=(--file "$FILE" --goal "$GOAL")
  [[ -n "$MODEL" ]] && args+=(--model "$MODEL")
  $AGENTIC && args+=(--agentic)
  $VERBOSE && args+=(--verbose)
  # --script honors look_at.py's inline PEP 723 metadata, so uv provisions
  # google-genai into an ephemeral env instead of relying on the ambient python.
  uv run --script "$SCRIPT_DIR/look_at.py" "${args[@]}"
}

run_backend() {
  case "$1" in
    claude)     run_claude ;;
    gemini)     run_wrapper gemini-code "$MODEL" ;;
    codex)      run_wrapper codex-code "$MODEL" ;;
    agy)        run_agy ;;
    codex-exec) run_codex ;;
    copilot)    run_copilot ;;
    api)        run_api ;;
    *) echo "Error: unknown backend '$1' (use claude, gemini, codex, agy, codex-exec, copilot, or api)" >&2; return 1 ;;
  esac
}

label_for() {
  case "$1" in
    claude)     echo "CLAUDE (claude-code)" ;;
    gemini)     echo "GEMINI (gemini-code)" ;;
    codex)      echo "CODEX (codex-code)" ;;
    codex-exec) echo "CODEX (exec)" ;;
    agy)        echo "AGY (Antigravity)" ;;
    copilot) echo "COPILOT (GPT-5.4)" ;;
    api)     echo "GEMINI API" ;;
    *)       echo "${1^^}" ;;
  esac
}

if $CONSENSUS; then
  IFS=',' read -r -a BACKENDS <<<"$CONSENSUS_LIST"
  [[ ${#BACKENDS[@]} -ge 2 ]] || { echo "Error: --consensus needs at least two backends" >&2; exit 1; }
  if $VERBOSE; then echo "[look-at] consensus: ${BACKENDS[*]}" >&2; fi

  outs=() pids=()
  for b in "${BACKENDS[@]}"; do
    out="$(mktemp)"; outs+=("$out")
    run_backend "$b" >"$out" 2>&1 &
    pids+=($!)
  done
  # shellcheck disable=SC2064
  trap "rm -f ${outs[*]}" EXIT

  status=()
  for pid in "${pids[@]}"; do
    if wait "$pid"; then status+=(ok); else status+=(fail); fi
  done

  for i in "${!BACKENDS[@]}"; do
    [[ $i -eq 0 ]] || echo ""
    echo "=== $(label_for "${BACKENDS[$i]}") ==="
    if [[ "${status[$i]}" == fail ]]; then
      echo "[ERROR] ${BACKENDS[$i]} backend failed"
      cat "${outs[$i]}"
    else
      cat "${outs[$i]}"
    fi
  done
  exit 0
fi

run_backend "$BACKEND"
