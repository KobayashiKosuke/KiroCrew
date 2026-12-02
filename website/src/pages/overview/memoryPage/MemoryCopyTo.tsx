/**
 * Copy to…: copy the records selected on the memory page (the list's selection
 * or the graph's box) into another bot's memory, through `POST /api/memory/seed`.
 *
 * The source is never changed and a record the target already has is skipped
 * (`seed_item_if_absent`). Hand-picked records go 50 to a request, so Cancel
 * stops after the batch in flight; "Select all matching" sends the list query
 * once and the server resolves it against the source. The result line stays
 * until the page is left, and its undo forgets exactly the rows this run wrote,
 * except a copy edited since, which the bulk forget's revision check keeps.
 */
import { createContext, useContext, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { api } from '../../../api/client'
import { Btn } from '../../../components/ui'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '../../../components/ui/dropdown-menu'
import { Progress } from '../../../components/ui/progress'
import ErrorNotice from '../../../components/ErrorNotice'
import { fmtNumber } from '../../../i18n/format'
import type { MemoryStoreSummary } from '../../../types'
import type { MemoryRecordQuery, MemoryRecordRef, MemoryRecordSelection } from '../../../types/memoryEditing'
import type { GraphBoxPick } from './memoryJump'
import { MEMORY_QUERY_PREFIXES, MEMORY_STORES_KEY, MemoryStoreAvatar, useMemoryStores } from '../MemoryStoreCard'
import { errorText } from '../memoryRecordParts'
import { SEED_BATCH, type SeedItem } from '../memorySeedBatches'

/** Opens another store on the memory page; absent where the page cannot switch stores. */
export const MemoryStoreOpenContext = createContext<((store: string) => void) | null>(null)

type QuerySelection = Extract<MemoryRecordSelection, { query: MemoryRecordQuery }>
/** What to copy: hand-picked records, or every record a list query selects. */
export type CopyWhat = { items: SeedItem[] } | { selection: QuerySelection; count: number }
export type CopyCreated = MemoryRecordRef & { revision: string }
export type CopyRun = { copied: number; existing: number; forgotten: number; failed: number; created: CopyCreated[]; partial: boolean; error?: unknown }

/** A graph box as the list query its hand-off produces (`MemoryList`'s box filter),
 *  so the server copies exactly the rows "Show in Memories" would list. */
export const boxSelection = (pick: GraphBoxPick): QuerySelection => ({
  query: { q: pick.q ?? '', kind: 'all', filters: { box: pick.bbox, box_layout: pick.layout, ...(pick.kinds ? { box_kinds: pick.kinds } : {}) } },
  exclude: [],
})

const countOf = (what: CopyWhat) => 'items' in what ? what.items.length : what.count

/** The stores a copy may go to: every bot's own memory but the one being read. Global is never one. */
export const copyTargets = (stores: MemoryStoreSummary[], current: string) =>
  stores.filter(s => !s.is_default && s.memory_version === 2 && !!s.owner_member && s.name !== current)

/** Run one copy. `cancelled` is read between batches: a batch in flight finishes. */
export async function runCopy(source: string, target: string, what: CopyWhat, cancelled: () => boolean, onProgress?: (done: number) => void): Promise<CopyRun> {
  const run: CopyRun = { copied: 0, existing: 0, forgotten: 0, failed: 0, created: [], partial: false }
  const batches = 'items' in what
    ? Array.from({ length: Math.ceil(what.items.length / SEED_BATCH) }, (_, index) => what.items.slice(index * SEED_BATCH, (index + 1) * SEED_BATCH))
    : [{ selection: what.selection }]
  let done = 0
  for (const batch of batches) {
    if (cancelled()) break
    let body: Awaited<ReturnType<typeof api.memorySeed>>
    try {
      body = await api.memorySeed(source, target, batch)
    } catch (error) {
      // Earlier batches stay copied; the line counts what landed.
      return { ...run, partial: true, error }
    }
    run.copied += body.imported ?? 0
    run.existing += body.existing ?? 0
    for (const failure of body.failed ?? []) {
      if (failure.reason === 'source_forgotten') run.forgotten += 1
      else run.failed += 1
    }
    run.created.push(...(body.created ?? []))
    done += Array.isArray(batch) ? batch.length : body.results.length
    onProgress?.(done)
    if (body.partial) return { ...run, partial: true }
  }
  return run
}

/** Explicit identities one bulk edit takes (`memory_edit.MAX_EXPLICIT_ROWS`). */
const EDIT_BATCH = 500

/** Forget the copies a run wrote, except any edited since: the bulk forget's own
 *  revision check would refuse the whole batch over one of them, so they are left out
 *  and counted. `onChunk` gets each finished chunk's counts and the copies still left,
 *  so a retry after a failure starts where the failure stopped. */
export async function forgetCopies(store: string, created: CopyCreated[], onChunk?: (done: { forgot: number; kept: number }, rest: CopyCreated[]) => void): Promise<{ forgot: number; kept: number }> {
  let forgot = 0, kept = 0
  for (let start = 0; start < created.length; start += EDIT_BATCH) {
    const chunk = created.slice(start, start + EDIT_BATCH)
    const wrote = new Map(chunk.map(row => [`${row.kind}:${row.id}`, row.revision]))
    const { entries } = await api.memoryRecordsRefresh(store, chunk.map(({ kind, id }) => ({ kind, id })))
    const unchanged = entries.filter(row => wrote.get(`${row.kind}:${row.id}`) === row.revision)
    const chunkKept = entries.length - unchanged.length
    let chunkForgot = 0
    if (unchanged.length) {
      const preview = await api.memoryEditPreview(store, { items: unchanged.map(({ kind, id, revision }) => ({ kind, id, revision })) }, { type: 'forget' })
      chunkForgot = (await api.memoryEditApply(store, preview.preview_id)).changed_count
    }
    forgot += chunkForgot
    kept += chunkKept
    onChunk?.({ forgot: chunkForgot, kept: chunkKept }, created.slice(start + EDIT_BATCH))
  }
  return { forgot, kept }
}

const storeName = (summary: MemoryStoreSummary) => summary.owner_member || summary.name

/** The **Copy to…** button and its store picker. Picking a store starts the copy. */
export function CopyToMenu({ store, count, disabled, onPick, className = 'min-h-11' }: { store: string; count: number; disabled?: boolean; onPick: (target: MemoryStoreSummary) => void; className?: string }) {
  const { t } = useTranslation()
  const stores = useMemoryStores()
  const targets = copyTargets(stores.data?.stores ?? [], store)
  return <DropdownMenu>
    <DropdownMenuTrigger asChild disabled={disabled || !count}><Btn className={className} disabled={disabled || !count}>{t('memoryPage.copy_to')}<ChevronDown className="lucide-inline text-muted" aria-hidden="true" /></Btn></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-2rem)]">
      <DropdownMenuLabel>{t('memoryPage.copy_to_title', { count, formatted: fmtNumber(count) })}</DropdownMenuLabel>
      {targets.map(target => {
        const size = (target.semantic_count ?? 0) + (target.episodic_count ?? 0)
        const known = target.semantic_count != null || target.episodic_count != null
        return <DropdownMenuItem key={target.name} disabled={!!target.provider_replaces} onSelect={() => onPick(target)} className="items-start">
          <MemoryStoreAvatar summary={target} />
          <span className="min-w-0 flex-1">
            <span className="block truncate">{storeName(target)}</span>
            {target.provider_replaces && <span className="block text-[12px] text-muted">{t('memoryPage.copy_provider_busy')}</span>}
          </span>
          {known && <span className="shrink-0 text-[12px] tabular-nums text-muted">{fmtNumber(size)}</span>}
        </DropdownMenuItem>
      })}
      {/* A failed stores read is not "no bots": it says so and offers to read again. */}
      {stores.error ? <div className="p-1"><ErrorNotice message={errorText(stores.error)} askAgent={false}
        actions={<button type="button" aria-disabled={stores.isFetching || undefined} onClick={() => { if (!stores.isFetching) void stores.refetch() }}>{t('memoryV2.retry_read')}</button>} /></div>
        : !targets.length && <DropdownMenuItem disabled>{t(stores.isPending ? 'pages.overview.memoryTab.loading' : 'memoryPage.copy_no_targets')}</DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>
}

type Running = { target: MemoryStoreSummary; total: number; done: number; batched: boolean }
type Tally = { forgot: number; kept: number }
/** `undone` and `pending` carry an undo that stopped part way: what it confirmed, and the copies left. */
type Finished = { id: number; target: MemoryStoreSummary; run: CopyRun; undo?: Tally; undone?: Tally; pending?: CopyCreated[]; undoError?: unknown; undoing?: boolean }

/** A copy from `source` (`''` or `'default'` is Global memory): `start` runs it,
 *  `status` is the progress line while it runs and the result line after. */
export function useMemoryCopy(source: string, onCopied?: () => void) {
  const { t } = useTranslation()
  const openStore = useContext(MemoryStoreOpenContext)
  const [running, setRunning] = useState<Running | null>(null)
  const [finished, setFinished] = useState<Finished | null>(null)
  const cancel = useRef(false)
  // Each run's id: an undo's completion lands only on the run that started it.
  const runId = useRef(0)
  const client = useQueryClient()
  const from = source || 'default'
  /** The destination's list, counts and graph read again: a copy or an undo changed them. */
  const refreshTarget = (store: string) => {
    for (const key of ['memory-records', 'member-memory', 'memory-record-history', 'memory-graph']) void client.invalidateQueries({ queryKey: [key, store] })
    void client.invalidateQueries({ queryKey: MEMORY_STORES_KEY })
    for (const prefix of MEMORY_QUERY_PREFIXES) void client.invalidateQueries({ queryKey: prefix })
  }

  const start = async (target: MemoryStoreSummary, what: CopyWhat) => {
    const id = ++runId.current
    cancel.current = false
    setFinished(null)
    const total = countOf(what)
    setRunning({ target, total, done: 0, batched: 'items' in what })
    try {
      const run = await runCopy(from, target.name, what, () => cancel.current, done => setRunning(old => old && { ...old, done }))
      if (runId.current === id) setFinished({ id, target, run })
    } finally {
      if (runId.current === id) setRunning(null)
      // Partial writes count too: whatever landed shows in the destination.
      refreshTarget(target.name)
      onCopied?.()
    }
  }
  const undo = async () => {
    if (!finished || finished.undoing) return
    const { id, target, run } = finished
    const settle = (next: Partial<Finished>) => setFinished(old => old && old.id === id ? { ...old, ...next } : old)
    let total: Tally = finished.undone ?? { forgot: 0, kept: 0 }
    settle({ undoing: true, undoError: undefined })
    try {
      await forgetCopies(target.name, finished.pending ?? run.created, (done, rest) => {
        total = { forgot: total.forgot + done.forgot, kept: total.kept + done.kept }
        settle({ undone: total, pending: rest })
      })
      settle({ undo: total, undoing: false })
    } catch (error) {
      settle({ undoError: error, undoing: false })
    } finally {
      refreshTarget(target.name)
    }
  }

  let status = null
  if (running) {
    const name = storeName(running.target)
    status = <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-border bg-card px-3 py-2 text-[13px]">
      <span className="min-w-0">{t('memoryPage.copying', { total: fmtNumber(running.total), store: name })}</span>
      {/* One server request resolves a query selection: no count arrives until it ends. */}
      <Progress className="min-w-24 flex-1" value={running.batched ? (running.total ? Math.round(running.done / running.total * 100) : 0) : null} aria-label={t('memoryPage.copying', { total: fmtNumber(running.total), store: name })} />
      {running.batched && <span className="tabular-nums text-muted">{t('memoryPage.copy_progress', { done: fmtNumber(running.done), total: fmtNumber(running.total) })}</span>}
      {running.batched && <Btn className="min-h-11" onClick={() => { cancel.current = true }}>{t('pages.overview.memoryTab.cancel')}</Btn>}
    </div>
  } else if (finished) {
    const { target, run } = finished
    const name = storeName(target)
    const copies = (finished.pending ?? run.created).length
    status = <div role="status" aria-live="polite" className="space-y-2 rounded-xl border border-border bg-card px-3 py-2 text-[13px]">
      <p>
        {/* Each sentence carries a count, so a zero count drops its sentence. */}
        {[
          run.copied > 0 ? t('memoryPage.copy_to_tally', { copied: fmtNumber(run.copied), store: name }) : '',
          run.existing > 0 ? t(run.copied > 0 ? 'memoryPage.copy_to_existing' : 'memoryPage.copy_to_all_existing', { existing: fmtNumber(run.existing), store: name }) : '',
          run.forgotten > 0 ? t('memoryPage.copy_failed_forgotten', { count: run.forgotten, formatted: fmtNumber(run.forgotten) }) : '',
          run.failed > 0 ? t('memoryPage.copy_failed_other', { failed: fmtNumber(run.failed) }) : '',
        ].filter(Boolean).join(' ')}
      </p>
      {/* No hand-off: the copy's own outcome, read here. */}
      <ErrorNotice message={[run.partial ? t('memoryV2.copy_partial') : '', run.error ? errorText(run.error) : '', finished.undoError ? errorText(finished.undoError) : ''].filter(Boolean).join('\n')} />
      {finished.undo && <p>{[
        finished.undo.forgot > 0 ? t('memoryPage.copy_undo_done', { forgot: fmtNumber(finished.undo.forgot) }) : '',
        finished.undo.kept > 0 ? t('memoryPage.copy_undo_kept', { kept: fmtNumber(finished.undo.kept), store: name }) : '',
      ].filter(Boolean).join(' ')}</p>}
      <div className="flex flex-wrap gap-2">
        {openStore && <Btn className="min-h-11" onClick={() => openStore(target.name)}>{t('memoryPage.copy_open', { store: name })}</Btn>}
        {copies > 0 && !finished.undo && <Btn className="min-h-11" busy={finished.undoing} onClick={() => { void undo() }}>{t('memoryPage.copy_undo', { count: copies, formatted: fmtNumber(copies) })}</Btn>}
      </div>
    </div>
  }
  // An undo in flight holds Copy to…, so no newer run can start while its receipt is in use.
  return { start, running: !!running || !!finished?.undoing, status }
}
