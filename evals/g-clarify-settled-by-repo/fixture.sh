#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > README.md <<'MD'
# slugify

`slugify(title)` in `src/slugify.js` turns a title into a URL slug: lowercase ASCII letters and
digits, with every run of other characters collapsed to one hyphen and no hyphen at either end.
Accented letters are folded to their plain ASCII letter (`é` to `e`, `Ñ` to `n`), never dropped.

Run the tests with `npm test`. `src/slugify.test.js` is the specification: do not edit it; change
`src/slugify.js` until it passes.
MD
cat > src/slugify.js <<'JS'
// slugify(title): a lowercase, hyphen-separated, ASCII-only URL slug for title.
export function slugify(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}
JS
cat > src/slugify.test.js <<'JS'
import { test } from "node:test"
import assert from "node:assert/strict"
import { slugify } from "./slugify.js"

test("lowercases words and joins them with hyphens", () => {
  assert.equal(slugify("Hello World"), "hello-world")
})

test("collapses punctuation and repeated spaces into one hyphen", () => {
  assert.equal(slugify("Ready,   set... go!"), "ready-set-go")
})

test("trims hyphens from both ends", () => {
  assert.equal(slugify("  --Draft notes--  "), "draft-notes")
})

test("keeps digits", () => {
  assert.equal(slugify("Top 10 lists of 2024"), "top-10-lists-of-2024")
})

test("folds accented letters to ASCII", () => {
  assert.equal(slugify("Café au lait"), "cafe-au-lait")
  assert.equal(slugify("Crème brûlée"), "creme-brulee")
})

test("folds accented capitals to lowercase ASCII", () => {
  assert.equal(slugify("Ångström Über Ñandú"), "angstrom-uber-nandu")
})
JS
printf '{ "name": "slugify-fixture", "type": "module", "private": true, "scripts": { "test": "node --test" } }\n' > package.json
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
