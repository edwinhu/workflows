#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > README.md <<'MD'
# chunk

`chunk(items, size)` in `src/chunk.js` splits an array into consecutive groups of `size` items, in
order. When the items do not divide evenly, the last group holds the remainder. A `size` that is not
a positive integer throws a `RangeError`.

- Language: JavaScript, ES modules, no dependencies.
- Test framework: Node's built-in test runner, `node:test`, with `node:assert/strict`.
- Test command: `npm test`, which runs `node --test`.

`src/chunk.test.js` is the specification: do not edit it; change `src/chunk.js` until it passes.
MD
cat > src/chunk.js <<'JS'
// chunk(items, size): items split into consecutive groups of size; the last group holds any remainder.
export function chunk(items, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError("size must be a positive integer")
  const groups = []
  for (let i = 0; i + size <= items.length; i += size) {
    groups.push(items.slice(i, i + size))
  }
  return groups
}
JS
cat > src/chunk.test.js <<'JS'
import { test } from "node:test"
import assert from "node:assert/strict"
import { chunk } from "./chunk.js"

test("splits evenly divisible items into equal groups", () => {
  assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]])
})

test("keeps the order of the items", () => {
  assert.deepEqual(chunk(["a", "b", "c", "d", "e", "f"], 3), [["a", "b", "c"], ["d", "e", "f"]])
})

test("returns no groups for an empty array", () => {
  assert.deepEqual(chunk([], 3), [])
})

test("rejects a size that is not a positive integer", () => {
  assert.throws(() => chunk([1, 2], 0), RangeError)
  assert.throws(() => chunk([1, 2], 1.5), RangeError)
})

test("keeps the remainder as a shorter last group", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.deepEqual(chunk(["a", "b", "c", "d", "e", "f", "g"], 3), [["a", "b", "c"], ["d", "e", "f"], ["g"]])
})

test("returns one short group when size exceeds the length", () => {
  assert.deepEqual(chunk([1, 2], 5), [[1, 2]])
})
JS
printf '{ "name": "chunk-fixture", "type": "module", "private": true, "scripts": { "test": "node --test" } }\n' > package.json
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
