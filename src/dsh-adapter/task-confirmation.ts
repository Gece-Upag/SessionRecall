/**
 * A user-typing confirmation and a native user-questions selection are the only
 * two ways an unbound Session may claim a task. Nothing here reads task state.
 */
import type { EventRecord } from '../core/model.js'

/** Fixed id echoed by the host so an answer cannot be confused with another question. */
export const confirmationQuestionId = 'session-recall-task-selection'

/** Fixed option labels that can never collide with a task identifier. */
export const newWorkLabel = 'Continue with new work'
export const cancelLabel = 'Cancel (stay unbound)'

/** A native selection menu stays small enough to read; larger projects use the typed command. */
export const maxConfirmationOptions = 6

/** Native entry that the model should try first. */
export const nativeSelection = 'recall_resume({ confirmSelection: true })'

const typedConfirmation = 'Ask the user to reply with exactly one line "resume task <ID>".'
  + ' The forms "confirm task <ID>", "确认任务 <ID>" and "继续任务 <ID>" are also accepted.'
  + ' <ID> must be one of the candidate IDs, then retry recall_resume with that taskId.'
  + ' A single candidate, a tool argument, or prose that merely mentions the command is not confirmation.'

const nativeThenTyped = 'Preferred: call ' + nativeSelection
  + ' so the user picks from one fixed single-choice question; the host asks the user directly when the native user-question service is available.'
  + ' Alternative: ' + typedConfirmation

const instructions = [
  /^确认任务\s+([a-zA-Z0-9][a-zA-Z0-9._-]*)$/u,
  /^继续任务\s+([a-zA-Z0-9][a-zA-Z0-9._-]*)$/u,
  /^confirm task\s+([a-zA-Z0-9][a-zA-Z0-9._-]*)$/iu,
  /^resume task\s+([a-zA-Z0-9][a-zA-Z0-9._-]*)$/iu,
]

/**
 * Parse a complete confirmation instruction. The message must be that
 * instruction alone on one line; quoting, prefixes, and surrounding prose fail.
 */
export function parseTaskConfirmation(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.includes('\n') || trimmed.includes('\r')) return undefined
  for (const pattern of instructions) {
    const match = pattern.exec(trimmed)
    if (match) return match[1]
  }
  return undefined
}

/**
 * Whether this event is a message a human actually typed into this Session.
 * Injected hints, answers from other tools, and inherited or synthetic messages
 * are not.
 */
export function isRealUserMessage(event: EventRecord): boolean {
  if (event.type !== 'user/message') return false
  const data = event.data as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object') return false
  if (data['role'] !== 'user') return false
  const source = data['source'] as Record<string, unknown> | undefined
  return source !== undefined && source !== null && source['kind'] === 'user'
}

/**
 * Exact text of a real user message, or undefined when it is not pure text.
 * A real message carrying an image, an attachment, or no text is not a
 * confirmation and must not fall back to an earlier message.
 */
export function realUserMessageText(event: EventRecord): string | undefined {
  if (!isRealUserMessage(event)) return undefined
  const content = (event.data as Record<string, unknown>)['content']
  if (!Array.isArray(content) || content.length === 0) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') return undefined
    const item = block as Record<string, unknown>
    if (item['type'] !== 'text' || typeof item['text'] !== 'string') return undefined
    parts.push(item['text'])
  }
  return parts.join('')
}

/**
 * Return the confirmed task ID from the last real user message of the turn that
 * is still open at `boundary` (the seq of this tool call), or undefined.
 * Inherited history, closed turns, injected hints, tool output, and prose never
 * confirm; the newest real user message decides, even when it is unusable.
 */
export function openTurnConfirmation(
  events: readonly EventRecord[], inheritedEventCount: number, boundary: number,
): string | undefined {
  if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0
    || inheritedEventCount > events.length) return undefined
  for (const [seq, event] of events.entries()) {
    if (event.seq !== seq) return undefined
  }
  if (!Number.isSafeInteger(boundary) || boundary < 0 || boundary >= events.length) return undefined
  let openTurnStart = -1
  for (let seq = inheritedEventCount; seq <= boundary; seq++) {
    const type = events[seq].type
    if (type === 'turn/start') openTurnStart = seq
    else if (type === 'turn/end' && openTurnStart >= 0) openTurnStart = -1
  }
  if (openTurnStart < 0) return undefined
  let newest: EventRecord | undefined
  for (let seq = openTurnStart + 1; seq <= boundary; seq++) {
    const event = events[seq]
    if (isRealUserMessage(event)) newest = event
  }
  if (newest === undefined) return undefined
  const text = realUserMessageText(newest)
  return text === undefined ? undefined : parseTaskConfirmation(text)
}

export interface CandidateTask {
  id: string
  current_revision: string | null
}

/**
 * Structured refusal that carries candidate metadata but never a draft, evidence,
 * or binding. Only a plain typed-instruction refusal advertises the native entry:
 * a missing service, an overcrowded candidate list, or a declined choice must not
 * send the model back into the same question loop.
 */
export function confirmationRequired(projectId: string, candidates: readonly CandidateTask[], reason: string) {
  const native = reason === 'confirmation-required'
  return {
    projectId,
    candidates: candidates.map(candidate => ({ id: candidate.id, current_revision: candidate.current_revision })),
    confirmationRequired: true,
    bound: false,
    reason,
    ...(native ? { nativeSelection } : {}),
    howToConfirm: native ? nativeThenTyped : typedConfirmation,
    ...(reason === 'selection-declined'
      ? { note: 'The user declined, so this Session stays unbound and no draft or evidence was read. Do not open the selection again unless the user asks to resume.' }
      : {}),
  }
}