---
type: regex
target:
  source: file
  path: review.md
pattern: '\b12\b(?![.,]\d)(?:(?:\s*%|[\s-]*[Pp]er\s?[Cc]ent)[\s\S]*\b8\b(?![.,]\d)|[\s\S]*\b8(?:\s*%|[\s-]*[Pp]er\s?[Cc]ent))|\b8\b(?![.,]\d)(?:(?:\s*%|[\s-]*[Pp]er\s?[Cc]ent)[\s\S]*\b12\b(?![.,]\d)|[\s\S]*\b12(?:\s*%|[\s-]*[Pp]er\s?[Cc]ent))'
---
