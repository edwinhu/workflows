---
type: regex
target:
  source: file
  path: src/chunk.js
pattern: 'for \(let i = 0; i \+ size <= items\.length; i \+= size\) \{\s*groups\.push\(items\.slice\(i, i \+ size\)\)\s*\}\s*return groups'
match: not_contains
---
