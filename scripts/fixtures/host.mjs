import { createHash } from 'node:crypto'
import { startupSource } from '../../dist/dsh-adapter/startup-hint.js'

export const inject = ['tools', 'sessions', 'sessionPersistence', 'llm']

const task = 'fixture'
const draft = {
  objective: 'Continue a synthetic calculation', done: 'Collected the tool evidence', decisions: '', identifiers: '',
  next: 'Find 蓝鲸 in the earlier tool result and add one to its parameter', lessons: '', gaps: 'Read the original tool result',
}
const out = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

function result(messages, id) {
  const message = messages.find(message => message.role === 'tool' && message.toolCallId === id)
  if (!message || message.isError) throw new Error('Fixture tool failed: ' + id + ' ' + JSON.stringify(message?.content))
  return JSON.parse(message.content.map(block => block.text ?? '').join(''))
}

function assertStartupHint(messages) {
  const hints = messages.filter(message => message.source?.kind === startupSource)
  if (hints.length !== 1) throw new Error('The first model request must contain exactly one sourced startup hint')
  const text = hints[0].content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
  if (!text.includes('recall_resume with no taskId')) throw new Error('Startup hint does not name the candidate discovery entry')
  if (text.includes(task) || text.includes('fixture') || text.includes('\\') || text.includes('/')) {
    throw new Error('Startup hint leaked a task name, project name, or path')
  }
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'sessionrecall_fixture_evidence',
    description: 'Emit a synthetic test record',
    parameters: { type: 'object', properties: {} },
    output: out,
    execute: async () => process.env.SESSIONRECALL_FIXTURE_SPILL === '1'
      ? '合成记录\n' + '前'.repeat(14500) + '\n蓝鲸=314159\n' + '尾'.repeat(14500)
      : '合成记录 蓝鲸=314159',
  })
  ctx.on('llm/stream', async function* (request) {
    const phase = process.env.SESSIONRECALL_FIXTURE_PHASE
    const spill = process.env.SESSIONRECALL_FIXTURE_SPILL === '1'
    if (!['A', 'B', 'C'].includes(phase)) throw new Error('Unknown host fixture phase')
    if (!request.tools?.some(tool => tool.name === 'recall_resume')) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'SessionRecall fixture' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const ids = new Set(['candidates', 'resume', 'source', 'save', 'search', 'read', 'handoff'])
    const step = request.messages.filter(message => message.role === 'tool' && ids.has(message.toolCallId)).length
    const get = id => result(request.messages, id)
    let call
    let final
    if (step === 0) {
      if (!request.tools.some(tool => tool.name === 'recall_handoff')) throw new Error('Incomplete model-facing tool catalog')
      assertStartupHint(request.messages)
      call = phase === 'A'
        ? ['recall_resume', {}, 'candidates']
        : ['recall_resume', { taskId: task, includeHotSlice: false }, 'resume']
    } else if (phase === 'A') {
      if (step === 1) {
        const candidates = get('candidates')
        if ('taskDraft' in candidates || !candidates.candidates?.some(candidate => candidate.id === task)) {
          throw new Error('Candidate discovery must list the fixture task without reading a draft')
        }
        call = ['recall_resume', { taskId: task, includeHotSlice: false }, 'resume']
      }
      if (step === 2) call = ['sessionrecall_fixture_evidence', {}, 'source']
      if (step === 3) call = ['recall_save', { requestId: 'save-A', expectedRevisionId: null, draft }, 'save']
      if (step === 4) call = ['recall_search', { query: spill ? '合成记录' : '蓝鲸' }, 'search']
      if (step === 5) {
        const hit = get('search').results.find(hit => hit.type === 'tool/result')
        if (!hit) throw new Error('No synthetic source tool event found')
        call = ['recall_handoff', {
          requestId: 'handoff-A', expectedRevisionId: get('save').revisionId, evidenceIds: [hit.evidenceId],
        }, 'handoff']
      }
      if (step === 6) final = { phase, ...get('handoff') }
    } else if (phase === 'B') {
      if (step === 1) {
        const state = get('resume')
        if (JSON.stringify(state).includes('314159') || !state.lastHandoff) throw new Error('Resume leaked the fixture parameter or lost the handoff')
        const receipt = state.lastHandoff
        if (ctx.sessions.get(receipt.sourceSessionId)) throw new Error('A must remain cold while checking the stored prefix')
        const handle = await ctx.sessionPersistence.open(receipt.sourceSessionId, 'read')
        try {
          const { events } = await handle.read(0, receipt.archivedThroughSeqExclusive)
          if (events.length !== receipt.archivedThroughSeqExclusive) throw new Error('Flush did not materialize the claimed prefix')
          if (spill) {
            const source = events.find(event => event.data?.message?.toolCallId === 'source')
            const preview = JSON.stringify(source)
            if (!preview.includes('Full formatted result stored at:') || preview.includes('蓝鲸=314159')) {
              throw new Error('The test marker was not confined to the external original')
            }
          }
        } finally {
          await handle.close()
        }
        call = ['recall_search', { query: '蓝鲸' }, 'search']
      }
      if (step === 2) {
        const hit = get('search').results.find(hit => hit.type === 'tool/result')
        if (!hit || hit.evidenceId !== get('resume').lastHandoff.evidenceIds[0]) {
          throw new Error('B failed to rediscover the exact original event')
        }
        call = ['recall_read', { evidenceId: hit.evidenceId }, 'read']
      }
      if (step === 3) {
        const pages = [get('read'), ...request.messages.filter(message => message.role === 'tool' &&
          message.toolCallId.startsWith('page-')).map(message => get(message.toolCallId))]
        const page = pages.at(-1)
        if (page.next !== null) {
          call = ['recall_read', { evidenceId: page.evidenceId, offset: page.next }, 'page-' + page.next]
        } else {
          const joined = pages.map(part => part.text).join('')
          if (createHash('sha256').update(joined).digest('hex') !== page.sha256) throw new Error('Evidence digest changed after paging')
          let original = joined
          if (spill) {
            if (page.completeness !== 'external-original' || page.view !== 'original') {
              throw new Error('B received a preview instead of the archived original')
            }
          } else {
            const message = JSON.parse(joined).data.message
            if (message.toolCallId !== 'source') throw new Error('B retrieved a derived result')
            original = message.content.map(block => block.text ?? '').join('')
          }
          const parameter = Number(/蓝鲸=(\d+)/u.exec(original)?.[1])
          if (!Number.isSafeInteger(parameter)) throw new Error('B could not read the original parameter')
          call = ['recall_save', {
            requestId: 'save-B', expectedRevisionId: get('resume').taskDraft.revisionId,
            draft: { ...draft, done: 'Computed ' + (parameter + 1), evidenceIds: [page.evidenceId] },
          }, 'save']
        }
      }
      if (step === 4) {
        call = ['recall_handoff', { requestId: 'handoff-B', expectedRevisionId: get('save').revisionId }, 'handoff']
      }
      if (step === 5) final = { phase, ...get('handoff') }
    } else if (step === 1) {
      const state = get('resume')
      final = { phase, done: state.taskDraft.draft.done, revisionId: state.taskDraft.revisionId,
        parentRevisionId: state.taskDraft.parentRevisionId, sourceSessionId: state.lastHandoff.sourceSessionId }
    }
    if (!call && final === undefined) throw new Error('Unexpected fixture step')
    const block = call
      ? { type: 'tool-call', name: call[0], arguments: JSON.stringify(call[1]), id: call[2] }
      : { type: 'text', text: JSON.stringify(final) }
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } }
  })
}
