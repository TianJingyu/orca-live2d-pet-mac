import { assert, describe, test } from 'orca/testing'
import { BotMonitor, cleanBotReplyForBubble, isSilentBotReply } from './bot-monitor'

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
      '哥哥，[v0.3.0 透明悬浮壳](item:63) **已复核通过**：\n- 运行 `build.sh` 无需额外依赖\n- [详情](https://example.com/a)'
    const cleaned = cleanBotReplyForBubble(raw, 120)
    assert.equal(cleaned, '哥哥，v0.3.0 透明悬浮壳 已复核通过： 运行 build.sh 无需额外依赖 详情')

    const longText = '测试消息'.repeat(40)
    const truncated = cleanBotReplyForBubble(longText, 20)
    assert.equal(truncated.length, 20)
    assert.ok(truncated.endsWith('…'))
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
})
