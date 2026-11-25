/**
 * Tutorial resources are ordinary Resources whose first physical line is the
 * exact marker below. The marker is the only type discriminator: a plain
 * Markdown resource that merely mentions it is not a tutorial.
 */
export const tutorialMarker = '<!-- sessionrecall:tutorial:v1 -->'

export const tutorialKinds = ['工具问题', '用户习惯', '项目流程'] as const

export const tutorialSections = [
  '类型', '适用范围', '关键词', '何时使用', '操作步骤', '验证方式', '例外或停止条件', '来源',
] as const

/** True only when the first physical line is exactly the marker (LF or CRLF). */
export function isTutorial(body: string): boolean {
  return body === tutorialMarker
    || body.startsWith(tutorialMarker + '\n')
    || body.startsWith(tutorialMarker + '\r\n')
}

/**
 * SQL predicate matching the same first line as `isTutorial`, for a resource
 * table alias. Binds five parameters in order.
 */
export function tutorialPredicate(column: string): { sql: string; parameters: (string | number)[] } {
  const lf = tutorialMarker + '\n'
  const crlf = tutorialMarker + '\r\n'
  return {
    sql: `(${column}=? OR substr(${column},1,?)=? OR substr(${column},1,?)=?)`,
    parameters: [tutorialMarker, lf.length, lf, crlf.length, crlf],
  }
}

/**
 * Small linear validator for marked bodies only. It never rewrites the text and
 * never rejects an unmarked resource.
 */
export function validateTutorialBody(body: string): void {
  if (!isTutorial(body)) return
  const lines = body.split(/\r?\n/u)
  const sections = new Map<string, string[]>()
  let current: string | undefined
  let fence: string | undefined
  for (const line of lines.slice(1)) {
    // Only a same-symbol run with nothing but whitespace after it closes a
    // fence; an info string like ```js or 示例 text must not close it.
    const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)
    if (fence !== undefined) {
      if (closing !== null && closing[1][0] === fence[0] && closing[1].length >= fence.length) fence = undefined
      if (current !== undefined) sections.get(current)!.push(line)
      continue
    }
    if (opening !== null) {
      fence = opening[1]
      if (current !== undefined) sections.get(current)!.push(line)
      continue
    }
    const heading = /^##[ \t]+(.+?)[ \t]*$/u.exec(line)
    if (heading !== null) {
      const name = heading[1]
      if (sections.has(name)) throw new Error(`Tutorial Markdown repeats the "## ${name}" section`)
      sections.set(name, [])
      current = name
      continue
    }
    if (current !== undefined) sections.get(current)!.push(line)
  }
  for (const name of tutorialSections) {
    const content = sections.get(name)
    if (content === undefined) throw new Error(`Tutorial Markdown requires a "## ${name}" section`)
    if (content.join('\n').trim() === '') {
      throw new Error(`Tutorial Markdown requires non-empty text under "## ${name}"`)
    }
  }
  const kind = sections.get('类型')!.map(line => line.trim()).filter(line => line !== '')
  if (kind.length !== 1 || !(tutorialKinds as readonly string[]).includes(kind[0])) {
    throw new Error(
      'Tutorial Markdown requires "## 类型" to be exactly one line: 工具问题, 用户习惯, or 项目流程')
  }
}
