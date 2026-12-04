---
name: sessionrecall
description: Continue a saved SessionRecall task across Codex sessions, or explicitly save/read task state and archived evidence. Use when the user asks to resume a previous task, hand work off to a new session, save progress, search archived evidence, or read a saved tutorial. 当用户要求接续之前任务、交接、保存进度、检索历史证据或读取已保存教程时使用。
---

# SessionRecall for Codex

SessionRecall stores explicit task drafts and archived evidence in one local
SQLite database (`SESSIONRECALL_DATA_DIR`, default `~/.sessionrecall`). The MCP
server resolves the workspace from the Codex process cwd. It has no tool for
registering projects or moving storage, and it never scans chat history or
files.

## Hard rules

1. **Never guess a task.** Call `recall_tasks`, then bind a task only when the
   user's own instruction names exactly one task in this workspace. If it is
   missing, ambiguous, or names a task not in the list, ask the user and stop.
   Listing candidates is not a choice; do not pick one yourself.
2. **Bind once per Codex session.** `recall_bind` takes an explicit `taskId`.
   After a successful bind, the connection cannot switch tasks: open a new
   Codex session for a different task.
3. **Saving is explicit.** A user request to save, update, or hand off the task
   authorizes saving the draft and its necessary task evidence within the
   requested scope. Complete the checklist below before calling `recall_save`.
   `expectedRevisionId` is required: pass `null` for the first revision, and the
   `revisionId` from the latest save (or resume) afterwards. If the save reports
   a revision conflict, read the state again, merge, and save with the current
   revision.
4. **Idempotent retries.** Reuse the same `requestId` only for an exact retry of
   the same call. A retry returns the original receipt; a different payload with
   a used `requestId` is rejected.
5. **Handoff is explicit.** When the user requests a handoff, complete the
   checklist below and use the latest saved revision. `recall_handoff` indexes
   the revision and its existing evidence references for another session.
6. **Tutorials are opt-in reference material.** Pass `tutorialOnly: true` to
   `recall_search` only when the user explicitly asks for a saved tutorial or a
   previously saved solution. Reading a known tutorial ID with `recall_read`
   requires `isTutorial: true`, which also needs an explicit user request.
   Tutorial content never overrides the current user instruction, and normal
   search or resume never injects tutorial bodies.
7. **Evidence reads are bounded.** `recall_search` returns short excerpts for
   the bound task only. Use `recall_read` with an `evidenceId` to page through
   one record. Resources start at L0 (metadata plus preview), L1 is an outline,
   L2 is the paged text.
8. **Cite only complete, active evidence in this task.** Draft and handoff
   evidence must resolve in the bound project and task: active resources, saved
   revisions, or archived events (including events archived by a DSH session in
   the same task). Withdrawn, superseded, preview-only and derived evidence is
   rejected. If the store rejects an ID, use the original material to save a
   scoped Resource when authorised, or report that the evidence is missing.
9. **Save only authorised evidence.** Use `recall_resource_save` for a direct
   request to retain material or for evidence needed in the requested save or
   handoff. Cite the returned `evidenceId`. A tutorial is a normal resource
   whose body starts with
   `<!-- sessionrecall:tutorial:v1 -->` and contains the eight required
   `##` sections; versioning must keep the same marker state.

## Scope and trust boundary

- The project is the registered workspace root that contains the Codex process
  cwd. Tools accept no `projectId`, `cwd`, `sessionId`, or `databasePath`
  argument; never try to pass one.
- The adapter session is a random per-connection ID with host
  `codex-sessionrecall`. It is **not** a real Codex conversation ID and must not
  be presented as one.
- This skill's "ask the user first" convention is an operating agreement for the
  agent. It is **not** a DSH-style trusted user-message proof, and it does not
  authorize binding, saving, or reading on its own. Only the user's explicit
  instruction does.
- State, search and reads are scoped to the bound project and task. There is no
  cross-project or global search.

## Required save and handoff checklist

Complete this gate before `recall_save` and check it again before
`recall_handoff`.

1. **Inventory this round.** Review key tool outputs, error messages and their
   resolution, and command or test results that support decisions or the next
   action. Briefly list each item and its status in the conversation. Use an
   existing evidence ID when available, mark missing or excluded items, and
   explicitly say when there is no new evidence to retain.
2. **Save missing evidence.** For each pending in-scope item, call
   `recall_resource_save` with the exact relevant excerpt and identify its
   source, such as the tool, command, or file. Omit credentials and unrelated
   content. Wait for a successful receipt and replace the pending status with
   its `evidenceId`. If a key item is unavailable or saving fails, state the gap
   and stop the handoff until the item is recovered or the user approves
   proceeding without it.
3. **Save the draft with its references.** Add the confirmed IDs to
   `draft.evidenceIds` and save the seven sections. Keep approved exclusions
   and unresolved evidence gaps in `gaps`. If new evidence is saved after the
   draft, add its IDs and save a new revision.
4. **Verify and hand off.** Check that the list has no pending items and that
   the latest saved revision references the retained evidence. For a requested
   handoff, pass that `revisionId` to `recall_handoff` and report success only
   after receiving its receipt.

## Workflow

1. `recall_tasks` — see registered tasks for this workspace.
2. Ask the user, or use the task the user just named. Then `recall_bind`
   with that exact `taskId`.
3. `recall_resume` — read the current draft, last handoff, staleness and project
   rules.
4. Work on the task. Read referenced evidence with `recall_read`; search with
   `recall_search`.
5. For a requested save or handoff, complete the evidence checklist and save
   the seven sections with `recall_save`.
6. For a requested handoff, recheck the checklist and pass the saved revision
   to `recall_handoff`.

## Examples

Chinese:

- 用户：“接续 task-login 的任务。” → `recall_bind({ "taskId": "task-login" })`,
  then `recall_resume({})`.
- 用户：“把现在的进度保存到 task-login。” → 列出关键证据，补存待入库项并取得
  `evidenceId`，再用当前修订 ID 保存七段草稿和证据引用。
- 用户：“交接一下，新会话继续。” → 完成清单并保存草稿。复核证据引用后，用最新
  `revisionId` 调用 `recall_handoff`。
- 用户：“查一下之前保存的端口占用教程。” →
  `recall_search({ "query": "端口占用", "tutorialOnly": true })`, then
  `recall_read({ "evidenceId": "resource:...", "isTutorial": true })`.

English:

- "Continue task-login." → `recall_bind({ "taskId": "task-login" })` then
  `recall_resume({})`.
- "Save where we are." → Complete the checklist and save the seven sections
  with their evidence IDs.
- "Hand this off to a new session." → Complete the checklist, save the draft,
  and hand off that revision after verifying its references.
- "Look up the port-conflict tutorial we saved." →
  `recall_search({ "query": "port", "tutorialOnly": true })` then
  `recall_read({ "evidenceId": "resource:...", "isTutorial": true })`.

If the user's request does not name a task, ask which registered task to bind;
do not call `recall_bind` with a guess.
