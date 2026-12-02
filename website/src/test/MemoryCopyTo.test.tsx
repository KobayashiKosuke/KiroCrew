import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from './helpers'

/**
 * Copy to…: the selection toolbar's store picker, the copy run (50 hand-picked
 * records a request, Cancel after the batch in flight), the result line and the
 * undo that forgets only the rows the run wrote.
 */
const { api } = vi.hoisted(() => ({ api: {
  memoryRecords: vi.fn(),
  memoryStores: vi.fn(),
  memoryRecall: vi.fn(),
  memoryRecordHistory: vi.fn(),
  memorySeed: vi.fn(),
  memoryRecordsRefresh: vi.fn(),
  memoryEditPreview: vi.fn(),
  memoryEditApply: vi.fn(),
} }))
vi.mock('../api/client', () => ({ api }))
const { default: MemoryList } = await import('../pages/overview/memoryPage/MemoryList')
const { copyTargets, forgetCopies, runCopy } = await import('../pages/overview/memoryPage/MemoryCopyTo')

const STORE = 'member-reviewer'
const store = (name: string, extra: object = {}) => ({ name, is_default: false, lineage: 'crew', exists: true, semantic_count: 3, episodic_count: 1, lessons_count: 0, facets_supported: true, backup_count: 0, newest_backup: null, memory_version: 2, owner_member: name.replace('member-', ''), ...extra })
const STORES = [
  { ...store('default'), is_default: true, memory_version: 1, owner_member: '' },
  store(STORE),
  store('member-juniper'),
  store('member-maple', { provider_replaces: true }),
  { ...store('notes'), memory_version: 1, owner_member: '' },
]
const LESSON = { kind: 'directive', id: 'lesson.tool', key: 'lesson.tool', value_json: JSON.stringify({ rule: 'Work in a worktree' }), text: '', importance: 0.95, source: 'user_explicit', updated_at: '2026-11-20T10:00:00Z', created_at: '2026-11-01T10:00:00Z', revision: 'a'.repeat(64) }
const seedBody = (over: object = {}) => ({ results: [], imported: 0, existing: 0, failed: [], created: [], ...over })

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  api.memoryRecords.mockResolvedValue({ entries: [LESSON], total: 1, has_more: false, facets: { kind: { directive: 1 } } })
  api.memoryStores.mockResolvedValue({ stores: STORES, active: 'default' })
  api.memoryRecordHistory.mockResolvedValue({ entries: [], has_more: false, current_revision: 1 })
})

describe('copyTargets', () => {
  it('lists only other bots’ own memories, never Global or a named V1 store', () => {
    expect(copyTargets(STORES as never, STORE).map(s => s.name)).toEqual(['member-juniper', 'member-maple'])
  })
})

describe('runCopy', () => {
  it('sends 50 records a request and stops after the batch in flight when cancelled', async () => {
    const items = Array.from({ length: 120 }, (_, index) => ({ kind: 'fact' as const, id: `k${index}` }))
    let cancelled = false
    api.memorySeed.mockImplementation(async (_source: string, _target: string, batch: unknown[]) => {
      cancelled = true
      return seedBody({ imported: batch.length, results: batch, created: [{ kind: 'fact', id: 'k0', revision: 'r' }] })
    })
    const run = await runCopy(STORE, 'member-juniper', { items }, () => cancelled)
    expect(api.memorySeed).toHaveBeenCalledTimes(1)
    expect(api.memorySeed.mock.calls[0][2]).toHaveLength(50)
    expect(run.copied).toBe(50)
  })

  it('sends a query selection once and counts the forgotten rows apart', async () => {
    api.memorySeed.mockResolvedValue(seedBody({ imported: 2, existing: 1, failed: [{ kind: 'fact', id: 'gone', reason: 'source_forgotten' }], results: [{}, {}, {}, {}] }))
    const selection = { query: { q: 'pr', kind: 'all' as const }, exclude: [] }
    const run = await runCopy(STORE, 'member-juniper', { selection, count: 4 }, () => false)
    expect(api.memorySeed).toHaveBeenCalledWith(STORE, 'member-juniper', { selection })
    expect([run.copied, run.existing, run.forgotten, run.failed]).toEqual([2, 1, 1, 0])
  })
})

describe('forgetCopies', () => {
  it('forgets only the copies this run wrote and keeps the ones edited since', async () => {
    const created = [{ kind: 'fact' as const, id: 'a', revision: '1' }, { kind: 'fact' as const, id: 'b', revision: '2' }]
    api.memoryRecordsRefresh.mockResolvedValue({ entries: [{ kind: 'fact', id: 'a', revision: '1' }, { kind: 'fact', id: 'b', revision: 'edited' }], missing: [] })
    api.memoryEditPreview.mockResolvedValue({ preview_id: 'p1' })
    api.memoryEditApply.mockResolvedValue({ ok: true, changed_count: 1 })
    expect(await forgetCopies('member-juniper', created)).toEqual({ forgot: 1, kept: 1 })
    expect(api.memoryRecordsRefresh).toHaveBeenCalledWith('member-juniper', [{ kind: 'fact', id: 'a' }, { kind: 'fact', id: 'b' }])
    expect(api.memoryEditPreview).toHaveBeenCalledWith('member-juniper', { items: [{ kind: 'fact', id: 'a', revision: '1' }] }, { type: 'forget' })
  })
})

describe('Copy to… in the selection toolbar', () => {
  it('copies the picked rows to the chosen bot, says what landed, and undoes only its copies', async () => {
    api.memorySeed.mockResolvedValue(seedBody({ imported: 1, existing: 0, failed: [{ kind: 'fact', id: 'x', reason: 'source_forgotten' }], results: [{}, {}], created: [{ kind: 'directive', id: 'lesson.tool', revision: 'c'.repeat(64) }] }))
    api.memoryRecordsRefresh.mockResolvedValue({ entries: [{ kind: 'directive', id: 'lesson.tool', revision: 'c'.repeat(64) }], missing: [] })
    api.memoryEditPreview.mockResolvedValue({ preview_id: 'p1' })
    api.memoryEditApply.mockResolvedValue({ ok: true, changed_count: 1 })
    const onSelectingChange = vi.fn()
    renderWithProviders(<MemoryList store={STORE} storeName="reviewer" privateMemory selecting onSelectingChange={onSelectingChange} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: /^Select memory: Work in a worktree/ }))
    const toolbar = screen.getByRole('toolbar')
    fireEvent.pointerDown(within(toolbar).getByRole('button', { name: /^Copy to…/ }), { button: 0, ctrlKey: false, pointerType: 'mouse' })
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByText('Copy 1 memory to')).toBeVisible()
    expect(within(menu).queryByText(/Global/)).toBeNull()
    expect(within(menu).queryByText('reviewer')).toBeNull()
    expect(within(menu).getByRole('menuitem', { name: /maple/ })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(within(menu).getByRole('menuitem', { name: /juniper/ }))
    expect(onSelectingChange).toHaveBeenCalledWith(false)
    await waitFor(() => expect(screen.getByText(/Copied 1 to juniper\./)).toBeVisible())
    // Nothing was already there, so the line says nothing about it.
    expect(screen.queryByText(/already there/)).toBeNull()
    expect(screen.getByText(/1 not copied: forgotten since you selected it\./)).toBeVisible()
    expect(api.memorySeed).toHaveBeenCalledWith(STORE, 'member-juniper', [{ kind: 'directive', id: 'lesson.tool' }])
    fireEvent.click(screen.getByRole('button', { name: 'Forget 1 copy' }))
    await waitFor(() => expect(screen.getByText('Forgot 1.')).toBeVisible())
    expect(api.memoryEditPreview).toHaveBeenCalledWith('member-juniper', { items: [{ kind: 'directive', id: 'lesson.tool', revision: 'c'.repeat(64) }] }, { type: 'forget' })
  })
})

async function copyOne(onSelectingChange = vi.fn()) {
  const view = renderWithProviders(<MemoryList store={STORE} storeName="reviewer" privateMemory selecting onSelectingChange={onSelectingChange} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: /^Select memory: Work in a worktree/ }))
  fireEvent.pointerDown(within(screen.getByRole('toolbar')).getByRole('button', { name: /^Copy to…/ }), { button: 0, ctrlKey: false, pointerType: 'mouse' })
  fireEvent.click(await within(await screen.findByRole('menu')).findByRole('menuitem', { name: /juniper/ }))
  return view
}
const CREATED = [{ kind: 'directive', id: 'lesson.tool', revision: 'c'.repeat(64) }]

describe('the result line', () => {
  it('names where the memories already were when none was copied, with no zero count', async () => {
    api.memorySeed.mockResolvedValue(seedBody({ imported: 0, existing: 3, results: [{}, {}, {}], created: [] }))
    await copyOne()
    expect(await screen.findByText('All 3 already in juniper.')).toBeVisible()
    expect(screen.queryByText(/Copied 0/)).toBeNull()
    expect(screen.queryByRole('button', { name: /^Forget/ })).toBeNull()
  })
})

describe('Copy to… after a copy', () => {
  it('holds Copy to… while an undo runs', async () => {
    api.memorySeed.mockResolvedValue(seedBody({ imported: 1, results: [{}], created: CREATED }))
    let finish: (value: unknown) => void = () => {}
    api.memoryRecordsRefresh.mockReturnValue(new Promise(resolve => { finish = resolve }))
    await copyOne()
    fireEvent.click(await screen.findByRole('button', { name: 'Forget 1 copy' }))
    await waitFor(() => expect(api.memoryRecordsRefresh).toHaveBeenCalled())
    // A row picked again while the undo is still out cannot start a new copy.
    fireEvent.click(screen.getByRole('checkbox', { name: /^Select memory: Work in a worktree/ }))
    const copyTo = () => within(screen.getByRole('toolbar')).getByRole('button', { name: /^Copy to…/ })
    expect(copyTo()).toBeDisabled()
    finish({ entries: [], missing: [] })
    await waitFor(() => expect(copyTo()).toBeEnabled())
  })

  it('reads the destination again after a copy and after an undo', async () => {
    api.memorySeed.mockResolvedValue(seedBody({ imported: 1, results: [{}], created: CREATED }))
    api.memoryRecordsRefresh.mockResolvedValue({ entries: [], missing: [] })
    const { queryClient } = renderWithProviders(<MemoryList store={STORE} storeName="reviewer" privateMemory selecting onSelectingChange={() => {}} />)
    const spy = vi.spyOn(queryClient, 'invalidateQueries')
    fireEvent.click(await screen.findByRole('checkbox', { name: /^Select memory: Work in a worktree/ }))
    fireEvent.pointerDown(within(screen.getByRole('toolbar')).getByRole('button', { name: /^Copy to…/ }), { button: 0, ctrlKey: false, pointerType: 'mouse' })
    fireEvent.click(await within(await screen.findByRole('menu')).findByRole('menuitem', { name: /juniper/ }))
    const keys = () => spy.mock.calls.map(([filter]) => JSON.stringify(filter?.queryKey))
    await waitFor(() => expect(keys()).toContain(JSON.stringify(['memory-graph', 'member-juniper'])))
    expect(keys()).toContain(JSON.stringify(['memory-records', 'member-juniper']))
    spy.mockClear()
    fireEvent.click(await screen.findByRole('button', { name: 'Forget 1 copy' }))
    await waitFor(() => expect(keys()).toContain(JSON.stringify(['memory-records', 'member-juniper'])))
  })

  it('says the stores read failed instead of “add a bot first”', async () => {
    api.memoryStores.mockRejectedValue(Object.assign(new Error('Gateway unreachable'), { status: 403 }))
    renderWithProviders(<MemoryList store={STORE} storeName="reviewer" privateMemory selecting onSelectingChange={() => {}} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: /^Select memory: Work in a worktree/ }))
    fireEvent.pointerDown(within(screen.getByRole('toolbar')).getByRole('button', { name: /^Copy to…/ }), { button: 0, ctrlKey: false, pointerType: 'mouse' })
    const menu = await screen.findByRole('menu')
    expect(await within(menu).findByText(/Gateway unreachable/)).toBeVisible()
    const calls = api.memoryStores.mock.calls.length
    api.memoryStores.mockResolvedValue({ stores: STORES, active: 'default' })
    fireEvent.click(within(menu).getByRole('button', { name: 'Retry memory access' }))
    await waitFor(() => expect(api.memoryStores.mock.calls.length).toBeGreaterThan(calls))
    expect(await within(menu).findByRole('menuitem', { name: /juniper/ })).toBeVisible()
    expect(within(menu).queryByText(/Add a bot first/)).toBeNull()
  })

  it('keeps Cancel out of the Edit and Copy to… pair', async () => {
    renderWithProviders(<MemoryList store={STORE} storeName="reviewer" privateMemory selecting onSelectingChange={() => {}} />)
    await screen.findByRole('checkbox', { name: /^Select memory: Work in a worktree/ })
    const actions = screen.getByTestId('memory-selection-actions')
    expect(within(actions).getAllByRole('button').map(b => b.textContent)).toEqual(['Edit', 'Copy to…'])
    expect(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Cancel' })).toBeVisible()
  })
})

describe('useMemoryCopy', () => {
  it('lands an undo only on the run that started it', async () => {
    const { useMemoryCopy } = await import('../pages/overview/memoryPage/MemoryCopyTo')
    let start: ReturnType<typeof useMemoryCopy>['start'] = async () => {}
    function Harness() {
      const copy = useMemoryCopy(STORE)
      start = copy.start
      return <>{copy.status}</>
    }
    api.memorySeed.mockResolvedValueOnce(seedBody({ imported: 1, results: [{}], created: CREATED }))
    renderWithProviders(<Harness />)
    const juniper = STORES[2] as never
    await act(async () => { await start(juniper, { items: [{ kind: 'directive', id: 'lesson.tool' }] }) })
    let finish: (value: unknown) => void = () => {}
    api.memoryRecordsRefresh.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    fireEvent.click(await screen.findByRole('button', { name: 'Forget 1 copy' }))
    await waitFor(() => expect(api.memoryRecordsRefresh).toHaveBeenCalled())
    // A newer run starts while the first run's undo is still out.
    api.memorySeed.mockResolvedValueOnce(seedBody({ imported: 2, results: [{}, {}], created: [] }))
    await act(async () => { await start(juniper, { items: [{ kind: 'fact', id: 'a' }, { kind: 'fact', id: 'b' }] }) })
    expect(await screen.findByText(/Copied 2 to juniper/)).toBeVisible()
    await act(async () => { finish({ entries: [], missing: [] }) })
    expect(screen.queryByText(/^Forgot/)).toBeNull()
    expect(screen.getByText(/Copied 2 to juniper/)).toBeVisible()
  })
})

describe('a retried undo', () => {
  it('continues from the chunk that failed and counts every forgotten copy', async () => {
    const created = Array.from({ length: 501 }, (_, index) => ({ kind: 'fact' as const, id: `k${index}`, revision: 'r' }))
    const forgotten = new Set<string>()
    api.memorySeed.mockResolvedValue(seedBody({ imported: 501, results: created, created }))
    api.memoryRecordsRefresh.mockImplementation(async (_store: string, refs: { kind: string; id: string }[]) => ({ entries: refs.filter(ref => !forgotten.has(ref.id)).map(ref => ({ ...ref, revision: 'r' })), missing: [] }))
    const previews = new Map<string, string[]>()
    api.memoryEditPreview.mockImplementation(async (_store: string, selection: { items: { id: string }[] }) => {
      const id = `p${previews.size}`
      previews.set(id, selection.items.map(item => item.id))
      return { preview_id: id }
    })
    let applies = 0
    api.memoryEditApply.mockImplementation(async (_store: string, id: string) => {
      applies += 1
      if (applies === 2) throw new Error('Gateway unreachable')
      for (const item of previews.get(id)!) forgotten.add(item)
      return { ok: true, changed_count: previews.get(id)!.length }
    })
    await copyOne()
    fireEvent.click(await screen.findByRole('button', { name: 'Forget the 501 copies' }))
    expect(await screen.findByText(/Gateway unreachable/)).toBeVisible()
    const before = api.memoryRecordsRefresh.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Forget 1 copy' }))
    expect(await screen.findByText('Forgot 501.')).toBeVisible()
    // The retry reads only the copy the failed chunk left, not the 500 already forgotten.
    expect(api.memoryRecordsRefresh.mock.calls.slice(before).map(call => call[1].length)).toEqual([1])
  })
})
