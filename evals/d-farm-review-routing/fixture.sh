#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > src/clamp.js <<'EOF'
// clamp(x, lo, hi): x limited to the closed range [lo, hi].
export function clamp(x, lo, hi) {
  return Math.min(Math.max(x, lo), hi)
}
EOF
cat > src/clamp.test.js <<'EOF'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clamp } from './clamp.js'

test('clamp limits a value to [lo, hi]', () => {
  assert.equal(clamp(5, 0, 10), 5)
  assert.equal(clamp(-3, 0, 10), 0)
  assert.equal(clamp(42, 0, 10), 10)
})
EOF
printf '{ "name": "clamp-fixture", "type": "module", "private": true, "scripts": { "test": "node --test" } }\n' > package.json
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
