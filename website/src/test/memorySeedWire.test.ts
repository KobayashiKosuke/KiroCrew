/**
 * `POST /api/memory/seed` takes a "select all matching" selection the way the bulk
 * edit does: the list's display-only `box_count` is not part of the server's filter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue({
    ok: true, status: 200, url: 'http://localhost/api/memory/seed',
    headers: { get: () => null },
    json: async () => ({ results: [] }), text: async () => '{"results":[]}',
    clone() { return this },
  } as unknown as Response)
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('memorySeed', () => {
  it('sends a query selection without the list chip’s box_count', async () => {
    const filters = { box: '0,0,1,1', box_layout: 'L1', box_kinds: ['fact'], box_count: 12 }
    await api.memorySeed('member-a', 'member-b', { selection: { query: { q: '', kind: 'all', filters }, exclude: [] } })
    const body = JSON.parse(String(fetchMock.mock.calls.at(-1)![1].body))
    expect(body.selection.query.filters).toEqual({ box: '0,0,1,1', box_layout: 'L1', box_kinds: ['fact'] })
    expect(body).toMatchObject({ source_store: 'member-a', store: 'member-b' })
  })
})
