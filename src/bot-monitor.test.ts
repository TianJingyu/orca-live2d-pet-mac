import { assert, describe, test } from 'orca/testing'
import { BotMonitor, cleanBotReplyForBubble } from './bot-monitor'

describe('BotMonitor reply cleaning and live state tracking', () => {
  test('strips markdown links, emphasis, code ticks, and truncates cleanly', () => {
    const raw =
      '哥哥，[v0.3.0 透明悬浮壳](item:63) **已复核通过**：\n- 运行 `build.sh` 无需额外依赖\n- [详情](https://example.com/a)'
    const cleaned = cleanBotReplyForBubble(raw, 120)
    assert.equal(cleaned, '哥哥，v0.3.0 透明悬浮壳 已复核通过： 运行 build.sh 无需额外依赖 详情')

    const longText = '测试消息'.repeat(40)
    const truncated = cleanBotReplyForBubble(longText, 20)
    assert.equal(truncated.length, 20)
    assert.ok(truncated.endsWith('…'))
  })

  test('matches local bots with agents, detects confirmation, and builds reply/confirm bubbles', async () => {
    const monitor = new BotMonitor({
      runCli: async (args) => {
        if (args[0] === 'bot') {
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

    const confirmMsg = BotMonitor.buildBubbleMessage(bots[0])
    assert.equal(confirmMsg?.kind, 'confirm')
    assert.equal(confirmMsg?.requiresAttention, true)
    assert.ok(confirmMsg?.text.includes('小助手'))

    // Clear permission flag -> reply bubble should surface cleaned assistant message.
    const bots2 = await monitor.refresh(new Set())
    const assistant = bots2.find((b) => b.name === '小助手')!
    assert.equal(assistant.needsConfirmation, false)
    assert.equal(assistant.state, 'done')
    assert.equal(assistant.lastReply, '哥哥，构建已完成：报告。')
    const replyMsg = BotMonitor.buildBubbleMessage(assistant)
    assert.equal(replyMsg?.kind, 'reply')
    assert.equal(replyMsg?.requiresAttention, false)
    assert.equal(replyMsg?.text, '哥哥，构建已完成：报告。')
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
