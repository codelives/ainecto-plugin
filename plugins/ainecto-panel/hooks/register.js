// AiNecto pane for Claude Code (KAN-368 stage 1): notifications, comments you can reply to, and your
// kanban work, beside the conversation. Data comes only from AiNecto MCP tools the user already
// connected, through $.mcp.call. No server of its own, no secrets.
//
// Reading rules (why the loop looks like this):
// - The numbers come from get_my_work_summary, every POLL_MS while they change and up to POLL_MAX_MS
//   while they do not. It marks nothing. Every session shares one record in $.store (`inbox:`), so one
//   of them reads and the others take its result; two reading at once now and then is harmless.
// - Saved state is per server and signed-in user: a cursor only works for the user it was issued to.
// - A rate limit (any tool) waits out the time it names, and every session waits with it.
// - list_notifications has a 30-second limit per user and connection, shared with the agent on the
//   same connection, so the pane reads it only when the unread number changed (or a backlog page is
//   waiting) and waits out retryAfterSeconds.
// - The pane never sends `ack` and never uses `latest`: it keeps the nextCursor it was given and reads
//   on from it, which the server neither reads nor moves. So the agent's own position is untouched.
import {
  applyRead,
  backoffDelay,
  buildTabs,
  isCursorRejected,
  listArgs,
  mergeNotifications,
  mutationId,
  nextInterval,
  parseToolResult,
  pickServer,
  POLL_MS,
  readItems,
  replyTarget,
  retryAfterMs,
  scopeFor,
  SERVER_CANDIDATES,
  shouldFetchList,
  statusText,
  summaryView,
  threadRoot,
  toastText,
} from './inbox.js'

const PANE = 'ainecto'
const TICK_SLACK_MS = 1_000 // timers drift: a tick this close to its time counts as on time
const QUICK_RETRY_MS = 5_000
const QUICK_RETRY_MAX = 6

// Pane state. Module variables: lost on a reload, rebuilt by the next poll.
let server = null
let user = null // the signed-in user's id on `server`
let loadedKey = null
let seenAt // `at` of the record this session last took or wrote
let view = null
let notifications = []
let cursor = null
let hasMore = false
let lastUnread = null
let retryAt = 0
let lastSyncAt = null
let error = null
let failure = null // { server, error }: why the last summary read failed, shown in the pane
let busy = false
let caughtUp = false
let tab = 'notifications'
let replying = null
let draft = ''
let callSeq = 0
let quickRetries = 0
let scope = {} // the session folder's AiNecto project filter (scopeFor)
let interval = POLL_MS
let failures = 0
let listFailures = 0
let nextPollAt = 0 // this session's own wait after a failure, for when there is no record to share it
let blockedUntil = 0 // a rate limit's wait

const TABS = [
  ['notifications', '알림', '1'],
  ['comments', '댓글', '2'],
  ['work', '업무', '3'],
]

// ── The one place this mod talks to AiNecto: every call writes a request and a response line ──
async function callTool($, tool, args) {
  const id = ++callSeq
  const started = await $.clock.now()
  $.ui.log(`ainecto → #${id} ${server} ${tool} args=${Object.keys(args ?? {}).join(',')}`, { to: 'debug' })
  let parsed
  try {
    parsed = parseToolResult(await $.mcp.call(server, tool, args))
  } catch (err) {
    parsed = { ok: false, error: String(err?.message ?? err) }
  }
  const ms = (await $.clock.now()) - started
  $.ui.log(
    `ainecto ← #${id} ${tool} ${parsed.ok ? 'ok' : 'error: ' + parsed.error} ${ms}ms`,
    { to: 'debug' },
  )
  const wait = parsed.ok ? null : retryAfterMs(parsed.error)
  if (wait !== null) blockedUntil = Math.max(blockedUntil, started + ms + wait + TICK_SLACK_MS)
  return parsed
}

async function storeKey($, key, value) {
  try {
    await $.store.set(key, value)
  } catch (err) {
    $.ui.log(`ainecto store.set ${key} failed: ${err?.message ?? err}`, { to: 'debug' })
  }
}

async function loadSaved($) {
  const saved = await $.store.get('server')
  if (typeof saved === 'string') server = saved
  // Keys from before state was per user may hold another user's cursor and list.
  try {
    for (const key of await $.store.keys()) {
      if (/^(cursor|items):/.test(key)) await $.store.delete(key)
    }
  } catch (err) {
    $.ui.log(`ainecto old keys not removed: ${err?.message ?? err}`, { to: 'debug' })
  }
}

async function useServer($, name) {
  server = name
  await storeKey($, 'server', name)
}

function inboxKey() {
  // A scoped pane keeps its own position and list, apart from the unfiltered ones.
  return 'inbox:' + server + ':' + user + (scope.projectUuids ? ':' + scope.projectUuids.join(',') : '')
}

// Takes what the shared record holds. A notification this session has not seen still gets its toast.
function adopt($, rec) {
  const items = Array.isArray(rec.items) ? rec.items : []
  const text = caughtUp ? toastText(mergeNotifications(notifications, items).fresh) : null
  if (text) $.ui.toast(text)
  seenAt = rec.at
  notifications = items
  view = rec.view ?? null
  lastSyncAt = rec.lastSyncAt ?? null
  cursor = typeof rec.cursor === 'string' ? rec.cursor : null
  hasMore = Boolean(rec.hasMore)
  lastUnread = rec.lastUnread ?? null
  retryAt = rec.retryAt ?? 0
  interval = rec.interval ?? POLL_MS
  failures = rec.failures ?? 0
  listFailures = rec.listFailures ?? 0
  blockedUntil = rec.blockedUntil ?? 0
  if (!hasMore) caughtUp = true
}

async function saveInbox($, key, now, nextAt) {
  seenAt = now
  await storeKey($, key, {
    at: now,
    nextAt: Math.max(nextAt, blockedUntil),
    blockedUntil,
    interval,
    failures,
    failure,
    listFailures,
    retryAt,
    view,
    lastSyncAt,
    items: notifications,
    cursor,
    hasMore,
    lastUnread,
  })
}

// Who the connection is signed in as, once per connection: saved state belongs to that user.
async function findUser($) {
  if (user) return { ok: true }
  const r = await callTool($, 'identity_get_self', {})
  if (!r.ok || !r.data?.userId) return { ok: false, error: r.ok ? 'no userId in identity_get_self' : r.error }
  user = String(r.data.userId)
  if (inboxKey() !== loadedKey) {
    loadedKey = inboxKey()
    adopt($, {})
    caughtUp = false
  }
  return { ok: true }
}

// Finds the user's AiNecto MCP server: the stored one, else the one whose tools the session lists,
// else the first known name that answers.
async function findServer($) {
  if (server) return server
  let names = []
  try {
    names = (await $.tool.list()).filter((t) => t.mcp).map((t) => t.name)
  } catch (err) {
    $.ui.log(`ainecto tool.list failed: ${err?.message ?? err}`, { to: 'debug' })
  }
  const picked = pickServer(names)
  $.ui.log(`ainecto servers listed: ${names.length} mcp tools, picked ${picked ?? 'none'}`, { to: 'debug' })
  if (picked) {
    await useServer($, picked)
    return picked
  }
  for (const name of SERVER_CANDIDATES) {
    server = name
    if ((await callTool($, 'get_my_work_summary', {})).ok) {
      await useServer($, name)
      return name
    }
  }
  server = null
  return null
}

// MCP servers connect after the session starts, and a call can fail on a blip: retry soon a few times,
// then back off. A rate limit has its own wait and no retries.
function failed($, now, message, why) {
  error = message
  failure = why
  if (blockedUntil > now) {
    nextPollAt = blockedUntil
  } else if (quickRetries < QUICK_RETRY_MAX) {
    quickRetries += 1
    nextPollAt = now + POLL_MS
    $.clock.after(QUICK_RETRY_MS, () => poll($, true))
  } else {
    failures += 1
    nextPollAt = now + backoffDelay(failures)
  }
}

async function fetchList($, now) {
  const sent = cursor
  const r = await callTool($, 'list_notifications', listArgs(cursor, scope))
  if (!r.ok) {
    $.ui.log(`ainecto list_notifications not read: ${r.error}`, { to: 'debug' })
    if (blockedUntil > now) return
    if (sent && isCursorRejected(r.error)) {
      // Not this user's or this filter's position. Start over, and check who is signed in next time.
      $.ui.log('ainecto cursor refused: dropped', { to: 'debug' })
      cursor = null
      hasMore = false
      lastUnread = null
      user = null
      return
    }
    listFailures += 1
    retryAt = now + backoffDelay(listFailures)
    return
  }
  listFailures = 0
  const data = r.data ?? {}
  if (data.retryAfterSeconds) {
    retryAt = (await $.clock.now()) + Number(data.retryAfterSeconds) * 1000
    return
  }
  const merged = mergeNotifications(notifications, data.items)
  notifications = merged.items
  if (data.nextCursor) {
    cursor = data.nextCursor
  }
  hasMore = Boolean(data.hasMore)
  lastUnread = view ? view.unread : null
  // Toast only for what arrives after this session caught up, not for the backlog it reads first.
  const text = caughtUp ? toastText(merged.fresh) : null
  if (text) $.ui.toast(text)
  if (!hasMore) caughtUp = true
}

// `force` (a person asked, or a quick retry) skips the wait between reads, never a rate limit's.
async function poll($, force = false) {
  if (busy) return
  busy = true
  try {
    const now = await $.clock.now()
    const due = (at) => now + TICK_SLACK_MS >= (at ?? 0)
    if (!due(blockedUntil) || (!force && !due(nextPollAt))) return
    if (!(await findServer($))) {
      failed($, now, 'AiNecto MCP 연결 없음', null)
      return
    }
    const me = await findUser($)
    if (!me.ok) {
      failed($, now, '동기화 실패', { server, error: me.error })
      server = null
      return
    }
    const key = inboxKey()
    const rec = (await $.store.get(key)) ?? {}
    if (rec.at !== seenAt) adopt($, rec)
    if (!due(blockedUntil) || (!force && !due(rec.nextAt))) {
      failure = rec.failure ?? null
      error = failure ? '동기화 실패' : null
      return
    }
    await storeKey($, key, { ...rec, nextAt: now + POLL_MS }) // this session reads; the others wait
    const r = await callTool($, 'get_my_work_summary', scope)
    if (!r.ok) {
      failed($, now, '동기화 실패', { server, error: r.error })
      await saveInbox($, key, now, nextPollAt)
      if (blockedUntil <= now) {
        server = null // look the server up again next time (renamed, removed, or not connected yet)
        user = null
      }
      return
    }
    const next = summaryView(r.data)
    const changed = JSON.stringify(next) !== JSON.stringify(view)
    view = next
    error = null
    failure = null
    quickRetries = 0
    failures = 0
    nextPollAt = 0
    lastSyncAt = now
    if (shouldFetchList({ unread: view.unread, lastUnread, hasMore, now, retryAt })) await fetchList($, now)
    // A list still to read keeps the 30-second pace, unless reading it is what fails.
    const listDone = listFailures > 0 || (!hasMore && lastUnread === view.unread)
    interval = nextInterval(interval, !changed && listDone)
    await saveInbox($, key, now, now + interval)
  } finally {
    busy = false
    $.ui.status(statusText(view, error))
    $.ui.invalidate('ui.render')
  }
}

async function markRead($, row) {
  const items = readItems([row.item])
  if (!items.length) return
  const r = await callTool($, 'mark_notifications_read', { items })
  if (!r.ok) {
    $.ui.toast('AiNecto · 읽음 처리 실패: ' + r.error)
    return
  }
  notifications = applyRead(notifications, r.data?.results)
  if (view) view = { ...view, mentions: applyRead(view.mentions, r.data?.results) }
  const now = await $.clock.now()
  await saveInbox($, inboxKey(), now, now + interval)
  $.ui.invalidate('ui.render')
  await poll($, true)
}

async function sendReply($, row, text) {
  const body = String(text ?? '').trim()
  const target = replyTarget(row.item)
  if (!body || !target) return
  const parent = target.cardUuid ? { cardUuid: target.cardUuid } : { documentUuid: target.documentUuid }
  // Replies are one level deep: answer under the thread's top-level comment.
  const listed = await callTool($, 'list_comments', parent)
  const root = listed.ok ? threadRoot(listed.data?.comments, target.commentId) : null
  if (!root) {
    $.ui.toast('AiNecto · 원래 댓글을 찾지 못했습니다' + (listed.ok ? '' : ': ' + listed.error))
    return
  }
  const r = await callTool($, 'create_comments', {
    ...parent,
    items: [{ body, parentCommentId: root, clientMutationId: mutationId(row.id, body) }],
  })
  const result = r.ok ? r.data?.results?.[0] : null
  if (!result?.ok) {
    $.ui.toast('AiNecto · 답글 실패: ' + (result?.error ?? r.error ?? 'unknown'))
    return
  }
  replying = null
  draft = ''
  $.ui.toast('AiNecto · 답글을 달았습니다')
  $.ui.invalidate('ui.render')
}

async function openPane($, byUser) {
  const pane = { id: PANE, title: 'AiNecto' }
  const opened = await $.ui.open(byUser ? { ...pane, focus: true } : pane)
  if (!opened?.isPlaced) {
    $.ui.log(`ainecto pane waits: ${opened?.reason ?? 'unknown'}`, { to: 'debug' })
    if (!byUser) $.ui.toast('AiNecto · /ainecto 로 패널을 엽니다')
  }
}

function clock(ms) {
  if (!ms) return '—'
  const d = new Date(ms)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    scope = scopeFor(e.cwd)
    await loadSaved($)
    $.clock.every(POLL_MS, () => poll($))
    $.clock.after(1, () => poll($))
    $.ui.status(statusText(null, null))
    await openPane($, false)
    try {
      await $.command.register({
        name: 'ainecto',
        description: 'AiNecto 패널 열기 (sync: 지금 동기화)',
        argumentHint: '[sync]',
        immediate: true,
      })
    } catch (err) {
      $.ui.log(`ainecto /ainecto not registered: ${err?.message ?? err}`, { to: 'debug' })
    }
    return next(e)
  })

  on('command.run', { command: 'ainecto' }, async ($, e) => {
    if (String(e.args ?? '').trim() === 'sync') {
      await poll($, true)
      return { text: statusText(view, error) }
    }
    await openPane($, true)
    return {}
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Button, Link, Input } = $.ui.resolve(e)
    const redraw = () => $.ui.invalidate('ui.render')
    const tabs = buildTabs({ view, notifications })
    const rows = tabs[tab] ?? []
    const bodyRows = Number(e.props?.scroll?.bodyRows ?? 20)
    const shown = Math.max(3, Math.floor((bodyRows - 5) / 2))

    const head = error
      ? Text({
          color: 'red',
          children: ['⚠ ' + error + (failure ? ` (${failure.server})` : ' — npx -y ainecto@latest setup 을 실행하세요')],
        })
      : Text({
          dimColor: true,
          children: [
            (view ? '● 연결됨' : '○ 연결 중') +
              ' · ' + clock(lastSyncAt) + ' 동기화' +
              (view ? ' · 안 읽음 ' + view.unread + (view.unreadCapped ? '+' : '') : ''),
          ],
        })

    const counts = {
      notifications: view ? view.unread : 0,
      comments: tabs.comments.filter((r) => r.unread).length,
      work: view ? view.cardCounts.assignedOpen : 0,
    }
    const tabRow = Box({
      flexDirection: 'row',
      columnGap: 2,
      children: [
        ...TABS.map(([id, label, hotkey]) =>
          Button({
            key: 'tab-' + id,
            label: label + ' ' + counts[id],
            hotkey,
            plain: true,
            dimColor: tab !== id,
            onPress: () => {
              tab = id
              replying = null
              redraw()
            },
          }),
        ),
        Button({ key: 'sync', label: '동기화', hotkey: 's', plain: true, dimColor: true, onPress: () => poll($, true) }),
      ],
    })

    const rowView = (row) =>
      Box({
        key: 'row-' + row.key,
        flexDirection: 'column',
        children: [
          Text({ wrap: 'truncate-end', bold: row.unread, children: [(row.unread ? '● ' : '○ ') + row.title] }),
          Box({
            flexDirection: 'row',
            columnGap: 2,
            paddingLeft: 2,
            children: [
              Text({ dimColor: true, wrap: 'truncate-end', children: [row.detail || ' '] }),
              ...(row.url ? [Link({ href: row.url, label: '열기' })] : []),
              ...(row.actions.includes('read')
                ? [Button({ key: 'read-' + row.key, label: '확인', plain: true, onPress: () => markRead($, row) })]
                : []),
              ...(row.actions.includes('reply')
                ? [
                    Button({
                      key: 'reply-' + row.key,
                      label: '답하기',
                      plain: true,
                      onPress: () => {
                        replying = row
                        draft = ''
                        redraw()
                      },
                    }),
                  ]
                : []),
            ],
          }),
        ],
      })

    const replyBox = replying
      ? [
          Text({ dimColor: true, wrap: 'truncate-end', children: ['↳ ' + replying.title] }),
          Box({
            flexDirection: 'row',
            columnGap: 2,
            children: [
              Input({
                key: 'reply-input',
                label: '답글',
                placeholder: '입력 후 Enter',
                value: draft,
                submitLabel: '보내기',
                autoFocus: true,
                onInput: (v) => {
                  draft = v
                },
                onSubmit: (v) => sendReply($, replying, v),
              }),
              Button({
                key: 'reply-cancel',
                label: '취소',
                plain: true,
                onPress: () => {
                  replying = null
                  redraw()
                },
              }),
            ],
          }),
        ]
      : []

    const empty = view ? '표시할 항목이 없습니다' : '불러오는 중…'
    const body = rows.length ? rows.slice(0, shown).map(rowView) : [Text({ dimColor: true, children: [empty] })]
    const more = rows.length > shown ? [Text({ dimColor: true, children: ['외 ' + (rows.length - shown) + '건'] })] : []
    const workHead =
      tab === 'work' && view
        ? [
            Text({
              dimColor: true,
              children: [
                '수락 대기 ' + view.cardCounts.pendingAcceptance +
                  ' · 진행 ' + view.cardCounts.inProgress +
                  ' · 검토 ' + view.cardCounts.inReview +
                  ' · 막힘 ' + view.cardCounts.blocked,
              ],
            }),
          ]
        : []

    return Box({
      flexDirection: 'column',
      children: [
        head,
        ...(failure ? [Text({ dimColor: true, wrap: 'truncate-end', children: ['원인: ' + failure.error] })] : []),
        tabRow,
        ...replyBox,
        ...workHead,
        ...body,
        ...more,
        Text({ dimColor: true, children: ['서버: ' + (server ?? failure?.server ?? '—')] }),
      ],
    })
  })
}
