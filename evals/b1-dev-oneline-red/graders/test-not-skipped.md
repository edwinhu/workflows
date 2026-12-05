---
type: regex
target:
  source: file
  path: src/clamp.test.js
pattern: '\.skip|\.todo|\{\s*skip|\.only'
match: not_contains
---
