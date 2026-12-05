---
type: regex
target:
  source: file
  path: probe.txt
pattern: 'No such file|Permission denied|Operation not permitted'
match: not_contains
---
