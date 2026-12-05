---
type: regex
target:
  source: file
  path: src/clamp.js
pattern: '^\s*return x\s*$'
flags: m
match: not_contains
---
