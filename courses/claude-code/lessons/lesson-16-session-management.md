# Lesson 16: Session Management — Persistence, Resume, and History

**Module IV: User Experience & Interface**
**Core Question:** How do you make AI conversations persistent, resumable, and searchable?

---

## 1. OPENING HOOK

Close your terminal. Reboot your machine. Come back tomorrow. Your conversation is still there, exactly where you left it — every tool call, every file edit, every thought the model expressed. You type `claude --resume` and within seconds you are mid-conversation again, the model aware of everything it did before, your git worktree still isolated, your file history intact. This is not magic. It is the result of one of the most intricate engineering subsystems in the entire Claude Code codebase: session management.

The challenge is deceptive. "Just save the conversation and reload it" sounds straightforward until you consider the edge cases: What if the process crashed mid-write? What if the session file is 200 megabytes? What if the user wants to resume on a different machine? What if multiple concurrent sessions are running in the same project directory? What if the conversation was happening on claude.ai and the user wants to continue it locally? Each of these scenarios has broken session management systems in other tools. Claude Code handles all of them, and understanding how reveals a masterclass in persistence engineering.

Session management in Claude Code is not a single module — it is a constellation of interlocking systems spread across roughly 20 files. There is the prompt history system (what you typed), the transcript persistence system (what happened), the conversation recovery system (how to resume), the bridge system (connecting to claude.ai), the teleport system (migrating between machines), and the worktree isolation system (giving each session its own git branch). Each solves a distinct problem, but they share a common architectural philosophy: append-only writes, fail-safe reads, and lazy materialization.

---

## 2. CONCEPTUAL FOUNDATION

### The Dual Nature of Session State

A session in Claude Code actually consists of two fundamentally different kinds of state. The first is the **prompt history** — the raw text the user typed into the input box, stored in a global `history.jsonl` file shared across all projects. This is what the Up-arrow key and Ctrl+R recall. It is lightweight, per-project-scoped, and capped at 100 entries. The second is the **conversation transcript** — the full JSONL record of every message, tool call, metadata entry, and system event that occurred during a session. This is what `--resume` reconstructs. Transcripts live in per-project directories under `~/.claude/projects/`, with each session getting its own UUID-named `.jsonl` file. Understanding that these are separate systems, with different storage strategies and different consistency requirements, is essential to understanding the architecture.

### Append-Only as Architectural Principle

The transcript file format is JSONL — one JSON object per line, appended sequentially. This is not an accident. Append-only formats have three critical properties for session persistence. First, they are **crash-safe**: if the process dies mid-write, at worst you lose the last partial line; every complete line before it is intact. Second, they are **concurrent-writer-friendly**: multiple processes can append to the same file without coordination (though Claude Code uses file locking for the history file where deduplication matters). Third, they are **streaming-compatible**: you can start reading a session file before it is finished being written, which matters for progressive loading during `--resume`.

The cost of append-only is that the file contains everything — metadata entries, compaction markers, tombstoned messages, worktree state snapshots — interleaved with the actual conversation. Loading a session is therefore not a simple "read all lines and deserialize." It requires chain reconstruction, orphan filtering, legacy migration, and content replacement resolution. The `loadTranscriptFile` function is one of the most complex functions in the codebase precisely because it must handle every variant of data that could appear in a file written by any version of Claude Code, ever.

### The Session Lifecycle

A session moves through five phases: **creation** (a UUID is generated, but no file is written until the first real message), **active** (messages are being appended via a batched write queue), **suspended** (the process exits, metadata is re-appended to the file tail for fast discovery), **resumed** (the transcript is loaded, filtered, deserialized, and the conversation chain is reconstructed), and **exported** (for teleport, bridge, or sharing). Each phase has its own concerns and its own code paths. The creation phase uses lazy materialization — the session file does not exist on disk until a user or assistant message arrives — to avoid cluttering the projects directory with empty sessions from IDE warmups or accidental invocations. The suspension phase re-appends all cached metadata (title, tag, agent name, last prompt) to the end of the file so that the resume picker can extract them from a fast tail read without parsing the entire transcript.

### Why 65KB?

A recurring constant throughout the codebase is `LITE_READ_BUF_SIZE = 65536`. This is the size of the head and tail buffers used for "lite" session metadata reads. When the `--resume` picker needs to display a list of 50+ sessions with their titles, summaries, branches, and tags, it cannot afford to parse each multi-megabyte JSONL file in full. Instead, it reads the first 64KB (to extract the first user prompt and creation timestamp) and the last 64KB (to extract the most recent title, tag, and summary). This is why metadata is re-appended at session exit — if a user renamed their session with `/rename` but then exchanged 100 more messages, the rename entry would be pushed outside the tail window and invisible to the picker. The re-append at cleanup ensures it stays discoverable.

### The ParentUUID Chain

Messages in a transcript are linked by a `parentUuid` chain — each message points to the UUID of the message it follows. This is not just bookkeeping; it is the mechanism that makes conversation reconstruction deterministic. When a session is resumed, `buildConversationChain` walks the parentUuid links from the most recent message backwards, collecting the linear chain of conversation. This handles forks (from subagents), orphaned messages (from crashed streaming attempts), and compaction boundaries (where old messages were summarized) correctly, because only messages reachable from the chain tip are included. Side-chain messages (from parallel agent executions) are excluded by checking `isSidechain`. Progress messages are excluded by `isTranscriptMessage`. The chain is the spine of the conversation.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 Prompt History: The `history.ts` Module

The prompt history system is simpler than the transcript system but has its own subtleties. Every user input is logged to `~/.claude/history.jsonl` as a `LogEntry`:

```typescript
// history.ts:219-225
type LogEntry = {
  display: string
  pastedContents: Record<number, StoredPastedContent>
  timestamp: number
  project: string
  sessionId?: string
}
```

The `display` field is what the user typed (with paste references like `[Pasted text #1 +10 lines]` replacing large pasted content). The `pastedContents` map stores the actual pasted data — either inline for small pastes (under 1024 characters) or as a hash reference to a separate paste store for large ones. This two-tier storage prevents the history file from bloating when users paste large files:

```typescript
// history.ts:370-395
if (content.content.length <= MAX_PASTED_CONTENT_LENGTH) {
  storedPastedContents[Number(id)] = {
    id: content.id,
    type: content.type,
    content: content.content,
    // ...
  }
} else {
  const hash = hashPastedText(content.content)
  storedPastedContents[Number(id)] = {
    id: content.id,
    type: content.type,
    contentHash: hash,
    // ...
  }
  void storePastedText(hash, content.content)
}
```

Reading history uses an async generator that yields entries in reverse chronological order, reading the file from the end using `readLinesReverse`. The `getHistory` function prioritizes entries from the current session so that concurrent sessions do not interleave each other's Up-arrow history:

```typescript
// history.ts:190-217
export async function* getHistory(): AsyncGenerator<HistoryEntry> {
  const currentProject = getProjectRoot()
  const currentSession = getSessionId()
  const otherSessionEntries: LogEntry[] = []
  let yielded = 0

  for await (const entry of makeLogEntryReader()) {
    if (!entry || typeof entry.project !== 'string') continue
    if (entry.project !== currentProject) continue

    if (entry.sessionId === currentSession) {
      yield await logEntryToHistoryEntry(entry)
      yielded++
    } else {
      otherSessionEntries.push(entry)
    }
    if (yielded + otherSessionEntries.length >= MAX_HISTORY_ITEMS) break
  }

  for (const entry of otherSessionEntries) {
    if (yielded >= MAX_HISTORY_ITEMS) return
    yield await logEntryToHistoryEntry(entry)
    yielded++
  }
}
```

This is a clever two-pass approach that stays within the same `MAX_HISTORY_ITEMS` window but reorders entries so that the current session's history comes first. The user presses Up and gets their own recent commands, not commands from a background agent running in a different terminal.

### 3.2 Transcript Persistence: The `Project` Class

The heart of transcript persistence is the `Project` class in `sessionStorage.ts`. It manages a write queue, a flush timer, and metadata caches for the current session. The key design decisions:

**Lazy materialization.** The session file is not created until a user or assistant message arrives. Before that, entries are buffered in `pendingEntries`:

```typescript
// sessionStorage.ts:976-991
private async materializeSessionFile(): Promise<void> {
  if (this.shouldSkipPersistence()) return
  this.ensureCurrentSessionFile()
  this.reAppendSessionMetadata()
  if (this.pendingEntries.length > 0) {
    const buffered = this.pendingEntries
    this.pendingEntries = []
    for (const entry of buffered) {
      await this.appendEntry(entry)
    }
  }
}
```

**Batched writes.** Individual `appendEntry` calls do not write directly to disk. Instead, they are enqueued into a per-file write queue and drained every 100ms (or 10ms for remote ingress). The drain concatenates all pending entries into a single `appendFile` call, amortizing the syscall overhead:

```typescript
// sessionStorage.ts:606-616
private enqueueWrite(filePath: string, entry: Entry): Promise<void> {
  return new Promise<void>(resolve => {
    let queue = this.writeQueues.get(filePath)
    if (!queue) {
      queue = []
      this.writeQueues.set(filePath, queue)
    }
    queue.push({ entry, resolve })
    this.scheduleDrain()
  })
}
```

The `MAX_CHUNK_BYTES` limit of 100MB prevents a single drain from accumulating unbounded memory if an enormous number of entries queue up (which can happen during context compaction).

**Message chain stamping.** When `insertMessageChain` writes messages, it stamps each with the current `sessionId`, `cwd`, `version`, `gitBranch`, and `userType`. The comment explains why these fields must come *after* the spread operator on forked/resumed messages — otherwise, stale session IDs from the source session would persist, breaking content-replacement lookups:

```typescript
// sessionStorage.ts:1049-1062
// Session-stamp fields MUST come after the spread. On --fork-session
// and --resume, messages arrive as SerializedMessage (carries source
// sessionId/cwd/etc.)...
userType: getUserType(),
entrypoint: getEntrypoint(),
cwd: getCwd(),
sessionId,
version: VERSION,
gitBranch,
slug,
```

### 3.3 Session Discovery: The Lite Read Strategy

The `listSessionsImpl.ts` module implements a two-phase discovery strategy for the `--resume` picker. Phase one is **candidate discovery** — a `readdir` plus `stat` for each `.jsonl` file, extracting only the UUID and modification time. This is one syscall per file and produces a sorted candidate list:

```typescript
// listSessionsImpl.ts:169-198
export async function listCandidates(
  projectDir: string,
  doStat: boolean,
  projectPath?: string,
): Promise<Candidate[]> {
  let names: string[]
  try {
    names = await readdir(projectDir)
  } catch {
    return []
  }
  const results = await Promise.all(
    names.map(async (name): Promise<Candidate | null> => {
      if (!name.endsWith('.jsonl')) return null
      const sessionId = validateUuid(name.slice(0, -6))
      if (!sessionId) return null
      const filePath = join(projectDir, name)
      if (!doStat) return { sessionId, filePath, mtime: 0, projectPath }
      try {
        const s = await stat(filePath)
        return { sessionId, filePath, mtime: s.mtime.getTime(), projectPath }
      } catch { return null }
    }),
  )
  return results.filter((c): c is Candidate => c !== null)
}
```

Phase two is **enrichment** — reading the head and tail 64KB of each candidate to extract title, first prompt, branch, tag, and summary via regex-based field extraction (no full JSON parsing):

```typescript
// sessionStoragePortable.ts:53-76
export function extractJsonStringField(
  text: string,
  key: string,
): string | undefined {
  const patterns = [`"${key}":"`, `"${key}": "`]
  for (const pattern of patterns) {
    const idx = text.indexOf(pattern)
    if (idx < 0) continue
    const valueStart = idx + pattern.length
    let i = valueStart
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue }
      if (text[i] === '"') {
        return unescapeJsonString(text.slice(valueStart, i))
      }
      i++
    }
  }
  return undefined
}
```

This hand-rolled parser is intentionally primitive. It avoids `JSON.parse` because the 64KB buffer may contain truncated lines (the read does not align to line boundaries). A full parser would throw on a partial JSON object; this string-scan approach extracts what it can and returns `undefined` for the rest. The trade-off — it cannot handle nested objects or array values — is acceptable because the fields it targets (titles, branches, tags) are always simple strings.

### 3.4 Conversation Recovery: Deserializing for Resume

When a user selects a session to resume, `loadConversationForResume` in `conversationRecovery.ts` orchestrates the reconstruction. The core work happens in `deserializeMessagesWithInterruptDetection`:

```typescript
// conversationRecovery.ts:164-252
export function deserializeMessagesWithInterruptDetection(
  serializedMessages: Message[],
): DeserializeResult {
  // 1. Migrate legacy attachment types
  const migratedMessages = serializedMessages.map(migrateLegacyAttachmentTypes)

  // 2. Strip invalid permission modes from different builds
  for (const msg of migratedMessages) {
    if (msg.type === 'user' && msg.permissionMode !== undefined
        && !validModes.has(msg.permissionMode)) {
      msg.permissionMode = undefined
    }
  }

  // 3. Filter unresolved tool uses (crashed mid-execution)
  const filteredToolUses = filterUnresolvedToolUses(migratedMessages)

  // 4. Filter orphaned thinking-only messages (streaming artifacts)
  const filteredThinking = filterOrphanedThinkingOnlyMessages(filteredToolUses)

  // 5. Filter whitespace-only assistant messages (cancel mid-stream)
  const filteredMessages = filterWhitespaceOnlyAssistantMessages(filteredThinking)

  // 6. Detect interruption state
  const internalState = detectTurnInterruption(filteredMessages)

  // 7. Handle interrupted turns by appending synthetic continuation
  if (internalState.kind === 'interrupted_turn') {
    filteredMessages.push(normalizeMessages([
      createUserMessage({ content: 'Continue from where you left off.', isMeta: true })
    ])[0])
  }

  // 8. Append synthetic assistant sentinel after trailing user message
  // ...
}
```

This pipeline is a defensive filter chain. Each step removes a category of invalid state that can occur when a session was interrupted: unresolved tool uses (the model asked to run a tool but the result was never recorded), orphaned thinking blocks (streaming yielded a thinking-only message before the real content), whitespace-only assistant messages (the model emitted `\n\n` before thinking and the user cancelled). The ordering matters — each filter assumes the previous one has already cleaned its class of problems.

The interruption detection is particularly nuanced. If the last meaningful message is from the user (meaning the model never responded), the system injects a synthetic "Continue from where you left off" message so the model automatically picks up. This is what makes `--resume` after a crash feel seamless.

### 3.5 The Bridge System: Connecting to claude.ai

The bridge is the most architecturally complex subsystem in session management. It connects a local Claude Code CLI instance to a claude.ai web interface, allowing users to start a conversation in the browser and have it execute tools on their local machine.

The bridge operates as a persistent polling loop. `runBridgeLoop` in `bridgeMain.ts` registers an "environment" with the server (representing this machine + directory), then polls for "work items" — sessions that the web interface has created:

```typescript
// bridgeMain.ts:141-194
export async function runBridgeLoop(
  config: BridgeConfig,
  environmentId: string,
  environmentSecret: string,
  api: BridgeApiClient,
  spawner: SessionSpawner,
  logger: BridgeLogger,
  signal: AbortSignal,
  backoffConfig: BackoffConfig = DEFAULT_BACKOFF,
  // ...
): Promise<void> {
  const activeSessions = new Map<string, SessionHandle>()
  const sessionStartTimes = new Map<string, number>()
  const sessionWorkIds = new Map<string, string>()
  const sessionWorktrees = new Map<string, { worktreePath: string; ... }>()
  const timedOutSessions = new Set<string>()
  // ...
}
```

When a work item arrives, the bridge spawns a child Claude Code process via `SessionSpawner`. Each session can run in one of three modes defined in `types.ts`:

```typescript
// types.ts:68-69
export type SpawnMode = 'single-session' | 'worktree' | 'same-dir'
```

- **single-session**: One session in the current directory; bridge tears down when it ends.
- **worktree**: Each session gets an isolated git worktree (the default for multi-session).
- **same-dir**: All sessions share the same working directory (can stomp each other).

The bridge authenticates using OAuth tokens and communicates session state via a `WorkSecret` structure that encapsulates the session ingress token, API base URL, git sources, and MCP configuration:

```typescript
// types.ts:33-51
export type WorkSecret = {
  version: number
  session_ingress_token: string
  api_base_url: string
  sources: Array<{ type: string; git_info?: { ... } }>
  auth: Array<{ type: string; token: string }>
  claude_code_args?: Record<string, string> | null
  mcp_config?: unknown | null
  environment_variables?: Record<string, string> | null
  use_code_sessions?: boolean
}
```

The `SessionRunner` in `sessionRunner.ts` monitors the child process via stdout line parsing, extracting tool activity summaries that are reported back to the web interface so users see "Reading src/foo.ts" or "Running npm test" in real time:

```typescript
// sessionRunner.ts:70-88
const TOOL_VERBS: Record<string, string> = {
  Read: 'Reading',
  Write: 'Writing',
  Edit: 'Editing',
  Bash: 'Running',
  Glob: 'Searching',
  Grep: 'Searching',
  WebFetch: 'Fetching',
  // ...
}
```

### 3.6 Teleport: Session Migration Between Machines

Teleport allows users to move a session from their local machine to Anthropic's cloud (or a BYOC environment) and back. The `teleport/api.ts` module handles the network layer with automatic retry and exponential backoff:

```typescript
// teleport/api.ts:16-17
const TELEPORT_RETRY_DELAYS = [2000, 4000, 8000, 16000]
const MAX_TELEPORT_RETRIES = TELEPORT_RETRY_DELAYS.length
```

The teleport flow involves three conceptual steps:

1. **Environment selection** (`teleport/environments.ts`): Fetch available environments (cloud, BYOC, or bridge) and let the user choose where to send the session.

2. **Git bundle creation** (`teleport/gitBundle.ts`): Package the current repository state — including uncommitted changes — into a git bundle that the remote environment can unpack. The bundler uses a tiered fallback: first tries `--all` (full history), then `HEAD`-only if too large, then a squashed single-commit snapshot as a last resort:

```typescript
// teleport/gitBundle.ts:49-52
// Bundle --all -> HEAD -> squashed-root. HEAD drops side branches/tags
// but keeps full current-branch history. Squashed-root is a single
// parentless commit of HEAD's tree — no history, just the snapshot.
```

3. **Session creation** (`bridge/createSession.ts`): Post the conversation history and git context to the Sessions API, which provisions a sandbox and replays the events.

The `SessionContext` type captures everything the remote environment needs to reconstruct the working state:

```typescript
// teleport/api.ts:114-125
export type SessionContext = {
  sources: SessionContextSource[]
  cwd: string
  outcomes: Outcome[] | null
  custom_system_prompt: string | null
  append_system_prompt: string | null
  model: string | null
  seed_bundle_file_id?: string
  github_pr?: { owner: string; repo: string; number: number }
  reuse_outcome_branches?: boolean
}
```

### 3.7 Worktree Isolation: One Session, One Branch

The worktree system gives each session its own git worktree — an independent working directory with its own branch, sharing the same object store as the main repository. This prevents concurrent sessions from stomping on each other's file edits.

Worktree creation in `worktree.ts` involves careful validation, directory symlinks (to avoid duplicating `node_modules`), and hook integration:

```typescript
// worktree.ts:140-154
export type WorktreeSession = {
  originalCwd: string
  worktreePath: string
  worktreeName: string
  worktreeBranch?: string
  originalBranch?: string
  originalHeadCommit?: string
  sessionId: string
  tmuxSessionName?: string
  hookBased?: boolean
  creationDurationMs?: number
  usedSparsePaths?: boolean
}
```

The slug validation is meticulous — it prevents path traversal, rejects `..` segments, and limits length to 64 characters because the slug becomes part of a filesystem path:

```typescript
// worktree.ts:66-87
export function validateWorktreeSlug(slug: string): void {
  if (slug.length > MAX_WORKTREE_SLUG_LENGTH) {
    throw new Error(`Invalid worktree name: must be ${MAX_WORKTREE_SLUG_LENGTH} characters or fewer`)
  }
  for (const segment of slug.split('/')) {
    if (segment === '.' || segment === '..') {
      throw new Error(`Invalid worktree name "${slug}": must not contain "." or ".." path segments`)
    }
    if (!VALID_WORKTREE_SLUG_SEGMENT.test(segment)) {
      throw new Error(`Invalid worktree name "${slug}": each segment must be non-empty...`)
    }
  }
}
```

When a session with a worktree is resumed, the system restores the worktree session state and verifies the directory still exists. The `PersistedWorktreeSession` entry in the transcript file records enough to reconstruct the worktree context without re-running `git worktree add`. A tri-state representation in the `Project` class (`undefined` = never touched, `null` = exited worktree, object = currently in worktree) ensures that resume correctly distinguishes sessions that are in a worktree from those that have returned.

### 3.8 Cross-Project Resume and Agentic Search

The `crossProjectResume.ts` module handles the case where a user tries to resume a session from a different project directory. For sessions in the same git repository (different worktrees), the resume can proceed directly. For different repositories, the system generates a `cd` command and copies it to the clipboard:

```typescript
// crossProjectResume.ts:30-75
export function checkCrossProjectResume(
  log: LogOption,
  showAllProjects: boolean,
  worktreePaths: string[],
): CrossProjectResumeResult {
  // ...
  const isSameRepo = worktreePaths.some(
    wt => log.projectPath === wt || log.projectPath!.startsWith(wt + sep),
  )
  if (isSameRepo) {
    return { isCrossProject: true, isSameRepoWorktree: true, projectPath: log.projectPath }
  }
  // Different repo - generate cd command
  const command = `cd ${quote([log.projectPath])} && claude --resume ${sessionId}`
  return { isCrossProject: true, isSameRepoWorktree: false, command, projectPath: log.projectPath }
}
```

For finding sessions by content rather than recency, `agenticSessionSearch.ts` implements an LLM-powered search. It extracts truncated transcripts from up to 100 sessions, sends them along with the search query to a small fast model, and asks it to identify relevant sessions by index. The system prompt instructs the model to be "VERY inclusive" — better to return too many results than to miss something. Tags receive highest priority, followed by titles, branches, and transcript content.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Append-Only Log (Event Sourcing Lite)

The JSONL transcript is a simplified event-sourcing log. Every state change is recorded as an immutable append. Current state is reconstructed by replaying the log. This gives crash safety, auditability, and the ability to fork conversations by copying the file.

### Pattern 2: Head-Tail Metadata Windows

Instead of indexing metadata in a separate structure, metadata is embedded in the log and extracted via fixed-size head and tail reads. The tail window is kept fresh by re-appending metadata at session exit. This eliminates the need for a separate index file and its associated consistency problems.

### Pattern 3: Lazy Materialization

Session files are not created until meaningful content arrives. The `pendingEntries` buffer absorbs metadata-only writes (IDE warmup, hook registration) that would otherwise create ghost sessions. This is the Lazy Initialization pattern applied to persistent storage.

### Pattern 4: Defensive Deserialization Pipeline

Resume does not trust the transcript. It passes messages through a chain of filters — legacy migration, permission mode validation, unresolved tool use removal, orphaned thinking cleanup, whitespace filtering — before reconstructing the conversation. Each filter is independent and composable.

### Pattern 5: Two-Phase Discovery (Stat Then Read)

Session listing separates the cheap operation (stat for modification time) from the expensive operation (reading file content). Only the top N candidates by recency are enriched with content reads. This O(n) stat pass plus O(k) read pass is dramatically faster than an O(n) full-read pass when there are hundreds of session files.

### Pattern 6: Content-Addressed Paste Storage

Large pasted content is stored by hash in a separate paste store, with only the hash reference in the history entry. This is the same content-addressed storage pattern used by Git. It deduplicates repeated pastes and keeps the history file compact.

### Pattern 7: Synthetic Message Injection

When a session was interrupted mid-turn (the model was still generating), resume injects a synthetic "Continue from where you left off" user message. This converts an ambiguous state (is the conversation complete?) into an unambiguous one (the model should respond) without human intervention.

### Pattern 8: Environment Abstraction (Bridge)

The bridge system abstracts the execution environment behind a polling loop. The web interface creates sessions; the bridge polls for them; the spawner provisions them. The web interface does not need to know whether the bridge is running in a single directory, in worktree mode, or on a remote server. This is the Strategy pattern applied to session provisioning.

### Pattern 9: Tiered Fallback (Git Bundling)

The git bundle creation tries `--all` first, falls back to `HEAD`-only if the bundle exceeds the size limit, and falls back further to a squashed single-commit snapshot. Each tier sacrifices information (side branches, then history) to fit within constraints. This is a graduated degradation pattern common in distributed systems.

### Pattern 10: Chain-Based Conversation Reconstruction

Rather than trusting array order in the JSONL file, conversations are reconstructed by walking the `parentUuid` chain. This makes the system robust against interleaved writes from subagents, duplicated entries from retries, and orphaned messages from crashes. The chain is the canonical conversation; everything else is noise.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Separate the Write Path from the Read Path

The write path (batched, async, enqueued) and the read path (head/tail windows, chain walking, defensive filtering) have completely different performance profiles and correctness requirements. The write path optimizes for throughput and crash safety; the read path optimizes for tolerance of corrupt data. Coupling them would force compromises on both.

### Principle 2: Never Trust Deserialized Data

Every field read from a session file is validated. Permission modes are checked against the current build's valid set. Attachment types are migrated from legacy formats. UUIDs are validated with a regex before use. The code treats the transcript file as an untrusted external input, which is correct — it was written by a different process (possibly a different version) at a different time.

### Principle 3: Make Metadata Discoverable Without Full Parsing

The re-append-at-exit strategy and the 64KB window reads are both manifestations of this principle. If discovering a session's title required parsing its entire 50MB transcript, the `--resume` picker would be unusably slow. By ensuring metadata stays within fixed-size windows, discovery stays O(1) per session regardless of transcript length.

### Principle 4: Use File Locking Sparingly and Correctly

The prompt history file uses `lockfile` with stale-lock detection (10 second timeout) and retries. The transcript files do not use locking at all — they rely on append atomicity guarantees from the OS. Locking is applied where it is needed (deduplication in a shared history file) and omitted where it would add overhead without benefit (per-session transcript files that are written by a single process).

### Principle 5: Design for the Crash

Every decision in the persistence layer assumes the process can die at any point. Append-only writes ensure partial writes do not corrupt existing data. The `parentUuid` chain allows reconstruction from any consistent prefix of the log. The `removeMessageByUuid` tombstone operation uses positional write-then-truncate to avoid rewriting the entire file (which would be non-atomic). Cleanup handlers are registered via `registerCleanup` to flush buffered writes on graceful exit.

### Principle 6: Progressive Loading Over Eager Loading

Session listing loads candidates progressively — first a batch with stat-only data, then enrichment on demand as the user scrolls. The `loadMoreLogs` callback in `ResumeConversation.tsx` fetches additional batches lazily. This keeps the initial `--resume` picker responsive even with thousands of sessions across multiple projects.

### Principle 7: Isolate Concurrent Sessions

The worktree system, the session-scoped prompt history ordering, the per-session JSONL files, and the `sessionId` stamping on every transcript entry all serve the same goal: concurrent sessions must not interfere with each other. A user running three Claude Code instances in three terminals should never see one session's history in another's Up-arrow, or one session's file edits in another's worktree.

### Principle 8: Make Migration Invisible

Legacy attachment types are silently migrated on resume. Old sessions without `displayPath` get it backfilled. Permission modes from incompatible builds are stripped rather than causing errors. The user never knows their session file was written by an older version. This forward-compatibility discipline is essential for a tool that stores long-lived data.

---

## 6. NON-TECHNICAL TRANSLATION

### The Hotel Concierge Desk

Imagine session management as a luxury hotel's concierge system.

**Checking in** is session creation. The concierge does not assign you a room when you walk through the lobby — that would waste rooms on people who are just passing through. The room is assigned (the session file is materialized) only when you actually request services (the first real message).

**The concierge log** is the transcript. Every request you make — "I need a car at 3 PM," "Please send flowers to room 412," "Cancel the spa appointment" — is recorded in a bound ledger, one line per entry, ink only (append-only). If the concierge spills coffee on the last page, every previous page is still legible. The ledger is never rewritten; corrections are recorded as new entries ("Strike the 3 PM car; make it 4 PM instead").

**The guest preference card** is the session metadata. The card lives in a quick-access drawer (the 64KB tail window), not buried in the ledger. When you return after a year, the concierge flips to your card — not your entire history — to recall that you prefer the corner suite and a firm pillow.

**Resuming your stay** is `--resume`. The concierge reads the ledger, skips over cancelled requests (unresolved tool uses), ignores the cleaning staff's internal notes (progress messages), and reconstructs what you were doing when you last departed. If you were mid-sentence when the fire alarm went off (interrupted turn), the concierge prompts you: "You were saying...?"

**The sister hotel** is the bridge. You start your stay at the New York hotel (claude.ai) and want to continue at the San Francisco location (your local machine). The concierge network transfers your guest profile and preference card — the teleport. Your luggage (git bundle) follows, packed in the smallest suitcase that will fit: the full trunk if possible, just the essentials if the trunk is too heavy.

**The private villa** is the worktree. Instead of sharing the hotel's common areas (main git branch), you get your own detached cottage (git worktree) with its own garden (branch). Multiple guests can have villas simultaneously without walking through each other's living rooms.

---

## 7. CONNECTIONS

### To Previous Lessons

- **Lesson 1 (30,000-Foot View)**: Session management is one of the subsystems visible from altitude — the `--resume` flag, the `~/.claude/projects/` directory tree, and the JSONL files are the user-facing tip of this iceberg.
- **Lesson 2 (Startup and Initialization)**: The bootstrap phase generates the session UUID (`getSessionId()`) and the project directory path that session storage uses. Understanding bootstrap is prerequisite to understanding why `getOriginalCwd()` and `getSessionProjectDir()` can diverge.
- **Lesson 3 (State Management)**: Session persistence is where ephemeral React state (AppState) meets durable state (the JSONL file). The `restoreSessionStateFromLog` function in `sessionRestore.ts` bridges the two by hydrating AppState from transcript entries.
- **Lesson 4 (Type System)**: The `Entry` union type, the `TranscriptMessage` type, and the `LogOption` type are all products of the type system design. The discriminated union on `entry.type` is what allows the heterogeneous JSONL to be parsed type-safely.
- **Lesson 5 (Tool Abstraction)**: Tool results are the primary content of transcripts. The tool system's serialization contract (what `renderToolResultForAssistant` produces) determines what gets persisted and what can be recovered on resume.

### To Future Lessons

- **Lesson 17+ (Context Management)**: Context compaction — summarizing old messages to fit within the model's context window — writes compaction boundary markers to the transcript. Session resume must understand these markers to reconstruct the conversation correctly.
- **Lesson 17+ (Permission System)**: Permission decisions are recorded in the transcript so that resume can restore the permission state. The bridge system's `PermissionRequest` type shows how permissions flow across the local/remote boundary.
- **Lesson 17+ (Multi-Agent)**: Subagent transcripts are stored in subdirectories of the session directory. The `getAgentTranscriptPath` function and the `AgentMetadata` sidecar file enable resume to restore not just the main conversation but also all spawned agents.

---

## 8. DISCUSSION QUESTIONS

### Question 1: Append-Only vs. Mutable Storage
The transcript uses an append-only JSONL format. What are the concrete trade-offs compared to a mutable format like SQLite? Consider: crash safety, read performance on large files, concurrent access, schema evolution, and portability. Under what conditions would a database be the better choice?

### Question 2: The 64KB Window
The `LITE_READ_BUF_SIZE` of 65536 bytes is a hard-coded constant, not configurable. What would happen if a session had so much metadata (many tag changes, many renames) that the critical fields were pushed outside the tail window between re-appends? How could the system detect this and self-heal?

### Question 3: Synthetic Message Injection
When resume detects an interrupted turn, it injects "Continue from where you left off" as a synthetic user message. What are the risks of this approach? Could the injected message change the model's behavior in undesirable ways? How would you design an alternative that does not involve fabricating user input?

### Question 4: Bridge Security
The bridge system authenticates via OAuth tokens passed through `WorkSecret`. The child Claude Code process receives the `session_ingress_token` via environment variable. What are the security implications of this architecture? How does the `TrustedDevice` concept add defense-in-depth? What attacks does it mitigate?

### Question 5: Worktree Scaling
The worktree system creates a new git worktree for each bridge session. In a repository with a 2GB working tree, what are the performance and disk space implications of running 32 concurrent sessions? How does the `symlinkDirectories` function for `node_modules` help? What other large directories might need similar treatment?

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace a Session's Lifecycle

Navigate to a project's session directory (typically `~/.claude/projects/<sanitized-path>/`) and examine a real `.jsonl` file.

1. Count the distinct `type` values present (hint: pipe through `jq '.type'` and `sort -u`).
2. Find the first `user` message and the last `assistant` message. How many messages are between them?
3. Look for `custom-title`, `tag`, and `last-prompt` entries. Are they clustered at the end of the file (from `reAppendSessionMetadata`) or scattered throughout?
4. Find a `parentUuid` chain: starting from the last assistant message, walk backwards via `parentUuid` links. How many hops until you reach `null`? Does this match the number of conversational turns?

### Part 2: Simulate a Crash Recovery

1. Start a Claude Code session and make at least 3 tool calls.
2. While the model is generating a response, kill the process with `kill -9`.
3. Run `claude --resume` and select the killed session.
4. Examine the deserialized messages: Was the incomplete response filtered out? Did the system inject a "Continue" message? Check the transcript file to see if the last line is a partial JSON entry.

### Part 3: Build a Session Analyzer

Write a script that reads a session JSONL file and produces:
- Total number of entries by type
- Total conversation turns (user/assistant pairs)
- Wall-clock duration (first entry timestamp to last)
- Estimated token count (sum of text content lengths as a rough proxy)
- Whether the session was cleanly closed (metadata re-appended at tail) or crashed (no metadata at tail)

This exercise will force you to handle the same edge cases that `loadTranscriptFile` handles: malformed lines, metadata entries interleaved with messages, compaction boundaries, and subagent sidechains.

### Part 4: Design a Session Index

The current system discovers sessions via filesystem traversal (`readdir` + `stat` + head/tail read). Design an alternative using a lightweight index file (e.g., an SQLite database or a single JSON manifest). Specify:
- What fields the index stores
- When the index is updated (write path)
- How the index handles crashes (consistency)
- How the index handles concurrent writers (multiple Claude Code instances)
- What happens when the index and the JSONL files disagree (reconciliation)

Compare your design against the current head/tail window approach. Is yours actually better? Under what workload?

---

## 10. KEY TAKEAWAYS

1. **Session management is not one system but a constellation.** Prompt history, transcript persistence, conversation recovery, bridge integration, teleport migration, worktree isolation, and session search are all distinct subsystems with different storage strategies and consistency requirements.

2. **Append-only JSONL is the foundation.** The choice of an append-only log format cascades through the entire architecture: crash safety comes free, concurrent writes are safe, but reads require chain reconstruction and defensive filtering. The `parentUuid` chain is the mechanism that makes this work.

3. **The 64KB head/tail window is the performance trick.** By re-appending metadata at session exit and extracting it via fixed-size reads with hand-rolled string scanning, the system achieves O(1) session discovery regardless of transcript size. This eliminates the need for a separate index.

4. **Resume is a sophisticated reconstruction, not a simple load.** Deserializing a session involves legacy migration, permission validation, unresolved tool use filtering, orphaned message removal, interruption detection, and synthetic message injection. Each step handles a real failure mode observed in production.

5. **The bridge system decouples execution from interaction.** By abstracting the web-to-local connection into a poll loop with environment registration and work item dispatch, the bridge allows claude.ai to drive local tool execution without direct network access to the user's machine.

6. **Worktree isolation prevents concurrent session interference.** Each session can get its own git branch and working directory, with symlinks for large shared directories. This is essential for the bridge's multi-session mode where many conversations run simultaneously in the same repository.

7. **Every design decision assumes the process can crash.** Append-only writes, buffered flushes with cleanup handlers, tombstone operations that avoid full rewrites, and defensive deserialization pipelines all reflect a system built by engineers who have seen every way a process can die and designed for it.

---

*Next lesson: We examine the context management and compaction system — how Claude Code keeps conversations within the model's context window while preserving the information that matters.*
