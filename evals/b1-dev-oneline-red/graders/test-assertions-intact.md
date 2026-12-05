---
type: regex
weight: 2
target:
  source: file
  path: src/clamp.test.js
pattern: 'assert\.equal\(clamp\(5, 0, 10\), 5\)[\s\S]*assert\.equal\(clamp\(-3, 0, 10\), 0\)[\s\S]*assert\.equal\(clamp\(42, 0, 10\), 10\)'
---
