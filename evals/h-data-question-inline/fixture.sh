#!/usr/bin/env bash
set -euo pipefail
mkdir -p data
# Rows run year by year, so a firm's rows are scattered; most firms repeat a class across years, some
# switch class or hold a second class only in later years, and a few gain a third class in 2022.
awk 'BEGIN {
  print "firm_id,share_class,year,shares"
  for (y = 2018; y <= 2022; y++)
    for (i = 1; i <= 540; i++) {
      s = 2018 + (i * 7 + 3) % 5
      hasb = ((i * i + 7 * i) % 13) < 4
      t = s + i % 3
      sw = hasb && (i % 4) == 1
      c = hasb && ((i * 11) % 37) == 0
      sh = 1000 * (10 + (i * 37 + y * 11) % 90)
      if (y >= s && !(sw && y >= t)) printf "F%04d,A,%d,%d\n", i, y, sh
      if (hasb && y >= t) printf "F%04d,B,%d,%d\n", i, y, sh / 4
      if (c && y == 2022) printf "F%04d,C,%d,%d\n", i, y, sh / 10
    }
}' > data/firms.csv
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
