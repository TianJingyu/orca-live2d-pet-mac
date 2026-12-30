import { assert, describe, test } from 'orca/testing'
import {
  BotMonitor,
  cleanBotReplyForBubble,
  isSilentBotReply,
  summarizeNeedsYouItems
} from './bot-monitor'

describe('BotMonitor reply cleaning and live state tracking', () => {
  test('filters silent control tokens and strips markdown cleanly', () => {
    assert.equal(isSilentBotReply(''), true)
    assert.equal(isSilentBotReply('   \n '), true)
    assert.equal(isSilentBotReply('NO_REPLY'), true)
    assert.equal(isSilentBotReply('`NO_REPLY`'), true)
    assert.equal(isSilentBotReply('**HEARTBEAT_OK**'), true)
    assert.equal(isSilentBotReply('NO_REPLY: nothing changed'), true)
    assert.equal(isSilentBotReply('哥哥，你好'), false)
    assert.equal(cleanBotReplyForBubble('NO_REPLY'), '')
    assert.equal(cleanBotReplyForBubble('`HEARTBEAT_OK`'), '')

    const raw =
      '哥哥，[v0.3.1 透明悬浮壳](item:63) **已复核通过**：\n::orca-visual{type="chart" id="v1"}\n- 运行 `build.sh` 无需额外依赖\n- [详情](https://example.com/a)'
    const cleaned = cleanBotReplyForBubble(raw, 200)
    assert.equal(
      cleaned,
      '哥哥，v0.3.1 透明悬浮壳 已复核通过：\n\n• 运行 build.sh 无需额外依赖\n• 详情'
    )

    // Default limit is 1500 chars and preserves multi-paragraph structure & bullets.
    const multiParagraph =
      '### 总结\n第一段：完成 **空闲卖萌** 与 `roll360` 翻滚动画。\n\n' +
      '第二段：放大对话气泡并支持滚轮滚动。\n' +
      '- 第一项：保留段落换行\n' +
      '- 第二项：过滤 `::orca-visual{foo}` 与 NO_REPLY\n\n' +
      '补充细节：'.repeat(180)
    const cleanedMulti = cleanBotReplyForBubble(multiParagraph)
    assert.ok(cleanedMulti.length > 600)
    assert.ok(cleanedMulti.length <= 1500)
    assert.ok(cleanedMulti.includes('\n\n第二段：放大对话气泡并支持滚轮滚动。\n• 第一项：保留段落换行'))
    assert.equal(cleanedMulti.includes('::orca-visual'), false)
    assert.equal(cleanedMulti.includes('**'), false)

    const longText = '测试消息'.repeat(450)
    const truncatedDefault = cleanBotReplyForBubble(longText)
    assert.equal(truncatedDefault.length, 1500)
    assert.ok(truncatedDefault.endsWith('…'))

    const truncated = cleanBotReplyForBubble(longText, 20)
    assert.equal(truncated.length, 20)
    assert.ok(truncated.endsWith('…'))
  })

  test('detects running sub-workers as working with priority waiting > error > thinking > working > done > idle', async () => {
    let clock = 1000
    let homeState = 'settled'
    let agentState = 'done'
    let workers: Array<{ id: string; state: string }> = [{ id: 'w1', state: 'working' }]

    const monitor = new BotMonitor({
      now: () => clock,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: { bots: [{ id: 'b1', name: '小助手', agent: 'antigravity' }] }
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: 'home-1',
                  title: 'Home',
                  home: true,
                  closed: false,
                  lastActivityAt: clock,
                  lastSaid: null,
                  lastTurn: { state: homeState, at: clock }
                }
              ]
            }
          })
        }
        if (args[0] === 'bot' && args[1] === 'work' && args[2] === 'list') {
          assert.equal(args[4], '小助手')
          return JSON.stringify({
            ok: true,
            result: { items: workers }
          })
        }
        return JSON.stringify({
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'home-1',
                kind: 'chat',
                state: agentState,
                mainAgentState: agentState,
                worktreeId: 'folder:ws-home',
                workspace: '小助手',
                updatedAt: clock
              }
            ]
          }
        })
      }
    })

    // 1) Home settled + 2 active workers -> working (count=2)
    workers = [
      { id: 'w1', state: 'working' },
      { id: 'w2', state: 'running' },
      { id: 'w3', state: 'completed' }
    ]
    let bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'working')
    assert.equal(bots[0].activeWorkerCount, 2)

    // 2) Home thinking while workers still active -> thinking beats working
    clock = 2000
    homeState = 'working'
    agentState = 'working'
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'thinking')
    assert.equal(bots[0].activeWorkerCount, 2)

    // 3) Permission prompt / waiting beats thinking and working
    clock = 3000
    bots = await monitor.refresh({
      pinnedBotName: '小助手',
      workspacePermissionIds: new Set(['folder:ws-home'])
    })
    assert.equal(bots[0].state, 'waiting')
    assert.equal(bots[0].needsConfirmation, true)

    // 4) Home settles back with 1 worker still running -> returns to working
    clock = 4000
    homeState = 'settled'
    agentState = 'done'
    workers = [{ id: 'w1', state: 'working' }]
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'working')
    assert.equal(bots[0].activeWorkerCount, 1)

    // 5) Worker finishes -> brief done hold (~4s), then idle
    clock = 5000
    workers = [{ id: 'w1', state: 'completed' }]
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'done')
    assert.equal(bots[0].activeWorkerCount, 0)

    clock = 9500
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'idle')
    assert.equal(bots[0].activeWorkerCount, 0)
  })

  test('matches local bots with agents, maps settled done to idle, and builds reply/confirm bubbles', async () => {
    const monitor = new BotMonitor({
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: {
              bots: [
                { id: 'b1', name: '小助手', agent: 'antigravity', specialty: '主助手', paused: false },
                { id: 'b2', name: 'Y组长', agent: 'antigravity', specialty: '研发', paused: false },
                {
                  id: 'b3',
                  name: '老管家',
                  agent: 'claude',
                  paused: false,
                  server: { name: 'old-macbook' }
                }
              ]
            }
          })
        }
        return JSON.stringify({
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 's-assistant',
                kind: 'chat',
                agent: 'antigravity',
                state: 'done',
                mainAgentState: 'done',
                worktreeId: 'folder:ws-assistant',
                workspace: '小助手',
                lastAssistantMessage: '哥哥，**构建**已完成：[报告](item:63)。',
                updatedAt: 2000
              },
              {
                orcaSessionId: 's-y',
                kind: 'chat',
                agent: 'antigravity',
                state: 'working',
                mainAgentState: 'working',
                worktreeId: 'folder:ws-y',
                workspace: 'Y组长',
                lastAssistantMessage: '正在核查分支',
                updatedAt: 3000
              }
            ]
          }
        })
      }
    })

    const bots = await monitor.refresh(new Set(['folder:ws-assistant']))
    assert.equal(bots.length, 2) // skips remote-only 老管家
    assert.equal(bots[0].name, '小助手') // needsConfirmation sorts first
    assert.equal(bots[0].needsConfirmation, true)
    assert.equal(bots[0].state, 'waiting')

    const confirmMsg = monitor.getUnreadBubbleMessage(bots[0])
    assert.equal(confirmMsg?.kind, 'confirm')
    assert.equal(confirmMsg?.requiresAttention, true)
    assert.ok(confirmMsg?.text.includes('小助手'))

    // Clear permission flag -> settled done maps to idle and historical baseline reply stays silent.
    const bots2 = await monitor.refresh(new Set())
    const assistant = bots2.find((b) => b.name === '小助手')!
    assert.equal(assistant.needsConfirmation, false)
    assert.equal(assistant.state, 'idle')
    assert.equal(assistant.lastReply, '哥哥，构建已完成：报告。')
    assert.equal(monitor.getUnreadBubbleMessage(assistant), null)

    const staticMsg = BotMonitor.buildBubbleMessage(assistant)
    assert.equal(staticMsg?.kind, 'reply')
    assert.equal(staticMsg?.text, '哥哥，构建已完成：报告。')
  })

  test('anchors pinned Bot to home chat, suppresses baseline, ignores NO_REPLY, and emits new reply once until TTL', async () => {
    let clock = 10_000
    let turnAt = 1000
    let homeSaid: string | null = '历史旧消息'
    let agentMsg = '历史旧消息'
    let homeTurnState = 'settled'

    const monitor = new BotMonitor({
      now: () => clock,
      replyTtlMs: 20_000,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: { bots: [{ id: 'b1', name: '小助手', agent: 'antigravity' }] }
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          assert.equal(args[3], '小助手')
          return JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: 'webhook-run-99',
                  title: 'webhook run 99',
                  home: false,
                  closed: false,
                  lastActivityAt: 999999,
                  lastSaid: null,
                  lastTurn: { state: 'settled', at: 999999 }
                },
                {
                  id: 'home-session-1',
                  title: 'Home',
                  home: true,
                  closed: false,
                  lastActivityAt: turnAt,
                  lastSaid: homeSaid,
                  lastTurn: { state: homeTurnState, at: turnAt, outcome: 'success' }
                }
              ]
            }
          })
        }
        return JSON.stringify({
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'webhook-run-99',
                kind: 'chat',
                state: 'working',
                mainAgentState: 'working',
                worktreeId: 'folder:ws-webhook',
                workspace: '小助手',
                lastAssistantMessage: 'webhook noise',
                updatedAt: 999999
              },
              {
                orcaSessionId: 'home-session-1',
                kind: 'chat',
                state: homeTurnState === 'settled' ? 'done' : homeTurnState,
                mainAgentState: homeTurnState === 'settled' ? 'done' : homeTurnState,
                worktreeId: 'folder:ws-home',
                workspace: '小助手',
                lastAssistantMessage: agentMsg,
                updatedAt: turnAt
              }
            ]
          }
        })
      }
    })

    // Poll 1: baseline observed silently; home chat beats newer webhook run.
    const p1 = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(p1[0].sessionId, 'home-session-1')
    assert.equal(p1[0].workspaceId, 'folder:ws-home')
    assert.equal(p1[0].state, 'idle')
    assert.equal(monitor.getUnreadBubbleMessage(p1[0]), null)

    // Poll 2: silent NO_REPLY must NOT overwrite lastReply or pop bubble.
    turnAt = 2000
    homeSaid = 'NO_REPLY'
    agentMsg = 'NO_REPLY'
    const p2 = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(p2[0].lastReply, '历史旧消息')
    assert.equal(monitor.getUnreadBubbleMessage(p2[0]), null)

    // Poll 3: genuinely new non-silent reply triggers unread bubble once.
    turnAt = 3000
    homeSaid = '哥哥，**新消息**已送达！'
    agentMsg = homeSaid
    const p3 = await monitor.refresh({ pinnedBotName: '小助手' })
    const msg3 = monitor.getUnreadBubbleMessage(p3[0])
    assert.equal(msg3?.kind, 'reply')
    assert.equal(msg3?.text, '哥哥，新消息已送达！')
    assert.match(msg3?.id || '', /^reply:小助手:3000:[0-9a-f]{8}$/)

    // Poll 4: unchanged message preserves exact same deduped ID.
    clock = 15_000
    const p4 = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(monitor.getUnreadBubbleMessage(p4[0])?.id, msg3?.id)

    // Poll 5: after TTL expiry, bubble clears cleanly and does not loop.
    clock = 35_000
    const p5 = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(monitor.getUnreadBubbleMessage(p5[0]), null)
  })

  test('keeps pet persistently in waiting on active needs-you items, filters snoozed, and exits cleanly at 0', async () => {
    const now = 1_700_000_000_000
    const rawUid = '00000000-0000-4000-8000-000000000065'
    const summary = summarizeNeedsYouItems(
      [
        {
          uid: 'snoozed-uid-1',
          number: 60,
          title: '已延后事项',
          status: 'needs_you',
          snoozedUntil: now + 60_000,
          updatedAt: now + 1000,
          lastEventId: 'e100'
        },
        {
          uid: 'closed-uid-2',
          number: 61,
          title: '已关闭事项',
          status: 'needs_you',
          closedAt: now - 1000,
          updatedAt: now + 2000,
          lastEventId: 'e101'
        },
        {
          uid: 'older-expired-snooze',
          number: 62,
          title: '已到期事项',
          status: 'needs_you',
          snoozedUntil: now - 5000,
          updatedAt: now - 20_000,
          lastEventId: 'e200',
          question: {
            eventId: 'e199',
            gist: '旧问题摘要'
          }
        },
        {
          uid: rawUid,
          number: 65,
          title: '确认 **发布策略**',
          status: 'needs_you',
          chat: { id: 'chat-item-65', kind: 'home' },
          snoozedUntil: null,
          updatedAt: now - 1000,
          lastEventId: 'e760',
          question: {
            eventId: 'e759',
            asked: { at: now - 1000 },
            text: '第一段：请选择下一步处理方式。\n\n- 方案 A：继续\n- 方案 B：暂停',
            decisions: [{ question: '是否继续？', replies: [{ label: '继续', recommended: true }] }]
          }
        }
      ],
      now
    )

    assert.equal(summary.count, 2)
    assert.equal(summary.key, `${rawUid}:e760`)
    assert.equal(summary.chatId, 'chat-item-65')
    assert.equal(summary.title, '【#65】确认 发布策略')
    assert.equal(summary.prompt.includes(rawUid), false)
    assert.equal(summary.prompt.includes('e760'), false)
    assert.ok(summary.prompt.includes('（共 2 项待确认）'))
    assert.ok(summary.prompt.includes('• 方案 A：继续'))

    // Fallback to decisions[] when question.text is empty
    const decisionSummary = summarizeNeedsYouItems(
      [
        {
          uid: 'u-dec',
          number: 70,
          title: '选择部署方式',
          status: 'needs_you',
          lastEventId: 'e800',
          updatedAt: now,
          question: {
            eventId: 'e799',
            decisions: [
              {
                question: '选择哪个选项？',
                replies: [
                  { label: '立刻发布', recommended: true },
                  { label: '暂缓' }
                ]
              }
            ]
          }
        }
      ],
      now
    )
    assert.equal(decisionSummary.count, 1)
    assert.ok(decisionSummary.prompt.includes('选择哪个选项？'))
    assert.ok(decisionSummary.prompt.includes('• 立刻发布（推荐）'))

    // Live BotMonitor refresh test: waiting beats working/thinking/done/idle
    let clock = now
    let homeState = 'settled'
    let workers = [{ id: 'w1', state: 'working' }]
    let needsYouItems: unknown[] = [
      {
        uid: rawUid,
        number: 65,
        title: '确认下一步',
        status: 'needs_you',
        chat: { id: 'chat-65' },
        snoozedUntil: null,
        updatedAt: now,
        lastEventId: 'e760',
        question: { eventId: 'e759', text: '请确认是否继续？' }
      }
    ]
    let failNeedsYouCli = false

    const monitor = new BotMonitor({
      now: () => clock,
      runCli: async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: { bots: [{ id: 'b1', name: '小助手', agent: 'antigravity' }] }
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: 'home-1',
                  title: 'Home',
                  home: true,
                  closed: false,
                  lastActivityAt: clock,
                  lastSaid: null,
                  lastTurn: { state: homeState, at: clock }
                }
              ]
            }
          })
        }
        if (args[0] === 'bot' && args[1] === 'work' && args[2] === 'list') {
          return JSON.stringify({ ok: true, result: { items: workers } })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          assert.equal(args[4], '小助手')
          assert.equal(args[6], 'needs-you')
          if (failNeedsYouCli) throw new Error('temporary cli failure')
          return JSON.stringify({ ok: true, result: { items: needsYouItems } })
        }
        return JSON.stringify({
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'home-1',
                kind: 'chat',
                state: homeState === 'settled' ? 'done' : homeState,
                mainAgentState: homeState === 'settled' ? 'done' : homeState,
                worktreeId: 'folder:ws-home',
                workspace: '小助手',
                updatedAt: clock
              }
            ]
          }
        })
      }
    })

    // 1) Active needs-you beats running sub-worker (working)
    let bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'waiting')
    assert.equal(bots[0].needsConfirmation, true)
    assert.equal(bots[0].needsYouCount, 1)
    assert.equal(bots[0].activeWorkerCount, 1)
    const msg1 = monitor.getUnreadBubbleMessage(bots[0])
    assert.equal(msg1?.kind, 'confirm')
    assert.equal(msg1?.id, `confirm:小助手:${rawUid}:e760`)
    assert.equal(msg1?.sessionId, 'chat-65')
    assert.equal(msg1?.text.includes(rawUid), false)

    // 2) Active needs-you also beats thinking & stays stable across unchanged polls
    clock += 2000
    homeState = 'working'
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'waiting')
    assert.equal(monitor.getUnreadBubbleMessage(bots[0])?.id, msg1?.id)

    // 3) Transient CLI error degrades gracefully without dropping waiting
    clock += 2000
    failNeedsYouCli = true
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'waiting')
    assert.equal(bots[0].needsYouCount, 1)
    failNeedsYouCli = false

    // 4) Updated lastEventId produces a new confirm ID
    clock += 2000
    homeState = 'settled'
    needsYouItems = [
      {
        uid: rawUid,
        number: 65,
        title: '确认下一步',
        status: 'needs_you',
        snoozedUntil: null,
        updatedAt: clock,
        lastEventId: 'e765',
        question: { eventId: 'e764', text: '新问题请确认' }
      }
    ]
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(monitor.getUnreadBubbleMessage(bots[0])?.id, `confirm:小助手:${rawUid}:e765`)

    // 5) Once needsYouCount drops to 0, immediately exits waiting -> working (since worker active)
    clock += 2000
    needsYouItems = []
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].needsYouCount, 0)
    assert.equal(bots[0].needsConfirmation, false)
    assert.equal(bots[0].state, 'working')
    assert.equal(monitor.getUnreadBubbleMessage(bots[0]), null)

    // 6) When workers also finish -> done hold -> idle
    workers = []
    clock += 1000
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'done')
    clock += 5000
    bots = await monitor.refresh({ pinnedBotName: '小助手' })
    assert.equal(bots[0].state, 'idle')
  })

  test('fails softly when CLI errors without discarding previously known bots', async () => {
    let fail = false
    const monitor = new BotMonitor({
      runCli: async () => {
        if (fail) throw new Error('timeout')
        return JSON.stringify({
          ok: true,
          result: { bots: [{ id: 'b1', name: '小助手' }], agents: [] }
        })
      }
    })
    const first = await monitor.refresh()
    assert.equal(first.length, 1)
    fail = true
    const second = await monitor.refresh()
    assert.equal(second.length, 1)
    assert.equal(second[0].name, '小助手')
  })

  test('dismissUnreadReply clears unread reply and focusBotChat invokes documented CLI gracefully', async () => {
    const calls: string[][] = []
    let failOpen = false
    let replyText = '旧消息'
    let clock = 1000
    const monitor = new BotMonitor({
      now: () => clock,
      runCli: async (args) => {
        calls.push(args)
        if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
          if (failOpen) throw new Error('open failed')
          return JSON.stringify({ ok: true })
        }
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ ok: true, result: { bots: [{ id: 'b1', name: '小助手' }] } })
        }
        if (args[0] === 'agent' && args[1] === 'list') {
          return JSON.stringify({ ok: true, result: { agents: [] } })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return JSON.stringify({
            ok: true,
            result: {
              chats: [
                {
                  id: 'chat:home-1',
                  home: true,
                  lastSaid: replyText,
                  lastTurn: { state: 'settled', at: clock }
                }
              ]
            }
          })
        }
        return JSON.stringify({ ok: true, result: { items: [] } })
      }
    })

    // First refresh sets baseline silently.
    await monitor.refresh({ pinnedBotName: '小助手' })
    clock = 5000
    replyText = '新回复需要展示'
    const refreshed = await monitor.refresh({ pinnedBotName: '小助手' })
    const unread = monitor.getUnreadBubbleMessage(refreshed[0])
    assert.ok(unread && unread.kind === 'reply')

    // Wrong message id must not dismiss.
    assert.equal(monitor.dismissUnreadReply('小助手', 'wrong-id'), false)
    assert.ok(monitor.getUnreadBubbleMessage(refreshed[0]))

    // Matching message id clears unread reply permanently.
    assert.equal(monitor.dismissUnreadReply('小助手', unread.id), true)
    assert.equal(monitor.getUnreadBubbleMessage(refreshed[0]), null)

    // focusBotChat calls public `orca bot chats open <id> --bot <name> --focus --json`.
    const ok = await monitor.focusBotChat('小助手', 'chat:home-1')
    assert.equal(ok, true)
    assert.deepEqual(calls[calls.length - 1], [
      'bot',
      'chats',
      'open',
      'chat:home-1',
      '--bot',
      '小助手',
      '--focus',
      '--json'
    ])

    // Empty inputs skip CLI; CLI failure returns false without throwing.
    const countBefore = calls.length
    assert.equal(await monitor.focusBotChat('', 'chat:home-1'), false)
    assert.equal(calls.length, countBefore)
    failOpen = true
    assert.equal(await monitor.focusBotChat('小助手', 'chat:home-1'), false)
  })
})
