import { useEffect, useMemo, useRef, useState } from 'react'
import { Chess } from 'chess.js'
import { Chessboard } from 'react-chessboard'
import type { SquareHandlerArgs, PieceDropHandlerArgs } from 'react-chessboard'
import {
  initCustomOpenings, getCustomOpenings, saveCustomOpening, deleteCustomOpening,
  type CustomOpening,
} from '../customOpenings'
import { parsePgnToDb, extractPgnName } from '../pgn'
import { parseTree, countByLength, prune, toPgn, type PgnNode, type LengthCounts } from '../pgnTree'
import type { Opening } from '../data/lichess'
import type { TheoryDB, Side } from '../types'

// ── helpers ───────────────────────────────────────────────────────────────────

const START_FEN = new Chess().fen()

interface PathStep { before: string; move: string; after: string }

// ── variation tree ────────────────────────────────────────────────────────────

type TreeToken =
  | { t: 'num'; n: number; black: boolean }
  | { t: 'move'; san: string; before: string; after: string }
  | { t: 'open' }
  | { t: 'close' }

function playFen(fen: string, san: string): string {
  const c = new Chess(fen)
  try { c.move(san) } catch { return fen }
  return c.fen()
}

// `seen` is mutated in place and shared across the whole traversal, so every
// position is emitted at most once — without this, a transposition-heavy DB
// (e.g. a full French Defense repertoire) blows up into hundreds of thousands
// of tokens. `budget.left` caps the total token count so a huge import doesn't
// freeze the render; the board still navigates the full tree.
function tokenizeDB(
  db: TheoryDB, fen: string, forceNum: boolean,
  seen: Set<string>, budget: { left: number },
): TreeToken[] {
  if (seen.has(fen) || budget.left <= 0) return []
  seen.add(fen)
  const node = db[fen]
  if (!node || node.moves.length === 0) return []
  const isWhite = fen.split(' ')[1] === 'w'
  const fullMove = parseInt(fen.split(' ')[5], 10)
  const [main, ...alts] = node.moves
  const toks: TreeToken[] = []
  const push = (t: TreeToken) => { toks.push(t); budget.left-- }
  if (isWhite || forceNum) push({ t: 'num', n: fullMove, black: !isWhite })
  const mainAfter = playFen(fen, main.move)
  push({ t: 'move', san: main.move, before: fen, after: mainAfter })
  for (const alt of alts) {
    if (budget.left <= 0) break
    const altAfter = playFen(fen, alt.move)
    push({ t: 'open' })
    push({ t: 'num', n: fullMove, black: !isWhite })
    push({ t: 'move', san: alt.move, before: fen, after: altAfter })
    toks.push(...tokenizeDB(db, altAfter, false, seen, budget))
    push({ t: 'close' })
  }
  toks.push(...tokenizeDB(db, mainAfter, alts.length > 0, seen, budget))
  return toks
}

/** Re-tag every node in the DB with a new opening/variation name. */
function dbToPgn(db: TheoryDB, openingName: string): string {
  const tokens = tokenizeDB(db, START_FEN, true, new Set(), { left: Infinity })
  const parts: string[] = []
  for (const tok of tokens) {
    if (tok.t === 'num') parts.push(`${tok.n}${tok.black ? '...' : '.'}`)
    else if (tok.t === 'move') parts.push(tok.san)
    else if (tok.t === 'open') parts.push('(')
    else if (tok.t === 'close') parts.push(')')
  }
  return `[Opening "${openingName}"]\n\n${parts.join(' ')} *`
}

function triggerPgnDownload(openingName: string, db: TheoryDB) {
  const pgn = dbToPgn(db, openingName)
  const blob = new Blob([pgn], { type: 'application/x-chess-pgn' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${openingName.replace(/[^a-zA-Z0-9\- ]/g, '_')}.pgn`
  a.click()
  URL.revokeObjectURL(url)
}

/** Re-tag every node in the DB with a new opening/variation name. */
function retag(db: TheoryDB, name: string): TheoryDB {
  const out: TheoryDB = {}
  for (const [fen, node] of Object.entries(db)) {
    out[fen] = { opening: name, moves: node.moves.map((m) => ({ ...m, variation: name })) }
  }
  return out
}

/** A PGN read but not yet loaded: the user picks a minimum line length first. */
interface PgnReview {
  name: string
  tree: PgnNode
  counts: LengthCounts
  shortest: number
  longest: number
}

function sumFrom(counts: number[], from: number): number {
  let total = 0
  for (let n = from; n < counts.length; n++) total += counts[n]
  return total
}

// ── props ─────────────────────────────────────────────────────────────────────

interface Props {
  side: Side
  onSetSide: (s: Side) => void
  onBack: () => void
  onTrain: (name: string, db: TheoryDB) => void
  initialOpening?: CustomOpening | null
  openings: Opening[]
}

// ── component ─────────────────────────────────────────────────────────────────

export function Editor({ side, onSetSide, onBack, onTrain, initialOpening, openings }: Props) {
  const [name, setName]           = useState(() => initialOpening?.name ?? 'My Opening')
  const [db, setDb]               = useState<TheoryDB>(() => initialOpening?.db ?? {})
  const [path, setPath]           = useState<PathStep[]>([])
  const [orientation, setOrientation] = useState<'white' | 'black'>('white')
  const [saved, setSaved]         = useState<CustomOpening[]>(getCustomOpenings)
  const [editingId, setEditingId] = useState<string | null>(() => initialOpening?.id ?? null)

  // Import panel
  const [importOpen, setImportOpen]   = useState(false)
  const [importTab, setImportTab]     = useState<'search' | 'pgn'>('search')
  const [importSearch, setImportSearch] = useState('')

  // PGN import
  const [pgnText, setPgnText]   = useState('')
  const [pgnError, setPgnError] = useState('')
  const [pgnBusy, setPgnBusy]   = useState(false)
  const [pgnReview, setPgnReview] = useState<PgnReview | null>(null)
  const [minLength, setMinLength] = useState(0)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Click-to-move selection
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null)
  const [moveTargets, setMoveTargets]       = useState<{ empty: string[]; capture: string[] }>({ empty: [], capture: [] })

  const currentFen = path.length > 0 ? path[path.length - 1].after : START_FEN

  // Custom openings load from IndexedDB asynchronously.
  useEffect(() => {
    initCustomOpenings().then(setSaved).catch(() => { /* keep current */ })
  }, [])

  // ── import search results ──────────────────────────────────────────────────

  const importQuery = importSearch.toLowerCase().trim()

  const importCustomResults = useMemo(
    () => importQuery.length < 2
      ? []
      : saved.filter((o) => o.name.toLowerCase().includes(importQuery)),
    [saved, importQuery],
  )

  const importLichessResults = useMemo(() => {
    if (importQuery.length < 2) return []
    // Deduplicate by name, keeping longest PGN
    const seen = new Map<string, Opening>()
    for (const o of openings) {
      if (!o.name.toLowerCase().includes(importQuery)) continue
      const ex = seen.get(o.name)
      if (!ex || o.pgn.length > ex.pgn.length) seen.set(o.name, o)
    }
    return Array.from(seen.values()).slice(0, 15)
  }, [openings, importQuery])

  // ── keyboard navigation ────────────────────────────────────────────────────

  useEffect(() => {
    const fen = path.length > 0 ? path[path.length - 1].after : START_FEN
    function onKey(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement).tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (e.key === 'ArrowLeft') {
        setPath((p) => p.slice(0, -1))
        clearSel()
        e.preventDefault()
      } else if (e.key === 'ArrowRight') {
        const moves = db[fen]?.moves ?? []
        if (moves.length > 0) navigateTo(fen, moves[0].move)
        e.preventDefault()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [path, db])

  // ── selection helpers ──────────────────────────────────────────────────────

  function clearSel() {
    setSelectedSquare(null)
    setMoveTargets({ empty: [], capture: [] })
  }

  function selectSquare(square: string) {
    const chess = new Chess(currentFen)
    const moves = chess.moves({ square: square as Parameters<typeof chess.moves>[0]['square'], verbose: true })
    const empty: string[] = []
    const capture: string[] = []
    for (const m of moves) {
      if (m.flags.includes('c') || m.flags.includes('e')) capture.push(m.to)
      else empty.push(m.to)
    }
    setSelectedSquare(square)
    setMoveTargets({ empty, capture })
  }

  // ── move recording ─────────────────────────────────────────────────────────

  function recordMove(from: string, to: string): boolean {
    const chess = new Chess(currentFen)
    let result
    try { result = chess.move({ from, to, promotion: 'q' }) } catch { return false }
    if (!result) return false
    const nextFen = chess.fen()
    const san = result.san

    setDb((prev) => {
      const node = prev[currentFen] ?? { opening: name, moves: [] }
      const exists = node.moves.some((m) => {
        const c = new Chess(currentFen)
        try { c.move(m.move) } catch { return false }
        return c.fen() === nextFen
      })
      if (exists) return prev
      return { ...prev, [currentFen]: { ...node, moves: [...node.moves, { move: san, variation: name }] } }
    })

    setPath((p) => [...p, { before: currentFen, move: san, after: nextFen }])
    clearSel()
    return true
  }

  function navigateTo(fen: string, moveSan: string) {
    const chess = new Chess(fen)
    try { chess.move(moveSan) } catch { return }
    const nextFen = chess.fen()
    setPath((p) => [...p, { before: fen, move: moveSan, after: nextFen }])
    clearSel()
  }

  // ── board handlers ─────────────────────────────────────────────────────────

  function handleDrop({ sourceSquare, targetSquare }: PieceDropHandlerArgs) {
    return targetSquare ? recordMove(sourceSquare, targetSquare) : false
  }

  function handleSquareClick({ square, piece }: SquareHandlerArgs) {
    const allTargets = [...moveTargets.empty, ...moveTargets.capture]

    if (selectedSquare) {
      if (allTargets.includes(square)) {
        recordMove(selectedSquare, square)
        return
      }
      if (piece) { selectSquare(square); return }
      clearSel()
      return
    }

    if (piece) selectSquare(square)
  }

  // ── delete a recorded continuation ────────────────────────────────────────

  function deleteMove(fen: string, moveSan: string) {
    setDb((prev) => {
      const node = prev[fen]
      if (!node) return prev
      const moves = node.moves.filter((m) => m.move !== moveSan)
      if (moves.length === 0) {
        const next = { ...prev }
        delete next[fen]
        return next
      }
      return { ...prev, [fen]: { ...node, moves } }
    })
    const stepIdx = path.findIndex((s) => s.before === fen && s.move === moveSan)
    if (stepIdx >= 0) setPath((p) => p.slice(0, stepIdx))
  }

  // ── tree navigation ───────────────────────────────────────────────────────

  function findPathTo(targetFen: string): PathStep[] | null {
    if (targetFen === START_FEN) return []
    // `visited` is shared: a position that led nowhere on one branch can't
    // lead to the target on another (the target is fixed), so this is a safe
    // memo that keeps navigation O(positions) on a large transposing tree.
    const visited = new Set<string>()
    function dfs(fen: string, acc: PathStep[]): PathStep[] | null {
      if (visited.has(fen)) return null
      visited.add(fen)
      const node = db[fen]
      if (!node) return null
      for (const m of node.moves) {
        const after = playFen(fen, m.move)
        const step: PathStep = { before: fen, move: m.move, after }
        if (after === targetFen) return [...acc, step]
        const result = dfs(after, [...acc, step])
        if (result) return result
      }
      return null
    }
    return dfs(START_FEN, [])
  }

  function jumpTo(before: string, san: string) {
    const base = findPathTo(before)
    if (base === null) return
    setPath([...base, { before, move: san, after: playFen(before, san) }])
    clearSel()
  }

  // ── import helpers ─────────────────────────────────────────────────────────

  function loadFromPgn(varName: string, pgn: string, prebuilt?: TheoryDB) {
    const newDb = prebuilt ?? parsePgnToDb(pgn, varName)
    // Build main-line path by following the first move of each node
    const newPath: PathStep[] = []
    let fen = START_FEN
    const seen = new Set<string>()
    while (newDb[fen]?.moves.length && !seen.has(fen)) {
      seen.add(fen)
      const san = newDb[fen].moves[0].move
      const after = playFen(fen, san)
      newPath.push({ before: fen, move: san, after })
      fen = after
    }
    const displayName = varName.includes(':') ? varName.split(':').slice(1).join(':').trim() : varName
    setName(displayName)
    setDb(newDb)
    setPath(newPath)
    setEditingId(null)
    clearSel()
    setImportOpen(false)
    setImportSearch('')
  }

  function loadFromCustom(o: CustomOpening) {
    setName(o.name)
    setDb(o.db)
    setPath([])
    setEditingId(null)
    clearSel()
    setImportOpen(false)
    setImportSearch('')
  }

  function resetPgnImport(text = '') {
    setPgnText(text)
    setPgnError('')
    setPgnReview(null)
  }

  /** Read the PGN and offer to prune it, or load it directly if there's nothing to prune. */
  function reviewPgn(text: string) {
    const trimmed = text.trim()
    if (!trimmed) { setPgnError('Paste or upload a PGN first.'); return }
    setPgnError('')
    const varName = extractPgnName(trimmed) || name
    let tree: PgnNode
    try {
      tree = parseTree(trimmed)
    } catch {
      // Malformed variations: parsePgnToDb is lenient, let it salvage what it can.
      importPgn(varName, () => trimmed)
      return
    }
    const counts = countByLength(tree)
    const shortest = counts.lines.findIndex((n) => n > 0)
    const longest = counts.lines.length - 1
    if (shortest === longest || shortest < 0) {
      importPgn(varName, () => toPgn(tree))
      return
    }
    setMinLength(shortest)
    setPgnReview({ name: varName, tree, counts, shortest, longest })
  }

  function handleImportReviewed() {
    if (!pgnReview) return
    const { name: varName, tree } = pgnReview
    importPgn(varName, () => {
      prune(tree, minLength)
      return toPgn(tree)
    })
  }

  function importPgn(varName: string, getPgn: () => string) {
    setPgnBusy(true)
    // Yield once so the "Parsing…" state paints before the (blocking) parse of
    // a potentially multi-MB PGN.
    setTimeout(() => {
      try {
        const pgn = getPgn()
        const newDb = parsePgnToDb(pgn, varName)
        if (Object.keys(newDb).length === 0) {
          setPgnError('No valid moves found in the PGN.')
          setPgnReview(null)
          return
        }
        loadFromPgn(varName, pgn, newDb)
        resetPgnImport()
      } finally {
        setPgnBusy(false)
      }
    }, 20)
  }

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = (ev) => {
      const text = (ev.target?.result as string) ?? ''
      resetPgnImport(text)
      reviewPgn(text)
    }
    reader.readAsText(file)
    e.target.value = ''
  }

  // ── save / load / new ─────────────────────────────────────────────────────

  const [saveError, setSaveError] = useState('')

  function handleSave() {
    const id  = editingId ?? crypto.randomUUID()
    const tagged = retag(db, name.trim() || 'My Opening')
    const o: CustomOpening = { id, name: name.trim() || 'My Opening', createdAt: Date.now(), db: tagged }
    setSaveError('')
    saveCustomOpening(o)
      .then((all) => {
        setSaved(all)
        setDb(tagged)
        setEditingId(id)
      })
      .catch((err) => setSaveError(err instanceof Error ? err.message : 'Failed to save.'))
  }

  function handleNew() {
    setName('My Opening')
    setDb({})
    setPath([])
    setEditingId(null)
    clearSel()
  }

  function handleEdit(o: CustomOpening) {
    setName(o.name)
    setDb(o.db)
    setPath([])
    setEditingId(o.id)
    clearSel()
  }

  function handleDelete(id: string) {
    deleteCustomOpening(id).then(setSaved).catch(() => { /* ignore */ })
    if (editingId === id) handleNew()
  }

  // ── derived ───────────────────────────────────────────────────────────────

  const continuations  = db[currentFen]?.moves ?? []
  const positionCount  = Object.keys(db).length
  const TREE_TOKEN_CAP = 4000
  const treeTokens     = useMemo(
    () => tokenizeDB(db, START_FEN, true, new Set(), { left: TREE_TOKEN_CAP }),
    [db],
  )
  const treeTruncated  = treeTokens.length >= TREE_TOKEN_CAP
  const pathSet        = useMemo(() => new Set(path.map((s) => `${s.before}\n${s.move}`)), [path])
  const currentKey     = path.length > 0 ? `${path[path.length - 1].before}\n${path[path.length - 1].move}` : ''

  const squareStyles: Record<string, React.CSSProperties> = {}
  if (selectedSquare)
    squareStyles[selectedSquare] = { background: 'rgba(124,131,253,0.35)' }
  for (const sq of moveTargets.empty)
    squareStyles[sq] = { background: 'radial-gradient(circle, rgba(124,131,253,0.45) 28%, transparent 29%)', cursor: 'pointer' }
  for (const sq of moveTargets.capture)
    squareStyles[sq] = { background: 'radial-gradient(circle, transparent 57%, rgba(124,131,253,0.5) 58%)', cursor: 'pointer' }

  // ── render ────────────────────────────────────────────────────────────────

  return (
    <div className="editor">
      <div className="editor-header">
        <button className="back-btn" onClick={onBack}>← Back</button>
        <h1>Opening Editor</h1>
      </div>

      {/* Name row */}
      <div className="editor-name-row">
        <input
          className="editor-name-input"
          type="text"
          placeholder="Opening name…"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button
          className={`editor-icon-btn${importOpen ? ' active' : ''}`}
          title="Import from existing opening"
          onClick={() => { setImportOpen((v) => !v); setImportSearch(''); resetPgnImport() }}
        >⤵ Import</button>
        <button
          className="editor-icon-btn"
          title="Flip board"
          onClick={() => setOrientation((o) => (o === 'white' ? 'black' : 'white'))}
        >⇅ Flip</button>
      </div>

      {/* Import panel */}
      {importOpen && (
        <div className="editor-import">
          <div className="editor-import-tabs">
            <button
              className={`editor-import-tab${importTab === 'search' ? ' active' : ''}`}
              onClick={() => setImportTab('search')}
            >Search</button>
            <button
              className={`editor-import-tab${importTab === 'pgn' ? ' active' : ''}`}
              onClick={() => setImportTab('pgn')}
            >PGN</button>
          </div>

          {importTab === 'search' && (
            <>
              <input
                className="editor-import-search"
                type="text"
                placeholder="Search opening or variation…"
                value={importSearch}
                onChange={(e) => setImportSearch(e.target.value)}
                autoFocus
              />
              {importQuery.length >= 2 && (
                <ul className="editor-import-results">
                  {importCustomResults.map((o) => (
                    <li key={o.id} className="editor-import-item" onClick={() => loadFromCustom(o)}>
                      <span className="editor-import-name">{o.name}</span>
                      <span className="editor-import-tag">custom</span>
                    </li>
                  ))}
                  {importLichessResults.map((o) => (
                    <li key={o.eco + o.name} className="editor-import-item" onClick={() => loadFromPgn(o.name, o.pgn)}>
                      <span className="editor-import-name">{o.name}</span>
                      <span className="editor-import-tag">{o.eco}</span>
                    </li>
                  ))}
                  {importCustomResults.length === 0 && importLichessResults.length === 0 && (
                    <li className="editor-import-empty">No results</li>
                  )}
                </ul>
              )}
              {importQuery.length < 2 && (
                <p className="editor-import-hint">Type at least 2 characters to search</p>
              )}
            </>
          )}

          {importTab === 'pgn' && (
            <>
              <textarea
                className="editor-pgn-textarea"
                placeholder="Paste PGN here…"
                value={pgnText}
                onChange={(e) => resetPgnImport(e.target.value)}
                disabled={pgnBusy}
                spellCheck={false}
              />
              <div className="editor-pgn-actions">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pgn,.txt"
                  style={{ display: 'none' }}
                  onChange={handleFileUpload}
                />
                <button
                  className="editor-pgn-upload-btn"
                  disabled={pgnBusy}
                  onClick={() => fileInputRef.current?.click()}
                >Upload .pgn</button>
                {!pgnReview && (
                  <button
                    className="editor-pgn-load-btn"
                    disabled={!pgnText.trim() || pgnBusy}
                    onClick={() => reviewPgn(pgnText)}
                  >{pgnBusy ? 'Parsing…' : 'Load'}</button>
                )}
              </div>
              {pgnReview && (
                <div className="editor-prune">
                  <div className="editor-prune-info">
                    <strong>{pgnReview.name}</strong>
                    {' — '}{sumFrom(pgnReview.counts.lines, 0).toLocaleString()} lines,{' '}
                    {sumFrom(pgnReview.counts.moves, 0).toLocaleString()} moves,{' '}
                    {pgnReview.shortest} to {pgnReview.longest} moves deep
                  </div>
                  <label className="editor-prune-slider">
                    <span>Minimum line length: <strong>{minLength}</strong></span>
                    <input
                      type="range"
                      min={pgnReview.shortest}
                      max={pgnReview.longest}
                      value={minLength}
                      disabled={pgnBusy}
                      onChange={(e) => setMinLength(Number(e.target.value))}
                    />
                  </label>
                  <div className="editor-prune-info">
                    {minLength === pgnReview.shortest ? 'Keeping everything' : (
                      <>
                        Keeping {sumFrom(pgnReview.counts.lines, minLength).toLocaleString()} lines,{' '}
                        {sumFrom(pgnReview.counts.moves, minLength).toLocaleString()} moves. Replies
                        found only in shorter lines are dropped.
                      </>
                    )}
                  </div>
                  <button
                    className="editor-pgn-load-btn"
                    disabled={pgnBusy}
                    onClick={handleImportReviewed}
                  >{pgnBusy ? 'Parsing…' : 'Import'}</button>
                </div>
              )}
              {pgnBusy && <p className="editor-import-hint">Parsing a large PGN can take a while…</p>}
              {pgnError && <p className="editor-pgn-error">{pgnError}</p>}
            </>
          )}
        </div>
      )}

      {/* Board + panel */}
      <div className="editor-body">
        <div className="editor-board-wrap">
          <Chessboard
            options={{
              position: currentFen,
              boardOrientation: orientation,
              animationDurationInMs: 100,
              onPieceDrop: handleDrop,
              onSquareClick: handleSquareClick,
              squareStyles,
            }}
          />
        </div>

        <div className="editor-panel">
          {/* Variation tree */}
          <div className="editor-section-label">Variation tree</div>
          <div className="tree-view">
            {treeTokens.length === 0
              ? <span className="editor-hint">Drag or click a piece to record moves…</span>
              : treeTokens.map((tok, i) => {
                  if (tok.t === 'num')
                    return <span key={i} className="tree-num">{tok.n}{tok.black ? '…' : '.'}</span>
                  if (tok.t === 'open')
                    return <span key={i} className="tree-paren">(</span>
                  if (tok.t === 'close')
                    return <span key={i} className="tree-paren">)</span>
                  const key = `${tok.before}\n${tok.san}`
                  const isCurrent = key === currentKey
                  const onPath = !isCurrent && pathSet.has(key)
                  return (
                    <span key={i} className="tree-move-wrap">
                      <span
                        className={`tree-move${isCurrent ? ' current' : onPath ? ' on-path' : ''}`}
                        onClick={() => jumpTo(tok.before, tok.san)}
                      >{tok.san}</span>
                      <span
                        className="tree-move-del"
                        title="Remove this move"
                        onClick={(e) => { e.stopPropagation(); deleteMove(tok.before, tok.san) }}
                      >×</span>
                    </span>
                  )
                })
            }
          </div>
          {treeTruncated && (
            <p className="editor-hint">
              Tree view truncated — {positionCount} positions loaded. Use the board and
              the move list below to navigate the full line.
            </p>
          )}

          {/* Nav */}
          <div className="editor-nav">
            <button className="var-nav-btn" disabled={path.length === 0}
              onClick={() => { setPath([]); clearSel() }} title="Start">⏮</button>
            <button className="var-nav-btn" disabled={path.length === 0}
              onClick={() => { setPath((p) => p.slice(0, -1)); clearSel() }} title="Back (←)">←</button>
            <button className="var-nav-btn" disabled={continuations.length === 0}
              onClick={() => continuations.length > 0 && navigateTo(currentFen, continuations[0].move)}
              title="Forward (→)">→</button>
          </div>

          <div className="editor-stats">
            {positionCount} position{positionCount !== 1 ? 's' : ''} recorded
          </div>
        </div>
      </div>

      {/* Side + actions */}
      <div className="editor-actions">
        <div className="side-picker">
          <button className={side === 'white' ? 'active' : ''} onClick={() => onSetSide('white')}>White</button>
          <button className={side === 'black' ? 'active' : ''} onClick={() => onSetSide('black')}>Black</button>
        </div>
        <button
          className="start-btn editor-train-action"
          disabled={positionCount === 0}
          onClick={() => onTrain(name.trim() || 'My Opening', db)}
        >Train this</button>
        <button
          className="editor-save-btn"
          disabled={positionCount === 0 || !name.trim()}
          onClick={handleSave}
        >{editingId ? 'Update' : 'Save'}</button>
        <button
          className="editor-export-btn"
          disabled={positionCount === 0}
          title="Download as PGN"
          onClick={() => triggerPgnDownload(name.trim() || 'My Opening', db)}
        >Export PGN</button>
        <button className="editor-new-btn" onClick={handleNew}>New</button>
      </div>
      {saveError && <p className="editor-pgn-error">{saveError}</p>}

      {/* Saved openings */}
      {saved.length > 0 && (
        <div className="editor-saved">
          <div className="editor-section-label" style={{ marginBottom: '0.5rem' }}>Saved openings</div>
          <ul className="editor-saved-list">
            {saved.map((o) => (
              <li key={o.id} className={`editor-saved-item${editingId === o.id ? ' editing' : ''}`}>
                <span className="editor-saved-name">{o.name}</span>
                <span className="editor-saved-count">{Object.keys(o.db).length} pos</span>
                <button className="editor-saved-btn" onClick={() => onTrain(o.name, o.db)}>Train</button>
                <button className="editor-saved-btn" onClick={() => handleEdit(o)}>Edit</button>
                <button className="editor-saved-btn" onClick={() => triggerPgnDownload(o.name, o.db)}>Export</button>
                <button className="editor-saved-btn editor-saved-delete" onClick={() => handleDelete(o.id)}>Delete</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
