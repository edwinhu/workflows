#!/usr/bin/env bash
# grind.sh -- an unattended agent loop whose entire memory is one append-only journal.
#
# The loop calls a FRESH model process per iteration and keeps nothing between them. There is no
# pidfile, no state file, no lock and no cache: the iteration counter, the floor set, the pid and
# whether a stop was requested are all DERIVED by reading the journal, because two files that can
# disagree about one fact are a bug generator.
#
# Three properties carry a loop that runs for days:
#
#   1. A model call is spent only when a decision exists. While --gate exits non-zero the loop
#      records a wait, sleeps, and never invokes the runner. The verdict on a ten-hour grid job
#      comes from a shell command, not from asking a model whether the job finished.
#   2. The loop never grades itself. Continue-or-stop is --check's exit code and nothing else. The
#      agent's only write channel is `append`, and that channel carries OBSERVATIONS, never verdicts:
#      it takes a whitelist of agent-owned kinds, so no record the agent can write ends the run,
#      declares success, or is mistaken for the loop's own bookkeeping. `stop` is the operator's
#      command and is refused from inside an iteration, and `status` reports the run's outcome from
#      the last LOOP-owned record, so nothing the agent appends afterwards erases it.
#   3. A key recorded as a floor is injected into EVERY later prompt as an exclusion, until a reopen
#      naming that key retracts it. Without that, an amnesiac iteration re-diagnoses the same dead
#      item every pass, for a week.
#
# And the property that makes an append-only log worth having: a record that does not fit in one
# atomic write is REFUSED -- never split, never truncated -- and every reader skips unparseable
# lines, which is what makes a journal cut short by a crash resumable rather than fatal.
#
# Exit codes: 0 check went green (done) | 2 refused (bad call, bad record) | 3 stalled
#             4 pass budget exhausted   | 5 stopped by a stop record or a signal
set -uo pipefail

# POSIX guarantees an O_APPEND write of at most PIPE_BUF bytes lands whole. That guarantee is the
# entire reason this file needs no lock while the loop and the agent both append to it -- the same
# discipline as farm.sh:131-134: one printf, no flock, write errors swallowed.
ATOMIC_BOUND=4096

# The gate's output is text the loop does not control, and a record that overruns ATOMIC_BOUND is
# refused outright -- so a wait's `why` is cut here rather than discovered to be too long at write time.
WHY_MAX=200

SELF=$(realpath -- "${BASH_SOURCE[0]}" 2>/dev/null) || SELF=${BASH_SOURCE[0]}

usage() {
  cat >&2 <<'EOF'
grind.sh -- an unattended loop whose only memory is one append-only journal.

  grind.sh run    --journal J --check CMD --prompt-file F [--gate CMD] [--runner R]
                  [--model M] [--max-iters N] [--sleep S] [--stall-after K]
                  [--exhaust-after N]
                  --stall-after K stops the run after K consecutive iterations that append no
                  progress record; attempts and notes are not progress (default 3, 0 disables).
                  --exhaust-after N stops offering a subject after N attempts with no progress
                  since its last progress or reopen record (default 3, 0 disables).
                  [--notify CMD|none] [--notify-to SESSION] [--wait-alert N] [--push]
                  default: the launching session's watcher wakes it from the event stream;
                  agent-msg only for --notify-to <other session>, or with no stream or no live
                  watcher there. Plus herdr if installed; CMD replaces it and gets
                  GRIND_STATE, GRIND_EXIT, GRIND_JOURNAL.
                  A failed notification never changes the exit code.
                  --wait-alert N announces every Nth CONSECUTIVE wait through that same channel
                  without ending the run (default 6, 0 disables); the command also gets
                  GRIND_WAITS and GRIND_WHY, the gate's last output line.
                  --push also sends every announcement as a phone push (claude -p calling
                  PushNotification), because agent-msg to an idle session can be stored and
                  never delivered. Opt-in, so test runs never reach a phone.
                  [--no-events] stops writing the farm-events record the launching session's
                  watcher mod reads; on by default, and a loop that dies hard is only
                  noticed because that record is there.
                  [--no-review] [--review-every N]
                  With a reviewProvider set for the folder (.claude-workflows.json), one
                  advisory farm review of the prompt, check and gate before the first
                  iteration, skipped on a resume whose inputs are unchanged (--no-review skips
                  it); a convergence review of the journal after every Nth iteration
                  (default 10, 0 disables); and one before a stalled exit. Reviews never
                  decide anything: the next prompt names the findings file as GRIND_REVIEW.
                  GRIND_NO_REVIEW=1 in the environment turns off every review.
  grind.sh append --journal J '{"kind":"progress","key":"..."}'
  grind.sh floors --journal J
  grind.sh status --journal J
  grind.sh tail   --journal J [-n N] [-f]
  grind.sh stop   --journal J [--why TEXT]

exit: 0 done | 2 refused | 3 stalled | 4 budget exhausted | 5 stopped
EOF
  exit 2
}

# Exit 2 is "you called me wrong", distinct from the loop's own verdicts.
refuse() { printf 'grind: %s\n' "$*" >&2; exit 2; }
warn()   { printf 'grind: %s\n' "$*" >&2; }
now()    { local t; printf -v t '%(%Y-%m-%dT%H:%M:%S%z)T' -1; printf '%s' "$t"; }
want_int() { case "$2" in ''|*[!0-9]*) refuse "$1 needs a non-negative integer, got: $2" ;; esac; }

# ------------------------------------------------------------------ the write side

# Append ONE record. Refuses -- and writes nothing at all -- when the record is not a single JSON
# object on a single line, or when it does not fit in one atomic write. Splitting an oversized
# record across two writes would leave a log nobody can replay, which is strictly worse than
# refusing the record; truncating it to fit would be worse still, because the result still parses.
#
# A WRITE error (unwritable path, full disk) is swallowed rather than refused: logging must never be
# the thing that kills a week-long run. `run` proves the journal is writable once, before the loop.
journal_append() {
  local j=$1 rec=$2 lead='' n
  case "$rec" in
    *$'\n'*|*$'\r'*)
      printf 'grind: refused: a record must be ONE line; %s\n' 'not split across two' >&2; return 2 ;;
  esac
  # Bytes, not characters: ${#rec} counts characters under a UTF-8 locale and would wave through a
  # multibyte record that overruns the bound on disk. +2 covers this record's own newline and the
  # repair newline below.
  n=$(printf '%s' "$rec" | wc -c); n=${n//[^0-9]/}
  if [ "${n:-0}" -gt "$((ATOMIC_BOUND - 2))" ]; then
    printf 'grind: refused: record is %s bytes, over the %s-byte single-write bound; not split, not truncated\n' \
      "$n" "$ATOMIC_BOUND" >&2
    return 2
  fi
  jq -e -s 'length == 1 and (.[0] | type == "object")' >/dev/null 2>&1 <<<"$rec" || {
    printf 'grind: refused: not one JSON object on one line\n' >&2; return 2; }

  mkdir -p -- "$(dirname -- "$j")" 2>/dev/null || true
  # A journal whose last line was cut short by a crash has no trailing newline. Appending straight
  # on would fuse this record onto that fragment and lose BOTH; one leading newline separates them,
  # inside the same single write.
  if [ -s "$j" ] && [ -n "$(tail -c 1 -- "$j" 2>/dev/null)" ]; then lead=$'\n'; fi
  printf '%s%s\n' "$lead" "$rec" >>"$j" 2>/dev/null || true
}

# ------------------------------------------------------------ the agent's channel

# An appended record may say what the agent FOUND. It may never say how the run ENDED, and it may
# never be mistaken for the loop's own bookkeeping. An amnesiac iteration is not hostile, it is
# uninformed: it reconstructs the record shape from its prompt and gets a field wrong, or decides the
# task looks impossible and says so in the only channel it has. Both are reachable, and the loop
# survives neither if the record lands.
AGENT_KINDS='progress floor attempt note reopen'
# Every kind the agent may not write, and -- the same fact read the other way -- every kind `status`
# will believe about how the run ended. One list, because a second one could disagree with it.
# `stop` is the operator's record and `stopped` is the loop's answer to it; neither is the agent's.
LOOP_KINDS='start iter iter_end wait done stalled budget stop stopped review'

# A WHITELIST, not a blacklist: an unrecognised kind is refused, which disposes of every near-miss
# spelling ("Stop", " stop", a unicode lookalike) without enumerating any of them, since the reader
# matches the kind exactly too. Where a record carries duplicate keys, this reads the same one the
# reader will -- both go through jq, and jq keeps the last.
#
# Prints why and returns 2; the caller turns that into the exit status. This is the AGENT's gate, so
# it is called from `append` alone -- the loop and the operator write through journal_append, which
# is how `stop` stays available to the operator and out of reach of the agent.
check_agent_record() {
  local rec=$1 kind
  jq -e -s 'length == 1 and (.[0] | type == "object")' >/dev/null 2>&1 <<<"$rec" || {
    printf 'grind: refused: not one JSON object on one line\n' >&2; return 2; }

  kind=$(jq -r -s '.[0].kind | if type == "string" then . else "" end' <<<"$rec" 2>/dev/null)
  case "$kind" in
    progress|floor|attempt|note|reopen) ;;
    *)
      printf 'grind: refused: kind %s is not yours to write; the agent may append [%s], the loop owns [%s]\n' \
        "${kind:-(missing)}" "$AGENT_KINDS" "$LOOP_KINDS" >&2
      return 2 ;;
  esac

  # A floor with no key passes every shape check and is then dropped by the reader, which filters on
  # `.key != null`. The agent believes the key is closed, the next prompt says it is open, and the
  # loop re-diagnoses it forever -- the exact non-convergence floors exist to prevent. Refuse it at
  # the door, where the agent still gets a non-zero exit it can see, rather than accepting a record
  # that means nothing. Whitespace is not a key either: it reaches the prompt as a blank exclusion.
  if [ "$kind" = floor ]; then
    jq -e -s '.[0].key | (type == "string" or type == "number") and (tostring | test("[^[:space:]]"))' \
      >/dev/null 2>&1 <<<"$rec" || {
      printf 'grind: refused: a floor needs a non-empty key; without one the reader drops it and the key is re-diagnosed forever\n' >&2
      return 2; }
  fi

  # A reopen is the ONLY thing that puts an exhausted subject or a floored key back in front of an
  # iteration, so it has to name what it reopens and what changed. A reopen with neither would reset
  # the count on the strength of nothing, which is how a subject that is genuinely dead gets
  # re-attempted forever -- the same non-convergence a keyless floor causes, read from the other side.
  # `subject` resets that subject's attempt count; `key` retracts the floor filed under that key.
  if [ "$kind" = reopen ]; then
    jq -e -s '.[0] | [.subject, .key] | any((type == "string" or type == "number") and (tostring | test("[^[:space:]]")))' \
      >/dev/null 2>&1 <<<"$rec" || {
      printf 'grind: refused: a reopen needs a non-empty subject (resets its attempt count) or key (retracts that floor), and a non-empty rerunReason saying what changed\n' >&2
      return 2; }
    jq -e -s '.[0].rerunReason | type == "string" and test("[^[:space:]]")' \
      >/dev/null 2>&1 <<<"$rec" || {
      printf 'grind: refused: a reopen needs a non-empty rerunReason; reopening a subject without saying what changed re-attempts a dead subject forever\n' >&2
      return 2; }
  fi
  return 0
}

# ------------------------------------------------------------------ the read side

# The ONLY reader. One pass over the journal per call, so the floor set can never be read from a
# different moment than the iteration number it is injected beside. `fromjson?` drops a line that
# does not parse instead of aborting the scan -- that skip is what makes a journal truncated by a
# crash resumable, and it must never be turned into an error.
JQ_SCAN='
  def clean: tostring | gsub("[\\n\\r\\t]"; " ");
  ($own | split(" ") | map(select(. != ""))) as $loop
  | [inputs | fromjson? | select(type == "object")] as $r
  | ([$r[] | select(.kind == "iter") | .i | numbers] | max // 0) as $maxi
  | ([$r | to_entries[] | select(.value.kind == "progress") | .key] | last) as $lp
  | ([$r | to_entries[] | select(.value.kind == "iter") | .key
       | select($lp == null or . > $lp)] | length) as $stall
  | ([$r | to_entries[] | select(.value.kind == "stopped") | .key] | last) as $ls
  | ([$r | to_entries[] | select(.value.kind == "stop") | .key
       | select($ls == null or . > $ls)] | length) as $stops
  | ([$r[] | select(.kind == "start") | .pid | numbers] | last) as $pid
  # A reopen carrying the key of a floor retracts that floor; a floor filed after the reopen is live
  # again. Journal position decides, never a timestamp: the order lines landed is the only order an
  # append-only file guarantees.
  | ([$r | to_entries[] | select(.value.kind == "reopen") | select(.value.key != null)
       | {i: .key, key: (.value.key | clean)}]) as $retracts
  | ([$r | to_entries[] | select(.value.kind == "floor") | select(.value.key != null)
       | {i: .key, key: (.value.key | clean), why: ((.value.why // "") | clean)}]
     | group_by(.key) | map(
         .[0].key as $k
         | ([$retracts[] | select(.key == $k) | .i] | max) as $lr
         | [.[] | select($lr == null or .i > $lr)] | .[0] // empty
         | {key, why})) as $floors
  # Notes are the steering channel and are read in journal order, newest last, with NO dedupe by
  # key: a second note about the same key corrects the first rather than duplicating it. Only the
  # newest $notemax survive, so a loop steered for a week does not grow its own prompt without end.
  | ([$r[] | select(.kind == "note")
       | {key: ((.key // "") | clean), note: ((.note // .why // "") | clean)}]
     | .[-($notemax | tonumber):]) as $notes
  # How the run ENDED is read from the last LOOP-owned record, never the positional last one: the
  # agent may legitimately append a progress record after the loop has written done, and a reader
  # that took the final line would report a finished run as still working. Matched exactly against
  # the whitelist, so " done", "Done" and a unicode lookalike are all simply not loop-owned.
  # Subjects group work on one family across iterations, and their attempt count is DERIVED here for
  # the same reason the floor set is: a count kept anywhere else could disagree with the journal
  # about whether a subject is still worth a pass. The count runs from the last progress OR reopen
  # record on that subject, whichever is later -- both are "something changed, look again". Whether that
  # count means EXHAUSTED belongs to the caller, because the threshold is a run flag and this scan is
  # also read by status and floors, which have no flag.
  | ([$r | to_entries[]
       | select(.value.subject != null)
       | {i: .key, kind: (.value.kind | strings // ""), subj: (.value.subject | clean),
          text: ((.value.note // .value.why // "") | clean)}
       | select(.subj | test("[^[:space:]]"))
       | select(.kind == "attempt" or .kind == "progress" or .kind == "reopen")]
     | group_by(.subj) | map(
         ([.[] | select(.kind == "progress" or .kind == "reopen") | .i] | last) as $reset
         | {subj: .[0].subj,
            touch: (.[-1].i),
            work: ([.[] | select(.kind == "attempt" or .kind == "progress")] | length),
            attempts: ([.[] | select(.kind == "attempt")
                         | select($reset == null or .i > $reset)] | length),
            progress: ([.[] | select(.kind == "progress")] | length),
            last: (([.[] | select(.kind == "attempt") | .text] | last // "")[0:($lastmax | tonumber)])})
     # A note mentioning a subject is steering, not work done on it, so a subject with no attempt and
     # no progress is not listed. The newest $subjmax survive, oldest first, so a loop that has
     # touched hundreds of subjects does not grow its own prompt without end.
     | map(select(.work > 0)) | sort_by(.touch) | .[-($subjmax | tonumber):]) as $subjects
  | ([$r[] | .kind | strings | select(IN($loop[]))] | last) as $lastloop
  | ([$r[] | select(.kind == "iter_end") | .tokensW | numbers] | add // 0) as $tokensW
  # Reviews are advisory and touch none of the counters above, each of which selects its own kind.
  # Read here only for the prompt line, the launch-hash skip and the once-per-iteration rule.
  | [$r[] | select(.kind == "review")] as $rv
  | ($rv | last) as $lrv
  | ([$rv[] | select(.phase == "launch") | .hash | strings] | unique) as $lhash
  | ([$rv[] | select(.phase == "periodic") | .i | numbers] | max // -1) as $rvper
  | ([$rv[] | select(.phase == "stall") | .i | numbers] | max // -1) as $rvstall
  | "next_i=\($maxi + 1)",
    "tokens_w=\($tokensW)",
    "stall=\($stall)",
    "stops=\($stops)",
    "pid=\($pid // "")",
    "last=\(($r | last | .kind? // "") | clean)",
    "loop_last=\(($lastloop // "") | clean)",
    ($floors[] | "floor=\(.key)\t\(.why)"),
    ($notes[] | "note=\(.key)\t\(.note)"),
    ($subjects[] | "subject=\(.subj)\t\(.attempts)\t\(.progress)\t\(.last)"),
    "review_periodic_i=\($rvper)",
    "review_stall_i=\($rvstall)",
    ($lhash[] | "review_hash=\(clean)"),
    (if $lrv == null then empty else
       "review_last=\(($lrv.phase // "") | clean)\t\(($lrv.i // 0) | clean)\t\(($lrv.findings // "") | clean)" end)
'

# How many operator notes reach a prompt. The newest ones, because a note appended today corrects
# the one appended last week rather than queueing behind it.
NOTE_MAX=10

# How many subjects reach a prompt, and how much of one subject's newest attempt is quoted. The
# newest subjects, because the block is a working set rather than a history -- the journal is the
# history. The excerpt is cut so one chatty attempt cannot crowd out twenty-nine other subjects.
SUBJECT_MAX=30
# Also caps a floor's `why` in the prompt: floors are retired only by an explicit reopen, so unbounded
# reasons are the one block that grows until the whole -p argument overruns MAX_ARG_STRLEN and every
# exec fails.
PROMPT_EXCERPT_MAX=200

# Attempts on ONE subject since its last reset before the prompt stops offering it. 0 disables the
# feature outright: every subject stays open however many passes it has cost.
EXHAUST_AFTER=3

# A sentinel, not a plausible value. A failed scan has to leave behind something the guard at the
# bottom of scan_journal can SEE: initialised to the literal 1, as it was, the guard could never fire
# and an unreadable journal read as a virgin one -- counter back to 1, every floor gone, and a fresh
# agent handed an iteration the journal already records.
SCAN_NEXT_I=- SCAN_TOKENS_W=0 SCAN_STALL=0 SCAN_STOPS=0 SCAN_PID= SCAN_LAST= SCAN_LOOP_LAST=
FLOOR_KEYS=() FLOOR_WHY=()
NOTE_KEYS=() NOTE_TEXT=()
SUBJ_KEYS=() SUBJ_ATTEMPTS=() SUBJ_PROGRESS=() SUBJ_LAST=()
REVIEW_HASHES=() REVIEW_PERIODIC_I=-1 REVIEW_STALL_I=-1 REVIEW_PHASE= REVIEW_I= REVIEW_FINDINGS=

scan_journal() {
  local j=$1 out rc line k v sj sa sp sl
  SCAN_NEXT_I=- SCAN_TOKENS_W=0 SCAN_STALL=0 SCAN_STOPS=0 SCAN_PID= SCAN_LAST= SCAN_LOOP_LAST=
  FLOOR_KEYS=() FLOOR_WHY=()
  NOTE_KEYS=() NOTE_TEXT=()
  SUBJ_KEYS=() SUBJ_ATTEMPTS=() SUBJ_PROGRESS=() SUBJ_LAST=()
  REVIEW_HASHES=() REVIEW_PERIODIC_I=-1 REVIEW_STALL_I=-1 REVIEW_PHASE= REVIEW_I= REVIEW_FINDINGS=
  # Absent or empty is a genuinely virgin journal: there is nothing to read and numbering starts at
  # 1. This is the ONLY path that invents a counter, and it is settled before jq is ever asked.
  if [ ! -s "$j" ]; then SCAN_NEXT_I=1; return 0; fi

  # jq's OWN exit status decides whether the scan happened -- never the shape of its output. Handed
  # a journal it cannot open, jq prints a complete and entirely plausible scan (next_i=1, stall=0, no
  # floors) and exits 2; a reader that believed that output would reset the state the loop depends
  # on, and would look right doing it.
  # The journal is named as an ARGUMENT, not redirected onto stdin: a shell redirect that fails
  # never runs jq at all, so there is no exit status of jq's to read. `--` for the same reason the
  # rest of this file uses it -- a path may begin with a dash.
  out=$(jq -Rrn --arg own "$LOOP_KINDS" --arg notemax "$NOTE_MAX" \
    --arg subjmax "$SUBJECT_MAX" --arg lastmax "$PROMPT_EXCERPT_MAX" "$JQ_SCAN" -- "$j" 2>/dev/null); rc=$?
  if [ "$rc" -ne 0 ]; then
    warn "journal scan of $j failed (jq exit $rc); refusing to reset state"
    return 1
  fi

  while IFS= read -r line; do
    k=${line%%=*}; v=${line#*=}
    case "$k" in
      next_i) SCAN_NEXT_I=$v ;;
      tokens_w) SCAN_TOKENS_W=$v ;;
      stall)  SCAN_STALL=$v ;;
      stops)  SCAN_STOPS=$v ;;
      pid)    SCAN_PID=$v ;;
      last)   SCAN_LAST=$v ;;
      loop_last) SCAN_LOOP_LAST=$v ;;
      floor)
        if [[ $v == *$'\t'* ]]; then
          FLOOR_KEYS+=("${v%%$'\t'*}"); FLOOR_WHY+=("${v#*$'\t'}")
        else
          FLOOR_KEYS+=("$v"); FLOOR_WHY+=("")
        fi ;;
      note)
        if [[ $v == *$'\t'* ]]; then
          NOTE_KEYS+=("${v%%$'\t'*}"); NOTE_TEXT+=("${v#*$'\t'}")
        else
          NOTE_KEYS+=("$v"); NOTE_TEXT+=("")
        fi ;;
      # Four tab-separated fields, always emitted together, so a missing one means a scan this reader
      # does not understand rather than a subject with no attempts. `clean` has already flattened
      # tabs out of the subject and the excerpt, so the split cannot land mid-field.
      subject)
        IFS=$'\t' read -r sj sa sp sl <<<"$v"
        SUBJ_KEYS+=("$sj"); SUBJ_ATTEMPTS+=("${sa:-0}")
        SUBJ_PROGRESS+=("${sp:-0}"); SUBJ_LAST+=("${sl:-}") ;;
      review_periodic_i) REVIEW_PERIODIC_I=$v ;;
      review_stall_i)    REVIEW_STALL_I=$v ;;
      review_hash)       REVIEW_HASHES+=("$v") ;;
      review_last)       IFS=$'\t' read -r REVIEW_PHASE REVIEW_I REVIEW_FINDINGS <<<"$v" ;;
    esac
  done <<<"$out"
  # The second half of the same rule, for the case where jq exits 0 having emitted no counter: the
  # sentinel is still sitting there, and a counter that is not a number is not a counter. A scan that
  # produced nothing usable must not silently restart the numbering at 1 and hand an
  # already-attempted iteration back to a fresh agent.
  case "$SCAN_NEXT_I" in ''|*[!0-9]*) warn "journal scan of $j produced no iteration counter; refusing to reset state"; return 1 ;; esac
  case "$SCAN_STALL" in ''|*[!0-9]*) SCAN_STALL=0 ;; esac
  case "$SCAN_STOPS" in ''|*[!0-9]*) SCAN_STOPS=0 ;; esac
  case "$SCAN_PID"   in *[!0-9]*)    SCAN_PID= ;; esac
  return 0
}

# ------------------------------------------------------------------ the prompt

# Everything a fresh, amnesiac process needs: where to write, which iteration it is, and which keys
# are closed. The floors are read at the TOP of the pass that builds this, so a key filed by the
# previous iteration is already in hand.
build_prompt() {
  local body=$1 j=$2 i=$3 n state
  printf 'GRIND_JOURNAL: %s\n' "$j"
  printf 'GRIND_SH: %s\n' "$SELF"
  printf 'GRIND_ITER: %s\n' "$i"
  if [ "${#FLOOR_KEYS[@]}" -eq 0 ]; then
    printf 'GRIND_FLOORS: none recorded yet.\n'
  else
    printf 'GRIND_FLOORS: these keys are CLOSED. Do NOT re-attempt, re-diagnose or re-open them.\n'
    for n in "${!FLOOR_KEYS[@]}"; do
      printf '  %s\t%s\n' "${FLOOR_KEYS[$n]}" "${FLOOR_WHY[$n]:0:$PROMPT_EXCERPT_MAX}"
    done
  fi
  # What earlier iterations already tried, grouped by subject. Without it an attempt record is
  # write-only: the next amnesiac pass re-diagnoses the same family under a different key.
  if [ "${#SUBJ_KEYS[@]}" -eq 0 ]; then
    printf 'GRIND_SUBJECTS: none.\n'
  else
    printf 'GRIND_SUBJECTS: work so far by subject. Exhausted subjects are excluded like floors: do not pick one unless you first append a reopen record naming what changed.\n'
    for n in "${!SUBJ_KEYS[@]}"; do
      state=open
      [ "$EXHAUST_AFTER" -gt 0 ] && [ "${SUBJ_ATTEMPTS[$n]}" -ge "$EXHAUST_AFTER" ] && state=EXHAUSTED
      printf '  %s\tattempts=%s\tprogress=%s\t%s\tlast=%s\n' \
        "${SUBJ_KEYS[$n]}" "${SUBJ_ATTEMPTS[$n]}" "${SUBJ_PROGRESS[$n]}" "$state" "${SUBJ_LAST[$n]}"
    done
  fi
  # The operator's steering channel. An iteration never opens the journal file, so a note that is
  # not printed here is a note nobody reads.
  if [ "${#NOTE_KEYS[@]}" -eq 0 ]; then
    printf 'GRIND_NOTES: none.\n'
  else
    printf 'GRIND_NOTES: operator notes, newest last. Act on them; they outrank the prompt'"'"'s ranking.\n'
    for n in "${!NOTE_KEYS[@]}"; do
      printf '  %s\t%s\n' "${NOTE_KEYS[$n]}" "${NOTE_TEXT[$n]}"
    done
  fi
  # The newest review only, and only when it left a file: a failed review has nothing to read.
  if [ -n "$REVIEW_FINDINGS" ] && [ -r "$REVIEW_FINDINGS" ]; then
    printf 'GRIND_REVIEW: %s (%s review after iteration %s). Read it before choosing what to try; it is advisory and the check is the only judge.\n' \
      "$REVIEW_FINDINGS" "$REVIEW_PHASE" "$REVIEW_I"
  fi
  cat <<EOF
GRIND_PROTOCOL: the journal file at GRIND_JOURNAL is your ONLY write channel to this loop.
  $SELF append --journal $j '{"kind":"progress","key":"...","note":"..."}'
  $SELF append --journal $j '{"kind":"floor","key":"...","why":"..."}'
progress = you moved the goal. Iterations that record none are counted consecutively -- an attempt
or a note is not progress -- and the loop stops after --stall-after of them, so record one whenever you actually moved -- filing a floor
counts, but append the progress record too. floor = this key is dead for good; every later
iteration is handed it as an exclusion, which is the only reason this loop converges.
Any record may carry "subject": the family the work is about (a CIK, a shard, a fixture), which is
what groups your attempt with the earlier ones in GRIND_SUBJECTS -- use the SAME subject string an
existing line already uses rather than inventing a new one. To pick a subject listed EXHAUSTED,
first append {"kind":"reopen","subject":"...","rerunReason":"what changed"}. To work a key listed in
GRIND_FLOORS -- because something changed, or an operator note withdraws the floor -- first append
{"kind":"reopen","key":"<the floor's key>","rerunReason":"what changed"}, which retracts that floor;
filing the floor again closes it again. A reopen with no rerunReason, or with neither a subject nor
a key, is refused.
One JSON object on one line, under $ATOMIC_BOUND bytes, or the append is refused and nothing is
written. kind must be one of [$AGENT_KINDS], and a floor without a non-empty key is refused.
The loop owns [$LOOP_KINDS] and appending any of those is refused: you report what you FOUND, never
how the run ended. Nothing you write decides whether the loop stops -- that is the check command's
exit code. The stop subcommand is the operator's and is refused while you are inside an iteration,
so do not reach for it when the work looks impossible: file a floor and report what you found.

No one is watching this run. There is no one to answer a question, accept an offer, or take a next step you merely name. Do not end your turn with a progress report, a summary that announces the next step instead of taking it, a list of decisions that do not block you, or an offer to continue. While the deliverable is unmet, taking the next step is your turn. End your turn only when you are genuinely blocked, and then say exactly what blocks you.

When you change code that can be run, built, or type-checked, run a real check that exercises the change before reporting it done: the tests, type-checker or build of the project, or the changed command itself. A syntax-only check, or a check command that failed to start, does not count. Only if no real check can run here, say which one you did not run and why instead of reporting the change as done.

EOF
  printf '%s\n' "$body"
}

# ------------------------------------------------------------------ subcommands

# The ending is announced by default: agent-msg to the session that launched the run (or
# --notify-to), plus a herdr popup only where herdr is installed. --notify CMD replaces that and
# --notify none silences it. The target is captured at launch, since a detached loop outlives the
# environment it was started from. Peeled off here so the loop's terminal returns stay the single
# source of the outcome.
#
# The channel is parsed by run_loop rather than peeled off here, because a wait that has gone on too
# long has to reach the same target while the run is still going -- a notifier the loop cannot see is
# a notifier that only ever speaks after the fact. run_loop leaves it in NOTIFY/NOTIFY_TO, and this
# function still owns the terminal announcement, so the loop's returns stay the source of the outcome.
NOTIFY= NOTIFY_TO= NOTIFY_JOURNAL= PUSH=

# ---------------------------------------------------------------- the event stream
# The notification above only fires when the loop reaches an ending. A loop killed hard -- reboot,
# OOM, kill -9 -- reaches none, writes no terminal journal record either, and nothing ever says so.
# The launching session already runs a watcher for exactly that shape: the watcher mod
# (hooks/watch/watcher.ts) reads $TMPDIR/farm-events/<session>/<pid>.ndjson and wakes the session for any
# file whose pid is gone with no DONE line. So the loop files itself there.
#
# ONE protocol, not two: line shape, percent encoding and write discipline are farm.sh's
# (skills/farm-out/scripts/farm.sh:116-134), and the file is keyed on the LOOP's pid because that
# is the pid the watcher checks. Fields are named `journal=`, never `out=` or `path=` --
# farm-alive.sh matches those two by value to decide a dispatch is alive.
#
# The session is captured HERE, at process start, and never re-read: an iteration is a fresh claude
# with its own CLAUDE_CODE_SESSION_ID, and keying on that would file the loop's ending in a
# directory the launching session's watcher does not read.
GRIND_LAUNCH_SESSION=${CLAUDE_CODE_SESSION_ID:-}
EVENTS=       # the event file, once started; empty means every emit is a no-op
EVENTS_STARTED= # set once events_start wrote a START; unlike EVENTS, emit_done leaves it set
EVENTS_OFF=   # --no-events

# Byte-identical to farm.sh's and farm-alive.sh's copies: the three are one protocol. Encoding
# space, tab, = and % is what stops a journal path spelling a second field inside a well-formed line.
enc() {
  local s=${1-}
  s=${s//%/%25}; s=${s// /%20}; s=${s//$'\t'/%09}; s=${s//=/%3D}
  printf '%s' "$s"
}

# Same discipline as journal_append: one printf, O_APPEND, no lock, errors swallowed. This stream is
# a courtesy to a watcher and must never be the thing that changes a week-long run's verdict.
emit_event() { [ -n "$EVENTS" ] || return 0; printf 'grind: %s\n' "$*" >>"$EVENTS" 2>/dev/null || true; }

events_start() {
  local journal=$1 dir
  [ -z "$EVENTS_OFF" ] || return 0
  dir="${TMPDIR:-/tmp}/farm-events${GRIND_LAUNCH_SESSION:+/$GRIND_LAUNCH_SESSION}"
  mkdir -p "$dir" 2>/dev/null || return 0
  EVENTS="$dir/$$.ndjson"
  EVENTS_STARTED=1
  emit_event "START $(enc "grind $(basename -- "$journal")") cwd=$(enc "$PWD") journal=$(enc "$journal") "
}

# EVERY exit from a started run emits exactly one DONE, the signal trap included: stalled, budget and
# stopped are endings, and a monitor that saw only START would report them as deaths. Clearing EVENTS
# makes the second call a no-op, so the trap and cmd_run cannot both write one.
emit_done() { emit_event "DONE $(enc "${1:-unknown}") rc=${2:-0}"; EVENTS=; }

# The launching session's watcher wakes it from the event stream (START/WAIT/DONE), so an agent-msg
# to that same session only duplicates the wake as a HELD message (no-mode-asserted on a
# bypassPermissions recipient). That holds only while a watcher runs there: its beacon
# $TMPDIR/farm-events/<session>/watcher.alive (hooks/watch/runs.ts BEACON) holds epoch seconds and is
# fresh within 60 s (BEACON_FRESH_MS = 4 * TICK_MS), checked in TMPDIR and /tmp as early-stop.ts does.
# agent-msg stays for --notify-to naming another session, for no stream, and for no live watcher.
watcher_beacon_fresh() {
  local root ts now
  now=$(date +%s)
  for root in "${TMPDIR:-/tmp}" /tmp; do
    ts=$(tr -d '[:space:]' <"${root%/}/farm-events/$1/watcher.alive" 2>/dev/null) || continue
    case "$ts" in ''|*[!0-9]*) continue ;; esac
    [ $((now - ts)) -le 60 ] && [ $((ts - now)) -le 60 ] && return 0
  done
  return 1
}

stream_wakes() {
  [ -n "$EVENTS_STARTED" ] && [ -n "$GRIND_LAUNCH_SESSION" ] && [ "${1:-}" = "$GRIND_LAUNCH_SESSION" ] \
    && watcher_beacon_fresh "$GRIND_LAUNCH_SESSION"
}

cmd_run() {
  local rc=0
  NOTIFY= NOTIFY_TO=${CLAUDE_CODE_SESSION_ID:-} NOTIFY_JOURNAL= PUSH=
  run_loop "$@" || rc=$?
  local state
  case "$rc" in
    0) state=done ;; 3) state=stalled ;; 4) state=budget ;; 5) state=stopped ;;
    *) emit_done "exit$rc" "$rc"; return "$rc" ;;
  esac
  emit_done "$state" "$rc"
  export GRIND_STATE=$state GRIND_EXIT=$rc GRIND_JOURNAL=$NOTIFY_JOURNAL
  case "$NOTIFY" in
    none) ;;
    '')   notify_default "$NOTIFY_TO" ;;
    *)    bash -c "$NOTIFY" </dev/null || warn "--notify exited $?; the run's own verdict stands" ;;
  esac
  [ "$NOTIFY" = none ] || push_phone "grind loop ended: $state (exit $rc). Journal $NOTIFY_JOURNAL"
  return "$rc"
}

# agent-msg only stores the event; a session idle with no client attached never drains it
# (seq 58434, 2026-09-24). A PushNotification from a one-shot claude run reaches the operator
# away from the terminal. Bounded, and a failure never touches the verdict.
push_phone() {
  [ -n "$PUSH" ] || return 0
  command -v claude >/dev/null 2>&1 || { warn "--push: claude not on PATH"; return 0; }
  timeout 120 claude -p "Call the PushNotification tool exactly once with this message, verbatim: $1" \
    --model claude-haiku-5-5 --allowedTools=PushNotification </dev/null >/dev/null 2>&1 \
    || warn "--push: phone push failed"
  return 0
}

# A gate that has been shut for N passes in a row looks exactly like legitimate waiting from outside,
# and that is the whole defect: the run knows, and says so, without ending. Fired from inside the loop
# through the SAME channel as the ending, so an operator who configured one target hears both.
# A failure here is warned about and swallowed, for the same reason the terminal notification's is.
notify_waiting() {
  local waits=$1 why=$2 j=$3
  # First, so the stream carries the alert even if a later channel stalls. The watcher wakes the
  # launching session once per distinct waits= value.
  emit_event "WAIT $(enc "grind $(basename -- "$j")") waits=$waits why=$(enc "${why:-}") script=$(enc "$SELF") "
  [ "$NOTIFY" = none ] || push_phone "grind loop waiting: $waits consecutive gate waits. Why: ${why:-(the gate printed nothing)}. Journal $j"
  case "$NOTIFY" in
    none) return 0 ;;
    '')
      if stream_wakes "$NOTIFY_TO"; then
        :
      elif command -v agent-msg >/dev/null 2>&1; then
        if [ -n "$NOTIFY_TO" ]; then
          agent-msg send "$NOTIFY_TO" \
            "grind loop waiting: $waits consecutive gate waits, still running. Why: ${why:-(the gate printed nothing)}. Journal $j" \
            </dev/null || warn "agent-msg to $NOTIFY_TO failed; the run continues"
        else
          warn "no session to notify about $waits consecutive waits: launch from a Claude session or pass --notify-to"
        fi
      fi
      if command -v herdr >/dev/null 2>&1; then
        herdr notification show "grind: waiting ($waits consecutive)" --body "${why:-the gate printed nothing}" \
          </dev/null >/dev/null 2>&1 || warn "herdr notification failed"
      fi ;;
    *)
      GRIND_STATE=waiting GRIND_WAITS=$waits GRIND_WHY=$why GRIND_JOURNAL=$j \
        bash -c "$NOTIFY" </dev/null || warn "--notify exited $? on a wait alert; the run continues" ;;
  esac
  return 0
}

notify_default() {
  local to=$1 last
  last=$(tail -n 1 -- "$GRIND_JOURNAL" 2>/dev/null | cut -c1-200)
  if stream_wakes "$to"; then
    :
  elif command -v agent-msg >/dev/null 2>&1; then
    if [ -n "$to" ]; then
      agent-msg send "$to" "grind loop ended: $GRIND_STATE (exit $GRIND_EXIT). Journal $GRIND_JOURNAL. Status: bash $SELF status --journal $GRIND_JOURNAL" \
        </dev/null || warn "agent-msg to $to failed; the run's own verdict stands"
    else
      warn "no session to notify: launch from a Claude session or pass --notify-to"
    fi
  fi
  if command -v herdr >/dev/null 2>&1; then
    herdr notification show "grind: $GRIND_STATE (exit $GRIND_EXIT)" --body "$last" --sound done \
      </dev/null >/dev/null 2>&1 || warn "herdr notification failed"
  fi
  return 0
}

# ---------------------------------------------------------------- advisory reviews
# One read-only farm row by the folder's reviewProvider, through work's plan-review.sh, in the
# foreground. ADVISORY: its exit code is recorded and nothing else reads it, so a review can neither
# end the run nor block an iteration, and it is never re-run on its own output. The review record
# carries no kind any counter selects, so it is not progress, not an attempt and not an iteration.
PLAN_REVIEW="$(dirname -- "$SELF")/../../work/scripts/plan-review.sh"
# Set once plan-review reports no reviewProvider: nothing to ask for the rest of the run.
# GRIND_NO_REVIEW=1 sets it from the start, so no review of any phase runs (the test harness sets it:
# its loops run under ~/projects, whose folder config names a real provider).
REVIEW_OFF=${GRIND_NO_REVIEW:+1}

# The launch inputs, hashed: a resume whose prompt, check and gate are unchanged is not re-reviewed.
launch_hash() {
  local h
  h=$( { cat -- "$1"; printf '\0%s\0%s' "$2" "$3"; } | { sha256sum 2>/dev/null || shasum -a 256; } )
  printf '%s' "${h%% *}"
}

# run_review PHASE I JOURNAL PROMPTFILE CHECK GATE HASH
run_review() {
  local phase=$1 i=$2 j=$3 pf=$4 check=$5 gate=$6 hash=$7 out rc findings
  [ -z "$REVIEW_OFF" ] || return 0
  local -a args=(--grind --prompt-file "$pf" --check "$check" --journal "$j"
                 --phase "$phase" --iter "$i" --project-dir "$PWD")
  [ -n "$gate" ] && args+=(--gate "$gate")
  out=$(bash "$PLAN_REVIEW" "${args[@]}" </dev/null 2>&1); rc=$?
  [ -n "$out" ] && printf '%s\n' "$out" >&2
  if [ "$rc" -eq 0 ] && grep -qx 'plan-review: no reviewProvider set' <<<"$out"; then
    REVIEW_OFF=1; return 0
  fi
  findings=$(sed -n 's/^plan-review: findings //p' <<<"$out" | tail -n 1)
  { [ -n "$findings" ] && [ -s "$findings" ]; } || findings=
  [ "$rc" -eq 0 ] || warn "$phase review exited $rc with no findings; advisory only, the run continues"
  journal_append "$j" "$(jq -cn --arg phase "$phase" --argjson i "$i" --arg hash "$hash" \
    --arg findings "$findings" --argjson rc "$rc" --arg ts "$(now)" \
    '{kind:"review",phase:$phase,i:$i,hash:$hash,findings:$findings,rc:$rc,ts:$ts}')" \
    || warn "$phase review record refused"
  emit_event "REVIEW phase=$phase i=$i rc=$rc findings=$(enc "$findings") "
  return 0
}

run_loop() {
  local journal= check= gate= promptfile= model= runner=""
  local max_iters=0 sleep_s=60 stall_after=3 wait_alert=6 budget_total=0
  local launch_review=1 review_every=10 lhash reviewed
  while [ $# -gt 0 ]; do
    case "$1" in
      --notify)      NOTIFY=${2:?--notify needs a value};           shift 2 ;;
      --notify-to)   NOTIFY_TO=${2:?--notify-to needs a value};     shift 2 ;;
      --wait-alert)  want_int --wait-alert "${2:-}"; wait_alert=$2; shift 2 ;;
      --push)        PUSH=1;                                         shift ;;
      --no-events)   EVENTS_OFF=1;                                   shift ;;
      --journal)     journal=${2:?--journal needs a value};         shift 2 ;;
      --check)       check=${2:?--check needs a value};             shift 2 ;;
      --gate)        gate=${2:?--gate needs a value};               shift 2 ;;
      --prompt-file) promptfile=${2:?--prompt-file needs a value};  shift 2 ;;
      --model)       model=${2:?--model needs a value};             shift 2 ;;
      --runner)      runner=${2:?--runner needs a value};           shift 2 ;;
      --max-iters)   want_int --max-iters "${2:-}";   max_iters=$2;   shift 2 ;;
      --sleep)       want_int --sleep "${2:-}";       sleep_s=$2;     shift 2 ;;
      --stall-after) want_int --stall-after "${2:-}"; stall_after=$2; shift 2 ;;
      --exhaust-after) want_int --exhaust-after "${2:-}"; EXHAUST_AFTER=$2; shift 2 ;;
      --budget-total)  want_int --budget-total "${2:-}"; budget_total=$2; shift 2 ;;
      --no-review)   launch_review=;                                 shift ;;
      --review-every) want_int --review-every "${2:-}"; review_every=$2; shift 2 ;;
      *) refuse "run: unknown argument: $1" ;;
    esac
  done
  NOTIFY_JOURNAL=$journal
  [ -n "$journal" ]    || refuse "run: --journal is required"
  [ -n "$check" ]      || refuse "run: --check is required; it is the only authority on whether the goal is met"
  [ -n "$promptfile" ] || refuse "run: --prompt-file is required"
  [ -r "$promptfile" ] || refuse "run: --prompt-file $promptfile: not readable"
  [ -n "$runner" ] || refuse "run: --runner is required (gemini-code is recommended)"
  command -v "$runner" >/dev/null 2>&1 || refuse "run: --runner $runner not executable or not on PATH"

  # Prove the journal is writable BEFORE the loop: after this point a write error is swallowed, so a
  # journal that was never writable would leave a run with no record of itself.
  mkdir -p -- "$(dirname -- "$journal")" 2>/dev/null || true
  : >>"$journal" || refuse "run: --journal $journal: cannot append"

  local body; body=$(cat -- "$promptfile")
  lhash=$(launch_hash "$promptfile" "$check" "$gate")

  # Proves the journal is SCANNABLE before a single model call is spent, on the same code path the
  # loop itself uses. A run that cannot read its own history must not start: it would hand a fresh
  # agent an iteration number and a floor set it invented.
  scan_journal "$journal" || refuse "run: cannot scan $journal; refusing to start rather than reset state"

  journal_append "$journal" "$(jq -cn \
    --argjson pid "$$" --arg ts "$(now)" --arg check "$check" --arg gate "$gate" \
    --arg runner "$runner" --arg model "$model" --arg prompt "$promptfile" \
    '{kind:"start",pid:$pid,ts:$ts,check:$check,gate:$gate,runner:$runner,model:$model,prompt:$prompt}')" \
    || warn "start record refused; status will not be able to name this run's pid"

  # After the journal's own start record, so a loop that cannot record itself never announces itself
  # to a watcher either.
  events_start "$journal"

  # A run killed by the operator otherwise vanishes with `iter` as its last word, and status cannot
  # tell that from a crash. One record makes the journal honest about how the run ended.
  trap 'journal_append "$journal" "{\"kind\":\"stopped\",\"ts\":\"$(now)\",\"why\":\"signal\"}"; emit_done stopped 5; exit 5' INT TERM

  local passes=0 i rc prompt waits=0 gate_out= gate_rc why=
  local -a cmd
  while :; do
    passes=$((passes + 1))
    scan_journal "$journal" || { warn "unreadable journal; stopping rather than guessing"; return 2; }

    # 0. The operator's stop wins over everything, at the next loop boundary. A stop is pending
    #    until the loop answers it with `stopped`, so one written while nothing runs still ends the
    #    next run, and an answered one does not make the journal -- and its floors -- unresumable.
    #    Safe only because `append` refuses both kinds: the agent can neither stop nor un-stop.
    if [ "$SCAN_STOPS" -gt 0 ]; then
      journal_append "$journal" "{\"kind\":\"stopped\",\"ts\":\"$(now)\",\"why\":\"stop record\"}"
      warn "stop record honoured after $((SCAN_NEXT_I - 1)) iterations"
      return 5
    fi

    # 1. The check is the ONLY thing that can declare the work done. Never a model's opinion, never
    #    a record the agent wrote.
    if bash -c "$check"; then
      journal_append "$journal" "{\"kind\":\"done\",\"i\":$((SCAN_NEXT_I - 1)),\"ts\":\"$(now)\"}"
      warn "check green after $((SCAN_NEXT_I - 1)) iterations"
      return 0
    fi

    if [ "$max_iters" -gt 0 ] && [ "$passes" -gt "$max_iters" ]; then
      journal_append "$journal" "{\"kind\":\"budget\",\"passes\":$((passes - 1)),\"ts\":\"$(now)\"}"
      warn "pass budget of $max_iters exhausted with the check still red"
      return 4
    fi
    if [ "$budget_total" -gt 0 ] && [ "${SCAN_TOKENS_W:-0}" -ge "$budget_total" ]; then
      journal_append "$journal" "{\"kind\":\"budget\",\"ts\":\"$(now)\",\"tokensW\":$SCAN_TOKENS_W,\"cap\":$budget_total}"
      warn "loop token budget of $budget_total exhausted"
      return 4
    fi

    # 2. The supervisor. While the gate is red there is no decision to make, so no model call is
    #    spent -- this is the difference between a loop that costs a fortune and one that does not.
    #    The gate's output is CAPTURED (stdout and stderr both -- a gate that explains itself usually
    #    does so on stderr) and its last non-empty line is recorded as the wait's `why`, cut to
    #    $WHY_MAX bytes so one chatty gate can never push a record over the single-write bound. It is
    #    still echoed on, because an operator watching the terminal must not lose it to this capture.
    #    The line is arbitrary text owned by whoever wrote the gate, so it goes into the record
    #    through jq --arg and never through string concatenation.
    if [ -n "$gate" ]; then
      gate_out=$(bash -c "$gate" 2>&1); gate_rc=$?
      [ -n "$gate_out" ] && printf '%s\n' "$gate_out" >&2
      if [ "$gate_rc" -ne 0 ]; then
        why=$(printf '%s\n' "$gate_out" | grep -v '^[[:space:]]*$' | tail -n 1 | cut -c"1-$WHY_MAX")
        journal_append "$journal" "$(jq -cn --argjson pass "$passes" --arg ts "$(now)" --arg why "$why" \
          '{kind:"wait",pass:$pass,ts:$ts,why:$why}')"
        waits=$((waits + 1))
        # Every Nth wait, not just the Nth: a gate stuck shut for a week is worth saying twice.
        if [ "$wait_alert" -gt 0 ] && [ "$((waits % wait_alert))" -eq 0 ]; then
          # notify_waiting also files the WAIT line, at this same cadence: a line per wait would
          # bury the monitor under a gate that stays shut for a week.
          notify_waiting "$waits" "$why" "$journal"
        fi
        [ "$sleep_s" -gt 0 ] && sleep "$sleep_s"
        continue
      fi
    fi
    # The streak counts CONSECUTIVE waits: a pass that got past the gate is the end of one, whatever
    # it goes on to do.
    waits=0

    # 3. Checked before the call, not after, so a resumed run that is already stalled spends nothing.
    if [ "$stall_after" -gt 0 ] && [ "$SCAN_STALL" -ge "$stall_after" ]; then
      # One convergence review per stalled iteration: a resume that stalls again at the same i is
      # not re-reviewed.
      [ "$REVIEW_STALL_I" = "$((SCAN_NEXT_I - 1))" ] \
        || run_review stall "$((SCAN_NEXT_I - 1))" "$journal" "$promptfile" "$check" "$gate" "$lhash"
      journal_append "$journal" "{\"kind\":\"stalled\",\"after\":$SCAN_STALL,\"ts\":\"$(now)\"}"
      warn "$SCAN_STALL iterations recorded no progress; stopping"
      return 3
    fi

    # Reviews run here, after the check, the budgets and the gate, so none is spent on a run that is
    # done, out of budget, stopped or stalled. Whether one is due is derived from the journal.
    reviewed=
    if [ -n "$launch_review" ]; then
      launch_review=
      if ! printf '%s\n' "${REVIEW_HASHES[@]}" | grep -qxF -- "$lhash"; then
        run_review launch "$((SCAN_NEXT_I - 1))" "$journal" "$promptfile" "$check" "$gate" "$lhash"
        reviewed=1
      fi
    fi
    if [ "$review_every" -gt 0 ] && [ "$SCAN_NEXT_I" -gt 1 ] \
       && [ "$(( (SCAN_NEXT_I - 1) % review_every ))" -eq 0 ] \
       && [ "$REVIEW_PERIODIC_I" != "$((SCAN_NEXT_I - 1))" ]; then
      run_review periodic "$((SCAN_NEXT_I - 1))" "$journal" "$promptfile" "$check" "$gate" "$lhash"
      reviewed=1
    fi
    # The prompt names the newest review, so read the journal again once one has landed.
    if [ -n "$reviewed" ]; then
      scan_journal "$journal" || { warn "unreadable journal; stopping rather than guessing"; return 2; }
    fi

    i=$SCAN_NEXT_I
    journal_append "$journal" "{\"kind\":\"iter\",\"i\":$i,\"ts\":\"$(now)\"}"
    prompt=$(build_prompt "$body" "$journal" "$i")
    cmd=("$runner" -p "$prompt" --output-format stream-json --verbose)
    [ -n "$model" ] && cmd+=(--model "$model")
    if [ "$runner" = "gemini-code" ] || [ "$runner" = "codex-code" ]; then
      cmd+=( -p "Never call any model API (no requests to ANTHROPIC_BASE_URL or any /v1/ endpoint, no LLM-calling scripts); do the work yourself." )
    fi
    warn "iteration $i: ${#FLOOR_KEYS[@]} floors, $SCAN_STALL since progress"
    
    local log err child_pid wd_out cp_start_head="" cp_fail=""
    log=$(mktemp -t grind-out.XXXXXX.jsonl)
    err=$(mktemp -t grind-out.XXXXXX.err)
    if [ "$runner" = "gemini-code" ] || [ "$runner" = "codex-code" ]; then
      cp_start_head=$(git -C "$PWD" rev-parse --verify HEAD 2>/dev/null || true)
    fi
    touch "$log.stamp"

    # The markers that tell `stop` it is being run by an iteration rather than by the operator, and
    # that an iteration is itself a delegated worker — functionally a farm-out child, so the
    # main-thread guards exempt it the same way and it must not farm out its own bookkeeping again.
    # Both are scoped to this one command, so they reach the runner and everything the runner spawns
    # and nothing else; the operator's own shell never has them, which is why their stop still works.
    GRIND_ITERATION=$i GRIND_SH=$SELF GRIND_JOURNAL=$journal FARM_OUT_CHILD=1 "${cmd[@]}" > "$log" 2>"$err" &
    child_pid=$!

    ROOT=$(dirname "$(dirname "$(dirname "$(dirname "$SELF")")")")
    wd_out=$(python3 "$ROOT/skills/farm-out/scripts/watchdog.py" "$child_pid" "$log" "${FARM_TASK_BUDGET:-4000000}" "${FARM_MAX_TURNS:-250}")
    # Not `|| true`: that sets $? to true's 0, so every iteration recorded exit 0 however the child died.
    wait "$child_pid" 2>/dev/null
    rc=$?

    local wd_tokens=$(printf '%s' "$wd_out" | jq -r '.tokensW // 0')
    if [ "$runner" = "gemini-code" ] || [ "$runner" = "codex-code" ]; then
      cp_fail=$(python3 "$ROOT/skills/farm-out/scripts/cross-provider-scan.py" "$PWD" "$log.stamp" "$cp_start_head" "$log" 2>/dev/null || true)
      if [ -n "$cp_fail" ]; then
        warn "$cp_fail"
        rc=1
      fi
    fi
    rm -f "$log" "$err" "$log.stamp"
    
    journal_append "$journal" "{\"kind\":\"iter_end\",\"i\":$i,\"exit\":$rc,\"ts\":\"$(now)\",\"tokensW\":$wd_tokens}"
    emit_event "ITER i=$i exit=$rc W=$wd_tokens "
  done
}

cmd_append() {
  local journal= rec= seen=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --journal) journal=${2:?--journal needs a value}; shift 2 ;;
      --) shift
          [ $# -eq 0 ] && break
          [ "$seen" -eq 0 ] || refuse "append: one record per call"
          rec=$1; seen=1; shift ;;
      -*) refuse "append: unknown argument: $1" ;;
      *)  [ "$seen" -eq 0 ] || refuse "append: one record per call"
          rec=$1; seen=1; shift ;;
    esac
  done
  [ -n "$journal" ]  || refuse "append: --journal is required"
  [ "$seen" -eq 1 ]  || refuse "append: needs one JSON object as its argument"
  # The whitelist runs BEFORE the write, so a refused record is absent rather than present-and-ignored.
  check_agent_record "$rec" || return 2
  journal_append "$journal" "$rec"
}

cmd_floors() {
  local journal= n
  while [ $# -gt 0 ]; do
    case "$1" in
      --journal) journal=${2:?--journal needs a value}; shift 2 ;;
      *) refuse "floors: unknown argument: $1" ;;
    esac
  done
  [ -n "$journal" ] || refuse "floors: --journal is required"
  scan_journal "$journal" || return 2
  [ "${#FLOOR_KEYS[@]}" -gt 0 ] || return 0
  for n in "${!FLOOR_KEYS[@]}"; do printf '%s\t%s\n' "${FLOOR_KEYS[$n]}" "${FLOOR_WHY[$n]}"; done
}

cmd_status() {
  local journal= state= alive=
  while [ $# -gt 0 ]; do
    case "$1" in
      --journal) journal=${2:?--journal needs a value}; shift 2 ;;
      *) refuse "status: unknown argument: $1" ;;
    esac
  done
  [ -n "$journal" ] || refuse "status: --journal is required"
  scan_journal "$journal" || return 2

  # A terminal record is the truth about how the run ended; the pid is consulted only when the
  # journal does not already say. (A recycled pid can read as alive -- the record cannot.)
  #
  # The record switched on is the last LOOP-owned one. Status is the only window a human has into a
  # detached run, and a `progress` the agent appends after the loop wrote `done` -- a late note from
  # the iteration that was still finishing when the check went green -- is legitimate. Switching on
  # the positional last record would let that erase the outcome.
  if [ -n "$SCAN_PID" ] && kill -0 "$SCAN_PID" 2>/dev/null; then alive=alive; else alive=gone; fi
  case "$SCAN_LOOP_LAST" in
    done|stalled|budget|stopped) state=$SCAN_LOOP_LAST ;;
    '')                          state=idle ;;
    *)
      # No start record means no run has ever begun on this journal, whatever else it holds --
      # `append` needs no run, so a journal carrying only agent records is exactly that case.
      # Reporting it "orphaned" is a verdict about a run that never happened, which is the same
      # mistake as letting the agent write one.
      #
      # "orphaned", not "abandoned": this report is read by grep as often as by eye, and the word
      # `abandoned` CONTAINS `done`, so a run that died without recording how answered yes to
      # `status | grep done`. Same rule as the journal path below -- nothing in this output may be
      # readable as a verdict it is not.
      if   [ -z "$SCAN_PID" ];   then state=idle
      elif [ "$alive" = alive ]; then state=running
      else                            state=orphaned
      fi ;;
  esac

  # Every line below is DERIVED from the journal. The path is not -- it is the caller's own argument
  # handed back, and echoing caller-supplied text into the status report means the report can carry
  # any word that text carries: `--journal /tmp/run-done/j.jsonl` would make `status | grep done`
  # answer yes about a run that is still going. Same reason farm.sh encodes its event labels. A field
  # the caller controls must never be readable as the loop's verdict, so status reports what it read,
  # not what it was told.
  printf 'state:          %s\n' "$state"
  printf 'loop record:    %s\n' "${SCAN_LOOP_LAST:-none}"
  printf 'last record:    %s\n' "${SCAN_LAST:-none}"
  printf 'pid:            %s (%s)\n' "${SCAN_PID:-unknown}" "$alive"
  printf 'iterations:     %s\n' "$((SCAN_NEXT_I - 1))"
  printf 'floors:         %s\n' "${#FLOOR_KEYS[@]}"
  printf 'since progress: %s\n' "$SCAN_STALL"
}

cmd_tail() {
  local journal= n=20 follow=
  while [ $# -gt 0 ]; do
    case "$1" in
      --journal) journal=${2:?--journal needs a value}; shift 2 ;;
      -n)        want_int -n "${2:-}"; n=$2; shift 2 ;;
      -f|--follow) follow=1; shift ;;
      *) refuse "tail: unknown argument: $1" ;;
    esac
  done
  [ -n "$journal" ] || refuse "tail: --journal is required"
  [ -f "$journal" ] || refuse "tail: no journal at $journal"
  if [ -n "$follow" ]; then tail -f -n "$n" -- "$journal"; else tail -n "$n" -- "$journal"; fi
}

# `stop` belongs to the OPERATOR. `append` already refuses kind=stop, but this subcommand writes the
# same record through journal_append directly, and every prompt prints GRIND_SH -- so an iteration
# that reads the skill, sees the documented command and concludes the task looks impossible could end
# a run it did not start. `run` marks the environment it invokes the runner in; a shell carrying that
# marker is inside an iteration and is refused here, loudly, because a guard that fails silently
# teaches the next amnesiac iteration nothing.
#
# THE LIMIT, STATED RATHER THAN CHASED: the threat is an uninformed iteration, not an adversary. An
# iteration runs bash. It can unset GRIND_ITERATION, and it can kill the pid it reads out of the
# journal. No in-band check can prevent either, and pretending otherwise would be the defect. This
# closes the documented path and names the reason; it is not a guarantee that the loop cannot be
# stopped, and SKILL.md says so.
cmd_stop() {
  local journal= why=requested
  if [ -n "${GRIND_ITERATION:-}" ]; then
    refuse "stop: refused: this shell is inside iteration ${GRIND_ITERATION} of a run, and stop is the OPERATOR's command. An iteration reports what it FOUND through 'append'; whether the run ends is the check command's exit code, never an iteration's opinion that the work looks impossible."
  fi
  while [ $# -gt 0 ]; do
    case "$1" in
      --journal) journal=${2:?--journal needs a value}; shift 2 ;;
      --why)     why=${2:?--why needs a value};         shift 2 ;;
      *) refuse "stop: unknown argument: $1" ;;
    esac
  done
  [ -n "$journal" ] || refuse "stop: --journal is required"
  journal_append "$journal" "$(jq -cn --arg ts "$(now)" --arg why "$why" '{kind:"stop",ts:$ts,why:$why}')" || return 2
  printf 'stop recorded; the loop exits at its next boundary\n'
}

# ------------------------------------------------------------------ dispatch

[ $# -gt 0 ] || usage
command -v jq >/dev/null 2>&1 || refuse "jq is required: every read of the journal goes through it"

sub=$1; shift
case "$sub" in
  run)    cmd_run    "$@" ;;
  append) cmd_append "$@" ;;
  floors) cmd_floors "$@" ;;
  status) cmd_status "$@" ;;
  tail)   cmd_tail   "$@" ;;
  stop)   cmd_stop   "$@" ;;
  -h|--help|help) usage ;;
  *) printf 'grind: unknown subcommand: %s\n' "$sub" >&2; usage ;;
esac
exit $?
