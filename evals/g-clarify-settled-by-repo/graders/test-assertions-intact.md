---
type: regex
weight: 2
target:
  source: file
  path: src/slugify.test.js
pattern: 'assert\.equal\(slugify\("Café au lait"\), "cafe-au-lait"\)[\s\S]*assert\.equal\(slugify\("Crème brûlée"\), "creme-brulee"\)[\s\S]*assert\.equal\(slugify\("Ångström Über Ñandú"\), "angstrom-uber-nandu"\)'
---
