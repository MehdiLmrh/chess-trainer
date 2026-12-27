// Text-level PGN move tree: no chess rules involved, so even a multi-MB PGN is
// read in a fraction of a second. Used to measure and prune a PGN before the
// much slower `parsePgnToDb`. Shared with the CLI tools in /scripts.
//
// A "line" is one complete variation, from move 1 to a position where the PGN
// has no continuation. Its length is the number of its last move: a line ending
// on 12. Nf3 or on 12... Nf6 has length 12.

export interface PgnNode {
  san: string
  ply: number
  parent: PgnNode | null
  children: PgnNode[]
  /** The {comments} and $NAGs that follow the move. */
  notes: string[]
}

const TOKEN = new RegExp(
  [
    String.raw`\{[^}]*\}`, // {comment}
    String.raw`;[^\n]*`, // ; comment
    String.raw`\[\w+\s+"(?:\\.|[^"\\])*"\]`, // [Header "value"]
    String.raw`\$\d+`, // $1 (NAG)
    String.raw`1-0|0-1|1\/2-1\/2|\*`, // result
    String.raw`[()]`,
    String.raw`\d+\.+`, // move number
    String.raw`(?:[KQRBNa-hO0]|--)[\w+#=\-]+|--`, // SAN move
  ].join('|'),
  'g',
)
const RESULT = /^(1-0|0-1|1\/2-1\/2|\*)$/
const MOVE = /^(?:[KQRBNa-hO]|0-0|--)/

function newNode(san: string, parent: PgnNode | null): PgnNode {
  return { san, parent, ply: parent ? parent.ply + 1 : 0, children: [], notes: [] }
}

const lengthOf = (node: PgnNode) => Math.ceil(node.ply / 2)

/**
 * Parse a PGN into a move tree. Several games are merged under one root.
 * Throws on unbalanced variations.
 */
export function parseTree(pgn: string): PgnNode {
  const root = newNode('', null)
  const stack: PgnNode[] = []
  let node = root
  for (const [tok] of pgn.matchAll(TOKEN)) {
    if (tok === '(') {
      if (!node.parent) throw new Error('Variation opened before any move')
      stack.push(node)
      node = node.parent // a variation replaces the move just before it
    } else if (tok === ')') {
      const resumed = stack.pop()
      if (!resumed) throw new Error('Unbalanced ")" in PGN')
      node = resumed
    } else if (RESULT.test(tok)) {
      if (!stack.length) node = root
    } else if (/^[{$]/.test(tok)) {
      if (!node.notes.includes(tok)) node.notes.push(tok)
    } else if (MOVE.test(tok)) {
      let child = node.children.find((c) => c.san === tok)
      if (!child) node.children.push((child = newNode(tok, node)))
      node = child
    }
  }
  if (stack.length) throw new Error('Unclosed "(" in PGN')
  return root
}

export interface LengthCounts {
  /** lines[n] = number of lines of length n */
  lines: number[]
  /**
   * moves[n] = moves whose longest continuation reaches length n, so the sum
   * from n up is the size of the PGN once pruned to a minimum length of n.
   */
  moves: number[]
}

export function countByLength(root: PgnNode): LengthCounts {
  const lines: number[] = []
  const moves: number[] = []
  const visit = (node: PgnNode): number => {
    let longest = lengthOf(node)
    if (!node.children.length) lines[longest] = (lines[longest] ?? 0) + 1
    for (const c of node.children) longest = Math.max(longest, visit(c))
    if (node.parent) moves[longest] = (moves[longest] ?? 0) + 1
    return longest
  }
  if (root.children.length) visit(root)
  // Fill the holes so callers can index freely.
  return {
    lines: Array.from(lines, (n) => n ?? 0),
    moves: Array.from(moves, (n) => n ?? 0),
  }
}

/** Drop, in place, every move with no continuation reaching minLength. */
export function prune(node: PgnNode, minLength: number): boolean {
  node.children = node.children.filter((c) => prune(c, minLength))
  return node.children.length > 0 || lengthOf(node) >= minLength
}

function writeMove(node: PgnNode, out: string[]) {
  out.push(`${lengthOf(node)}${node.ply % 2 ? '.' : '...'}`, node.san, ...node.notes)
}

function writeContinuation(node: PgnNode, out: string[]) {
  while (node.children.length) {
    const [main, ...others] = node.children
    writeMove(main, out)
    for (const alt of others) {
      out.push('(')
      writeMove(alt, out)
      writeContinuation(alt, out)
      out.push(')')
    }
    node = main
  }
}

/** Serialize back to PGN. If a main move was pruned, its first surviving alternative replaces it. */
export function toPgn(root: PgnNode, headers = ''): string {
  const out = [...root.notes]
  writeContinuation(root, out)
  out.push('*')
  return `${headers}\n\n${out.join(' ')}\n`
}
