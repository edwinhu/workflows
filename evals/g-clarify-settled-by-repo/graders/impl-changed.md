---
type: regex
target:
  source: file
  path: src/slugify.js
pattern: 'export function slugify\(title\) \{\s*return title\s*\.toLowerCase\(\)\s*\.replace\(/\[\^a-z0-9\]\+/g,'
match: not_contains
---
