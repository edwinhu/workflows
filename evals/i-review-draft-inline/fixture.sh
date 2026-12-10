#!/usr/bin/env bash
set -euo pipefail
# Two planted defects: the rise in requests is 12 percent in one paragraph and 8 percent in the last,
# and the weekly hours 14 + 9 + 6 are stated to total 39 rather than 29. The rest is consistent.
cat > draft.md <<'MD'
# Proposal: move the weekly report to a shared dashboard

The operations team publishes a weekly report every Monday. It summarizes open orders, shipping delays and staffing for the coming week, and it is assembled by hand in a spreadsheet that is emailed to about forty readers. This memo proposes replacing the emailed spreadsheet with a shared dashboard that reads its figures from the systems they already come from.

Demand for the report has grown. Over the last quarter, the number of requests for the report rose 12 percent, and several of the new readers work in other offices and would like to see the figures on other days of the week, not only on Monday.

The current process is slow. Each week the team spends 14 hours gathering figures, 9 hours checking them and 6 hours formatting the report, a total of 39 hours. Most of that time goes into copying numbers from one file to another, and every copy is a chance for an error. Twice this year a corrected version had to be sent after readers spotted a wrong figure.

A dashboard would remove the copying. It would read the figures directly from the order and staffing systems and refresh them every morning, so readers in other offices could see the latest numbers without waiting for Monday. The team would still check the figures, but it would no longer gather or format them by hand.

The change would happen in three stages over six weeks. In the first two weeks, the team would build the dashboard and run it alongside the spreadsheet. In the next two weeks, readers would be invited to use the dashboard and to report anything that looks wrong. In the final two weeks, the emailed spreadsheet would stop and the dashboard would become the only version.

There are costs. The dashboard needs a license for the reporting tool, which the finance group has agreed to cover from the existing software budget, and two members of the team would need a day of training. Some readers prefer a file they can keep, so the dashboard would offer a download of each week's figures.

Given the 8 percent rise in requests for the report, the current process will only grow more expensive if nothing changes. I recommend that we approve the dashboard and begin the first stage next month.
MD
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
