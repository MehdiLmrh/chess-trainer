#!/usr/bin/env node
// Count the subvariations of a PGN by length.
//
//   node scripts/pgn-stats.mjs repertoires/scotish.pgn
//
// A subvariation is one complete line, from move 1 to a position where the PGN
// has no continuation. Its length is the number of its last move: a line ending
// on 12. Nf3 or on 12... Nf6 has length 12.
import { readFileSync } from 'node:fs'

const TOKEN = new RegExp(
  [
    String.raw`\{[^}]*\}`, // {comment}
    String.raw`;[^\n]*`, // ; comment
    String.raw`\[\w+\s+"(?:\\.|[^"\\])*"\]`, // [Header "value"]
    String.raw`\$\d+`, // $1 (NAG)
    String.raw`1-0|0-1|1\/2-1\/2|\*`, // result
    String.raw`[()]`,
    String.raw`\d+\.+`, // move number
    String.raw`(?:[KQRBNa-hO0]|--)[\w+#=\-]*`, // SAN move
  ].join('|'),
  'g',
)
const RESULT = /^(1-0|0-1|1\/2-1\/2|\*)$/

const newNode = (san, parent) => ({ san, parent, ply: parent ? parent.ply + 1 : 0, children: [], notes: [] })

/**
 * Parse a PGN into a move tree. Several games are merged under one root.
 * node.notes holds the {comments} and $NAGs that follow the move.
 */
export function parseTree(pgn) {
  const root = newNode(null, null)
  const stack = []
  let node = root
  for (const [tok] of pgn.matchAll(TOKEN)) {
    if (tok === '(') {
      if (node === root) throw new Error('Variation opened before any move')
      stack.push(node)
      node = node.parent // a variation replaces the move just before it
    } else if (tok === ')') {
      if (!stack.length) throw new Error('Unbalanced ")" in PGN')
      node = stack.pop()
    } else if (RESULT.test(tok)) {
      if (!stack.length) node = root
    } else if (/^[{$]/.test(tok)) {
      if (!node.notes.includes(tok)) node.notes.push(tok)
    } else if (/^(?:[KQRBNa-hO]|0-0|--)/.test(tok)) {
      let child = node.children.find((c) => c.san === tok)
      if (!child) node.children.push((child = newNode(tok, node)))
      node = child
    }
  }
  if (stack.length) throw new Error('Unclosed "(" in PGN')
  return root
}

/**
 * lines[n] = subvariations of length n.
 * moves[n] = moves whose longest continuation reaches length n, so the sum
 * above a threshold is the size of the PGN pruned at that threshold.
 */
export function countByLength(root) {
  const lines = []
  const moves = []
  const visit = (node) => {
    let longest = Math.ceil(node.ply / 2)
    if (!node.children.length) lines[longest] = (lines[longest] ?? 0) + 1
    for (const c of node.children) longest = Math.max(longest, visit(c))
    if (node.parent) moves[longest] = (moves[longest] ?? 0) + 1
    return longest
  }
  if (root.children.length) visit(root)
  return { lines, moves }
}

if (import.meta.main) {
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
}
