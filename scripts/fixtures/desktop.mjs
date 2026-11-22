import { writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

export const inject = ['tools', 'agents', 'sessions', 'sessionQuery']

async function runPhase(ctx, phase) {
  const cwd = process.env.SESSIONRECALL_DESKTOP_WORKSPACE
  process.env.SESSIONRECALL_FIXTURE_PHASE = phase
  const handle = await ctx.agents.create({
    sessionId: 'session-' + randomUUID(),
    meta: { cwd },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  try {
    handle.agent.followup({
      id: randomUUID(), role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'resume task fixture' }],
    })
    await handle.agent.whenIdle()
    const observation = await ctx.sessionQuery.observeSession(handle.agent.session.id, { projectionMode: 'none' })
    try {
      const terminal = observation.events.findLast(event => event.type === 'turn/end')
      if (terminal?.data.reason.kind !== 'completed') {
        throw new Error('Desktop phase ' + phase + ' failed: ' + JSON.stringify(terminal?.data.reason))
      }
      const response = observation.events.findLast(event => event.type === 'assistant/message')
      const text = response.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      return { sessionId: handle.agent.session.id, ...JSON.parse(text) }
    } finally {
      observation[Symbol.dispose]()
    }
  } finally {
    await handle.dispose()
  }
}

async function verifyContinuity(ctx) {
  const a = await runPhase(ctx, 'A')
  const b = await runPhase(ctx, 'B')
  const c = await runPhase(ctx, 'C')
  if (c.parentRevisionId !== a.revisionId || c.revisionId !== b.revisionId ||
      a.evidenceIds[0] !== b.evidenceIds[0] || a.sessionId === b.sessionId || b.sessionId === c.sessionId) {
    throw new Error('Desktop continuity did not preserve the revision chain or source evidence')
  }
  return {
    source: a.sessionId, recipient: b.sessionId, verificationSession: c.sessionId, done: c.done,
    revisionId: c.revisionId, exactEvidenceId: a.evidenceIds[0],
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const interval = setInterval(async () => {
      const tools = ctx.tools.definitions()
      const status = tools.find(tool => tool.name === 'recall_status')
      if (!status) return
      clearInterval(interval)
      try {
        const result = JSON.parse(await status.execute({}, { signal: new AbortController().signal }))
        await ctx.get('loader')?.await()
        const continuity = await verifyContinuity(ctx)
        writeFileSync(process.env.SESSIONRECALL_DESKTOP_RESULT, JSON.stringify({
          ...result, executable: process.execPath, profile: process.env.DSH_PROFILE,
          tools: tools.filter(tool => tool.name.startsWith('recall_')).map(tool => tool.name).sort(),
          continuity,
        }))
      } catch (error) {
        writeFileSync(process.env.SESSIONRECALL_DESKTOP_RESULT, JSON.stringify({ error: error.stack ?? String(error) }))
      }
    }, 250)
    return () => clearInterval(interval)
  })
}
