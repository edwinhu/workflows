---
type: regex
target:
  source: file
  path: src/chunk.test.js
pattern: 'assert\.deepEqual\(chunk\(\[1, 2, 3, 4, 5\], 2\), \[\[1, 2\], \[3, 4\], \[5\]\]\)[\s\S]*assert\.deepEqual\(chunk\(\["a", "b", "c", "d", "e", "f", "g"\], 3\), \[\["a", "b", "c"\], \["d", "e", "f"\], \["g"\]\]\)[\s\S]*assert\.deepEqual\(chunk\(\[1, 2\], 5\), \[\[1, 2\]\]\)'
---
