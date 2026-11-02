// Mod tests: `claude plugin test` from this directory. No session, network or AiNecto server:
// every $.mcp.call is answered by a stub that records what the mod asked for.
import { expect, mock, test } from 'claude-code/testing'

type Call = { server: string; tool: string; args: Record<string, unknown> }

const res = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }], isError: false })

const note = (id: string, seq: number, kind = 'COMMENT_MENTIONED', commentId: number | null = 639) => ({
  id,
  seq,
  kind,
  at: '2026-10-24T23:59:14Z',
  summary: `summary ${id}`,
  actor: { type: 'USER', name: 'Edwin PARK' },
  target: {
    type: 'KANBAN_CARD',
    uuid: 'card-1',
    title: 'Conversation 본체',
    projectName: 'AiNecto',
    commentId,
    url: 'https://ainecto.com/app/docs/board-1?card=card-1',
  },
  groupCount: 1,
  humanRead: false,
})

const summary = (unread: number) => ({
  notifications: { unread, unreadCapped: false, unreadByKind: { COMMENT_MENTIONED: unread } },
  mentionsToRead: { items: [note('m1', 167)], hasMore: false },
  todos: { open: 0, items: [] },
  cards: {
    assignedOpen: 1,
    pendingAcceptance: 1,
    inProgress: 0,
    inReview: 0,
    blocked: 0,
    hasMore: false,
    items: [
      {
        boardUuid: 'board-1',
        boardTitle: '10월 칸반보드',
        card: { uuid: 'card-9', key: 'KAN-9', title: '카드', status: 'TODO', assignmentState: 'PENDING' },
      },
    ],
  },
})

const PANE = {
  plugin: 'ainecto-panel',
  component: 'Pane',
  requestId: 'ainecto',
  viewport: { columns: 160, rows: 40 },
  props: {
    title: 'AiNecto',
    isFocused: true,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

// Shared stubs. `state.unread` drives the summary; `state.list` answers list_notifications.
// `state.userId` is who the connection is signed in as; `state.fail` answers a call instead of the tool.
type State = {
  unread: number
  list: (args: any) => unknown
  userId?: string
  fail?: (tool: string, args: any) => unknown
}

const INBOX = 'inbox:ai-erd:user-a'

function stubs(on: any, state: State, seed: Record<string, unknown> = {}) {
  const calls: Call[] = []
  const toasts: string[] = []
  const opened: any[] = []
  const saved = new Map<string, unknown>(Object.entries(seed))
  const clock = mock.clock(on, { now: 1_000_000 })
  on('store.get', ($: any, e: any) => ({ value: saved.get(e.key) }))
  on('store.set', ($: any, e: any) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...saved.keys()] }))
  on('store.delete', ($: any, e: any) => {
    saved.delete(e.key)
    return { value: undefined }
  })
  on('tool.list', () => ({
    value: [
      { name: 'Read', description: '', mcp: false },
      { name: 'mcp__ai-erd__get_my_work_summary', description: '', mcp: true },
    ],
  }))
  on('mcp.call', ($: any, e: any) => {
    calls.push({ server: e.server, tool: e.tool, args: e.args })
    const failed = state.fail?.(e.tool, e.args)
    if (failed) return failed
    if (e.tool === 'identity_get_self') return { value: res({ userId: state.userId ?? 'user-a' }) }
    if (e.tool === 'get_my_work_summary') return { value: res(summary(state.unread)) }
    if (e.tool === 'list_notifications') return { value: res(state.list(e.args)) }
    if (e.tool === 'mark_notifications_read') {
      return { value: res({ results: e.args.items.map((i: any) => ({ id: i.id, ok: true })), unread: state.unread - 1 }) }
    }
    if (e.tool === 'list_comments') {
      return {
        value: res({
          comments: [
            { id: 603, parentCommentId: null, rootCommentId: 603 },
            { id: 639, parentCommentId: 603, rootCommentId: 603 },
          ],
        }),
      }
    }
    if (e.tool === 'create_comments') return { value: res({ results: [{ index: 0, ok: true, comment: { id: 700 } }] }) }
    return { deny: 'unexpected tool ' + e.tool }
  })
  on('ui.open', ($: any, e: any) => {
    opened.push(e)
    return { value: { isPlaced: true } }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', ($: any, e: any) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/work' }))
  return { calls, toasts, opened, saved, clock }
}

const listCalls = (calls: Call[]) => calls.filter((c) => c.tool === 'list_notifications')
const summaryCalls = (calls: Call[]) => calls.filter((c) => c.tool === 'get_my_work_summary')

const start = ($: any) => $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

// How the server's refusals reach the mod: a thrown MCP error, or a result flagged isError.
const refusals = {
  thrown: (text: string) => ({ deny: text }),
  isError: (text: string) => ({ value: { content: [{ type: 'text', text }], isError: true } }),
}
const MISMATCH = 'MCP error -32602: Invalid params: CURSOR_STREAM_MISMATCH: this cursor belongs to a different filter'

// Runs the clock tick by tick and returns the gaps, in ms, between reads of the summary.
async function readGaps(s: { calls: Call[]; clock: any }, ticks: number) {
  const at: number[] = []
  let time = 0
  for (let i = 0; i < ticks; i++) {
    const before = summaryCalls(s.calls).length
    await s.clock.advance(30_000)
    time += 30_000
    if (summaryCalls(s.calls).length > before) at.push(time)
  }
  return at.slice(1).map((t, i) => t - at[i])
}

test('reads the list only when the number changes, from its own cursor, never latest or ack', async ($, on) => {
  const state = {
    unread: 3,
    list: (args: any) =>
      args.cursor === 'saved'
        ? { items: [note('a', 10)], nextCursor: 'tok1', hasMore: false, ackToken: 'ack1' }
        : { items: [note('b', 11)], nextCursor: 'tok2', hasMore: false },
  }
  const s = stubs(on, state)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await s.clock.advance(1)

  expect(s.calls[0]).toEqual({ server: 'ai-erd', tool: 'identity_get_self', args: {} })
  expect(summaryCalls(s.calls)[0]).toEqual({ server: 'ai-erd', tool: 'get_my_work_summary', args: {} })
  expect(listCalls(s.calls).map((c) => c.args)).toEqual([{ cursor: 'saved', limit: 50 }])
  expect(s.saved.get('server')).toBe('ai-erd')
  expect((s.saved.get(INBOX) as any).cursor).toBe('tok1')

  // Same number: the summary is read, the list is not.
  await s.clock.advance(30_000)
  expect(listCalls(s.calls).length).toBe(1)

  // The number changed: read on from the pane's own cursor.
  state.unread = 4
  await s.clock.advance(60_000) // the unchanged read above widened the wait to 60 s
  expect(listCalls(s.calls).map((c) => c.args.cursor)).toEqual(['saved', 'tok1'])
  expect(s.toasts).toEqual(['AiNecto · summary b'])

  for (const c of listCalls(s.calls)) {
    expect(c.args.cursor).not.toBe('latest')
    expect('ack' in c.args).toBe(false)
  }
})

test('a session under a listed folder asks only for its project and keeps its own list', async ($, on) => {
  const uuid = '062cebea-ffbf-4c7c-90b0-acd04502d447'
  const state = { unread: 1, list: () => ({ items: [note('a', 10)], nextCursor: 'tok1', hasMore: false }) }
  const s = stubs(on, state)
  await $.session.start({
    surface: 'terminal',
    isInteractive: true,
    cwd: '/Users/ryan/project/workspace/ecorbit/ssdam/ssdam-admin',
  })
  await s.clock.advance(1)
  await s.clock.advance(30_000)

  expect(summaryCalls(s.calls).at(-1)?.args).toEqual({ projectUuids: [uuid] })
  expect(listCalls(s.calls).map((c) => c.args)).toEqual([{ cursor: 'earliest', limit: 50, projectUuids: [uuid] }])
  expect((s.saved.get(`${INBOX}:${uuid}`) as any).cursor).toBe('tok1')
  expect(s.saved.has(INBOX)).toBe(false)
})

test('waits out retryAfterSeconds before reading the list again', async ($, on) => {
  let limited = true
  const state = {
    unread: 1,
    list: () => (limited ? { items: [], retryAfterSeconds: 45 } : { items: [], nextCursor: 'tok', hasMore: false }),
  }
  const s = stubs(on, state)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await s.clock.advance(1)
  expect(listCalls(s.calls).length).toBe(1)
  limited = false
  await s.clock.advance(30_000) // 30 s < 45 s: still waiting
  expect(listCalls(s.calls).length).toBe(1)
  await s.clock.advance(30_000) // 60 s: allowed, and the number is still unconfirmed
  expect(listCalls(s.calls).length).toBe(2)
})

test('the pane shows the numbers, marks one read, and replies under the thread root', async ($, on) => {
  const state = { unread: 2, list: () => ({ items: [note('a', 10)], nextCursor: 'tok1', hasMore: false }) }
  const s = stubs(on, state)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await s.clock.advance(1)

  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /안 읽음 2/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /summary m1/ })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'read-n-m1' })
  const read = s.calls.find((c) => c.tool === 'mark_notifications_read')
  expect(read?.args).toEqual({ items: [{ id: 'm1', seq: 167 }] })

  await ui.press({ key: 'tab-comments' })
  await ui.press({ key: 'reply-n-a' })
  await ui.input({ key: 'reply-input', text: '확인했습니다' })
  const sent = s.calls.find((c) => c.tool === 'create_comments')
  expect(sent?.args).toMatchObject({
    cardUuid: 'card-1',
    items: [{ body: '확인했습니다', parentCommentId: 603 }],
  })
  expect(String((sent?.args as any).items[0].clientMutationId)).toMatch(/^ainecto-panel:a:/)
  expect(s.toasts).toContain('AiNecto · 답글을 달았습니다')

  await ui.press({ key: 'tab-work' })
  expect(await ui.find({ type: 'Text', text: /KAN-9 카드/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /수락 대기 1/ })).toBeDefined()
})

test('/ainecto opens the pane with focus; a session start opens it without', async ($, on) => {
  const s = stubs(on, { unread: 0, list: () => ({ items: [], nextCursor: 't', hasMore: false }) })
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  expect(s.opened[0]).toEqual({ id: 'ainecto', title: 'AiNecto' })
  await $.command.run({ command: 'ainecto', args: '' })
  expect(s.opened[1]).toEqual({ id: 'ainecto', title: 'AiNecto', focus: true })
})

test('with no AiNecto server the pane says how to connect', async ($, on) => {
  const clock = mock.clock(on, { now: 0 })
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('tool.list', () => ({ value: [{ name: 'Read', description: '', mcp: false }] }))
  on('mcp.call', () => ({ deny: 'no such server' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/work' }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /AiNecto MCP 연결 없음.*setup/ })).toBeDefined()
})

test('a server that connects after the session starts is picked up within seconds', async ($, on) => {
  let connected = false
  const clock = mock.clock(on, { now: 0 })
  const calls: string[] = []
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('tool.list', () => ({
    value: connected ? [{ name: 'mcp__ai-erd__get_my_work_summary', description: '', mcp: true }] : [],
  }))
  on('mcp.call', ($: any, e: any) => {
    calls.push(`${e.server} ${e.tool}`)
    if (!connected) return { deny: 'no connected MCP tool' }
    if (e.tool === 'identity_get_self') return { value: res({ userId: 'user-a' }) }
    if (e.tool === 'get_my_work_summary') return { value: res(summary(5)) }
    return { value: res({ items: [], nextCursor: 't', hasMore: false }) }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/work' }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(1)
  connected = true
  await clock.advance(5_000) // well before the 30-second poll
  expect(calls).toContain('ai-erd get_my_work_summary')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /안 읽음 5/ })).toBeDefined()
})

test('a server that is listed but refuses the call shows which server and why, not the setup hint', async ($, on) => {
  const clock = mock.clock(on, { now: 0 })
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('tool.list', () => ({ value: [{ name: 'mcp__ai-erd__get_my_work_summary', description: '', mcp: true }] }))
  on('mcp.call', () => ({ deny: 'refused by the host' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/work' }))
  await $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /동기화 실패 \(ai-erd\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /원인: .*refused by the host/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /서버: ai-erd/ })).toBeDefined()
})

for (const [form, refuse] of Object.entries(refusals)) {
  test(`a refused cursor (${form}) is dropped once and reading starts over`, async ($, on) => {
    const state = {
      unread: 3,
      list: () => ({ items: [note('a', 10)], nextCursor: 'tok1', hasMore: false }),
      fail: (tool: string, args: any) =>
        tool === 'list_notifications' && args.cursor === 'foreign' ? refuse(MISMATCH) : undefined,
    }
    const s = stubs(on, state, { [INBOX]: { at: 1, cursor: 'foreign', items: [] } })
    await start($)
    await s.clock.advance(1)
    expect(listCalls(s.calls).map((c) => c.args.cursor)).toEqual(['foreign'])
    expect((s.saved.get(INBOX) as any).cursor ?? null).toBe(null)

    await s.clock.advance(30_000)
    await s.clock.advance(3_600_000)
    expect(listCalls(s.calls).map((c) => c.args.cursor)).toEqual(['foreign', 'saved'])
    expect((s.saved.get(INBOX) as any).cursor).toBe('tok1')
  })
}

test('a list that keeps failing backs off instead of retrying every tick', async ($, on) => {
  const state = {
    unread: 3,
    list: () => ({ items: [] }),
    fail: (tool: string) => (tool === 'list_notifications' ? refusals.thrown(MISMATCH) : undefined),
  }
  const s = stubs(on, state)
  await start($)
  await s.clock.advance(1)
  for (let i = 0; i < 120; i++) await s.clock.advance(30_000) // one hour
  // 1 h at 30 s would be 120 reads; at the 5-minute ceiling it is about a dozen, plus the climb.
  expect(listCalls(s.calls).length).toBeLessThanOrEqual(16)
  expect(summaryCalls(s.calls).length).toBeLessThanOrEqual(16)
})

test('saved state is per user: another user neither reads nor touches it, and old keys are removed', async ($, on) => {
  const state = {
    unread: 1,
    userId: 'user-b',
    list: (args: any) => ({ items: [note('b', 10)], nextCursor: 'tok-b', hasMore: false, asked: args.cursor }),
  }
  const mine = { at: 1, cursor: 'tok-a', items: [note('a', 9)] }
  const s = stubs(on, state, {
    [INBOX]: mine,
    'cursor:ai-erd': 'old',
    'items:ai-erd': [note('old', 1)],
    'cursor:ai-erd:062cebea-ffbf-4c7c-90b0-acd04502d447': 'old-scoped',
  })
  await start($)
  await s.clock.advance(1)

  expect(listCalls(s.calls).map((c) => c.args.cursor)).toEqual(['saved'])
  expect(s.saved.get(INBOX)).toEqual(mine)
  expect((s.saved.get('inbox:ai-erd:user-b') as any).cursor).toBe('tok-b')
  expect([...s.saved.keys()].filter((k) => /^(cursor|items):/.test(k))).toEqual([])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /summary b/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /summary a/ })).toBeUndefined()
})

test('signing in as someone else mid-session moves to that user once the cursor is refused', async ($, on) => {
  const state: State = {
    unread: 1,
    userId: 'user-a',
    list: () => ({ items: [], nextCursor: 'tok-a', hasMore: false }),
  }
  const s = stubs(on, state)
  await start($)
  await s.clock.advance(1)

  state.userId = 'user-b'
  state.unread = 2
  state.fail = (tool, args) =>
    tool === 'list_notifications' && args.cursor === 'tok-a' ? refusals.thrown(MISMATCH) : undefined
  await s.clock.advance(30_000)
  await s.clock.advance(30_000)

  expect(listCalls(s.calls).map((c) => c.args.cursor)).toEqual(['saved', 'tok-a', 'saved'])
  expect((s.saved.get(INBOX) as any).cursor ?? null).toBe(null)
  expect((s.saved.get('inbox:ai-erd:user-b') as any).cursor).toBe('tok-a')
})

test('an unchanged result widens the wait to at most 5 minutes; a change returns it to 30 seconds', async ($, on) => {
  const state = { unread: 1, list: () => ({ items: [], nextCursor: 't', hasMore: false }) }
  const s = stubs(on, state)
  await start($)
  await s.clock.advance(1)

  expect(await readGaps(s, 35)).toEqual([60_000, 120_000, 240_000, 300_000, 300_000])

  state.unread = 2
  const gaps = await readGaps(s, 20)
  // The first read that sees the change comes within 5 minutes, and from it the wait is 30 s again.
  expect(gaps[0]).toBe(30_000)
  expect(gaps.slice(0, 3)).toEqual([30_000, 60_000, 120_000])
})

test('a page of backlog keeps the 30-second pace until it is read', async ($, on) => {
  let pages = 4
  const state = {
    unread: 1,
    list: () => ({ items: [], nextCursor: 't' + pages, hasMore: --pages > 0 }),
  }
  const s = stubs(on, state)
  await start($)
  await s.clock.advance(1)
  expect((await readGaps(s, 4)).slice(0, 2)).toEqual([30_000, 30_000])
  expect(listCalls(s.calls).length).toBe(4)
})

test('one read serves every session: a session leaves its result, another takes it without reading', async ($, on) => {
  // Reader: what a session leaves behind after a read.
  const state = { unread: 7, list: () => ({ items: [note('a', 10)], nextCursor: 'tok1', hasMore: false }) }
  const s = stubs(on, state)
  await start($)
  await s.clock.advance(1)
  const left = s.saved.get(INBOX) as any
  expect(left).toMatchObject({ cursor: 'tok1', hasMore: false, lastUnread: 7, view: { unread: 7 } })
  expect(left.nextAt).toBeGreaterThan(1_000_001)

  // Another session reads in the meantime and pushes the next read out: this one only takes its result.
  const before = s.calls.length
  s.saved.set(INBOX, {
    ...left,
    at: left.at + 29_000,
    nextAt: left.at + 330_000,
    cursor: 'tok2',
    lastUnread: 8,
    items: [note('b', 11), note('a', 10)],
    view: { ...left.view, unread: 8 },
  })
  state.unread = 99
  await s.clock.advance(30_000)
  expect(s.calls.length).toBe(before)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /안 읽음 8/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /summary b/ })).toBeDefined()
  expect(s.toasts).toContain('AiNecto · summary b')

  // The list position it took is the one it reads on from when its turn comes.
  await s.clock.advance(300_000)
  expect(summaryCalls(s.calls).length).toBe(2)
  expect(listCalls(s.calls).at(-1)?.args.cursor).toBe('tok2')
})

test('a session that starts on a fresh result reads nothing but who it is', async ($, on) => {
  const state = { unread: 99, list: () => ({ items: [], nextCursor: 't', hasMore: false }) }
  const fresh = {
    at: 1_000_000,
    nextAt: 1_100_000,
    interval: 60_000,
    view: { unread: 7, unreadCapped: false, unreadByKind: {}, mentions: [], todos: [], todosOpen: 0, cards: [], cardCounts: {}, cardsHasMore: false },
    items: [note('a', 10)],
    cursor: 'tok1',
    hasMore: false,
    lastUnread: 7,
  }
  const s = stubs(on, state, { [INBOX]: fresh })
  await start($)
  await s.clock.advance(1)
  expect(s.calls.map((c) => c.tool)).toEqual(['identity_get_self'])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /안 읽음 7/ })).toBeDefined()
  expect(s.toasts).toEqual([])
})

const LIMITED = {
  'the JSON-RPC message': 'MCP error 429: Too many calls: at most 600 per 60 seconds for all tools. Retry after 2026-11-02T06:00:00Z (90 seconds). Nothing ran.',
  'the HTTP body': 'Error POSTing to endpoint (HTTP 429): {"jsonrpc":"2.0","error":{"code":429,"data":{"code":"MCP_RATE_LIMITED","retryAfterSeconds":90}}}',
}
for (const [shape, text] of Object.entries(LIMITED)) {
  test(`a 429 (${shape}) waits out the time it names, with no quick retries, even for a manual sync`, async ($, on) => {
    let limited = true
    const state = {
      unread: 1,
      list: () => ({ items: [], nextCursor: 't', hasMore: false }),
      fail: (tool: string) => (limited && tool === 'get_my_work_summary' ? refusals.thrown(text) : undefined),
    }
    const s = stubs(on, state)
    await start($)
    await s.clock.advance(1)
    expect(summaryCalls(s.calls).length).toBe(1)

    limited = false
    await $.command.run({ command: 'ainecto', args: 'sync' })
    await s.clock.advance(5_000)
    await s.clock.advance(55_000) // 60 s: still inside the 90
    expect(summaryCalls(s.calls).length).toBe(1)
    expect((s.saved.get(INBOX) as any).blockedUntil).toBeGreaterThan(1_000_000 + 90_000)

    await s.clock.advance(60_000) // 120 s: past it
    expect(summaryCalls(s.calls).length).toBe(2)
  })
}

test('a 429 another session met holds this one too', async ($, on) => {
  const state = { unread: 1, list: () => ({ items: [], nextCursor: 't', hasMore: false }) }
  const s = stubs(on, state, { [INBOX]: { at: 1, blockedUntil: 1_000_000 + 90_000, nextAt: 1_000_000 + 90_000 } })
  await start($)
  await s.clock.advance(1)
  await $.command.run({ command: 'ainecto', args: 'sync' })
  expect(summaryCalls(s.calls).length).toBe(0)
  await s.clock.advance(90_000)
  expect(summaryCalls(s.calls).length).toBe(1)
})

test('repeated failures back off: a few quick retries, then doubling up to 5 minutes', async ($, on) => {
  let down = false
  const state = {
    unread: 1,
    list: () => ({ items: [], nextCursor: 't', hasMore: false }),
    fail: (tool: string) => (down && tool === 'get_my_work_summary' ? refusals.thrown('connection lost') : undefined),
  }
  const s = stubs(on, state)
  await start($)
  await s.clock.advance(1)
  down = true
  await s.clock.advance(30_000)
  const first = summaryCalls(s.calls).length // the failing read
  await s.clock.advance(30_000) // the quick retries (6 × 5 s)
  expect(summaryCalls(s.calls).length).toBe(first + 6)

  const gaps = await readGaps(s, 40)
  expect(gaps.slice(0, 4)).toEqual([60_000, 120_000, 240_000, 300_000])
  expect(Math.max(...gaps)).toBe(300_000)

  down = false
  await s.clock.advance(300_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /안 읽음 1/ })).toBeDefined()
})
