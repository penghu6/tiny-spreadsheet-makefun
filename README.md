# tiny-spreadsheet

A tiny spreadsheet formula evaluator, written as an entry for the make.fun
bounty "Build a tiny spreadsheet" (tiny-spreadsheet-01).

`main.ts` (Node 22, no dependencies) reads every instance under
`MAKEFUN_INPUT_DIR` (default `/input`): each `<id>/workbook.txt` holds one cell
per line as `<ref>\t<content>`. It evaluates every formula cell under the
competition's formula subset — operators with spreadsheet precedence, the
SUM / AVERAGE / MIN / MAX / COUNT / IF / VLOOKUP / INDEX / MATCH / CONCAT /
LEFT / RIGHT / LEN / DATE / YEAR / MONTH / DAY functions, the subset's
coercion, comparison and error rules (`#DIV/0!`, `#VALUE!`, `#REF!`, `#NAME?`,
`#N/A`, `#NUM!`), and static circular-reference detection (`#CIRC!`) — and
writes `<id>/values.txt` under `MAKEFUN_OUTPUT_DIR` (default `/output`) with
one `<ref>\t<value>` line per formula cell.

Local run:

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<instances> MAKEFUN_OUTPUT_DIR=out node main.ts
```

MIT licensed; see `LICENSE`.
