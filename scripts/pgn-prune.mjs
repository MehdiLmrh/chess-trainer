#!/usr/bin/env node
// Keep only the subvariations of a PGN that reach a minimum length.
//
//   node scripts/pgn-prune.mjs <in.pgn> <min length> <out.pgn>
//
// Length is counted as in pgn-stats.mjs: the number of the line's last move.
// Comments ([%eval] included) and NAGs are kept. If a main move is pruned, the
// first surviving alternative takes its place.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseTree, prune, toPgn } from '../src/pgnTree.ts'

const [input, min, output] = process.argv.slice(2)
const minLength = Number(min)
if (!output || !Number.isInteger(minLength) || minLength < 1) {
  console.error('Usage: node scripts/pgn-prune.mjs <in.pgn> <min length> <out.pgn>')
  process.exit(1)
}
const pgn = readFileSync(input, 'utf8')
const headers = pgn.match(/^\s*((?:\[\w+\s+"(?:\\.|[^"\\])*"\]\s*)*)/)[1].trim()
const root = parseTree(pgn)
if (!prune(root, minLength)) {
  console.error(`No subvariation reaches length ${minLength}; nothing written.`)
  process.exit(1)
}
writeFileSync(output, toPgn(root, headers))
