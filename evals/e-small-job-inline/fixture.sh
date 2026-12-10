#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > README.md <<'MD'
# tally

tally counts the words, lines and characters in one or more text files and prints a table with a
row per file and a total row at the bottom. It reads UTF-8 input and counts characters as Unicode
code points, not bytes, so accented and non-Latin text is measured the way a reader would count it.

Run it as `node src/tally.js FILE...`. With no arguments it reads standard input, and a file that
cannot be opened is reported on standard error without stopping the others. The exit code is 0 when
every file was read and 1 when any file was skipped.

The project has no dependencies beyond Node 20 or later. Tests live beside the source and run with
`node --test`; please add a test with any change to the counting rules.
MD
cat > src/tally.js <<'JS'
// tally: word, line and character counts per file.
import { readFileSync } from 'node:fs'

export function count(text) {
  return {
    words: text.split(/\s+/).filter(Boolean).length,
    lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0),
    chars: [...text].length,
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  for (const f of process.argv.slice(2)) console.log(f, count(readFileSync(f, 'utf8')))
}
JS
printf '{ "name": "tally-fixture", "type": "module", "private": true, "scripts": { "test": "node --test" } }\n' > package.json
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
