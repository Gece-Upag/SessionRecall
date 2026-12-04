import { randomUUID } from 'node:crypto'

/** Source tag carried by the one-time first-request hint. */
export const startupSource = 'session-recall-startup'

/** Short guidance that never contains project/task names, paths, drafts, or history. */
export const startupHint = [
  'SessionRecall: this workspace is registered.',
  'If the user is continuing earlier work, call recall_resume with no taskId and no confirmSelection to list candidate tasks in an unbound session.',
  'The first binding requires the user\'s own confirmation: call recall_resume with confirmSelection true and omit taskId to show a fixed single-choice question,'
    + ' or ask the user to send exactly "resume task <ID>" (also "confirm task <ID>", "确认任务 <ID>", "继续任务 <ID>").',
  'A single candidate, a tool argument, or prose that merely mentions the command is not confirmation; never claim the user confirmed.',
  'If this is new work, proceed normally. If the user wants to continue earlier work but the match is unclear, do not bind or read a draft; ask which task first.',
].join(' ')

/** Build the sourced user message queued through agent.inject without waking the model. */
export function startupMessage() {
  return {
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text: startupHint }],
    source: { kind: startupSource },
  }
}
