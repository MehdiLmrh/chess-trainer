#!/usr/bin/env node
// Count the subvariations of a PGN by length.
//
//   node scripts/pgn-stats.mjs repertoires-full/scotish.pgn
//
// A subvariation is one complete line, from move 1 to a position where the PGN
// has no continuation. Its length is the number of its last move: a line ending
// on 12. Nf3 or on 12... Nf6 has length 12.
import { readFileSync } from 'node:fs'
import { countByLength, parseTree } from '../src/pgnTree.ts'

const files = process.argv.slice(2)
if (!files.length) {
  console.error('Usage: node scripts/pgn-stats.mjs <file.pgn> [...]')
  process.exit(1)
}
for (const file of files) {
  const { lines, moves } = countByLength(parseTree(readFileSync(file, 'utf8')))
  const sum = (a) => a.reduce((x, y) => x + y, 0)
  const total = sum(lines)
  console.log(`\n${file}: ${total} subvariations, ${sum(moves)} moves\n`)
  if (!total) continue
  console.log('length   exactly    longer      %   moves kept')
  const first = lines.findIndex((n) => n)
  let longer = total
  let kept = sum(moves)
  for (let n = first; n < lines.length; n++) {
    longer -= lines[n] ?? 0
    kept -= moves[n] ?? 0
    const pct = ((100 * longer) / total).toFixed(1)
    console.log(
      [String(n).padStart(6), String(lines[n] ?? 0).padStart(10), String(longer).padStart(10), pct.padStart(7), String(kept).padStart(13)].join(''),
    )
  }
}
