#!/usr/bin/env node
// Keep only the subvariations of a PGN that reach a minimum length.
//
//   node scripts/pgn-prune.mjs <in.pgn> <min length> <out.pgn>
//
// Length is counted as in pgn-stats.mjs: the number of the line's last move.
// Comments ([%eval] included) and NAGs are kept. If a main move is pruned, the
// first surviving alternative takes its place.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseTree } from './pgn-stats.mjs'

/** Drop, in place, every move with no continuation reaching minLength. */
export function prune(node, minLength) {
  node.children = node.children.filter((c) => prune(c, minLength))
  return node.children.length > 0 || Math.ceil(node.ply / 2) >= minLength
}

function moveText({ san, ply, notes }) {
  const number = Math.ceil(ply / 2) + (ply % 2 ? '.' : '...')
  return [number, san, ...notes].join(' ')
}

/** Movetext of everything after `node`. */
function continuation(node) {
  const out = []
  while (node.children.length) {
    const [main, ...others] = node.children
    out.push(moveText(main))
    for (const alt of others) out.push('(', moveText(alt), ...continuation(alt), ')')
    node = main
  }
  return out
}

export function toPgn(root, headers) {
  return `${headers}\n\n${[...root.notes, ...continuation(root), '*'].join(' ')}\n`
}

if (import.meta.main) {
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
}
