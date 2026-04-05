# Lesson 19: The Compaction Pipeline — Managing Infinite Conversations

**Module V: Advanced Patterns & Best Practices**
**Core Question:** How do you maintain a coherent conversation when the context window is finite?

---

## 1. OPENING HOOK

Every large language model has a hard limit: the context window. Claude's is large — 200,000 tokens in many configurations — but it is not infinite. A serious coding session can burn through that budget in thirty minutes. The user asks you to refactor a module. You read twelve files. You run a test suite that produces two thousand lines of output. You edit five files, encounter three errors, fix them, and run the tests again. Each of those actions generates tool calls and tool results that accumulate in the conversation history. At some point, the next API call would exceed the window, and the model would simply refuse to respond. The conversation would be dead.

Claude Code solves this with what we will call the **compaction pipeline** — a layered, multi-strategy system for managing context pressure that ranges from surgical micro-optimizations (clearing individual tool results from cache) to wholesale conversation summarization (asking the model to compress its entire history into a structured summary). The system is not a single algorithm. It is five distinct mechanisms that operate at different timescales, different granularities, and different levels of information loss, orchestrated by the query loop to fire in a precise sequence on every turn.

What makes the design fascinating is its philosophical stance: **memory is not binary**. The system does not simply "remember" or "forget." It implements a continuous gradient from full fidelity (recent tool results preserved byte-for-byte) through lossy compression (old results replaced with placeholder text) to model-generated abstraction (entire conversation segments replaced with structured summaries). Understanding this gradient — and the engineering decisions that place each strategy at the right point on it — is the subject of this lesson.

---

## 2. CONCEPTUAL FOUNDATION

### The Token Budget Problem

A context window is a fixed-size container. Everything the model sees — the system prompt, the tool schemas, the user context (CLAUDE.md files, memory), and the entire conversation history — must fit inside it. For a 200K-token model with a 20K-token output reservation and a 13K-token autocompact buffer, the effective budget for conversation content is roughly 167K tokens. That sounds generous until you realize that a single `grep` result can be 10K tokens, a file read 5K tokens, and a bash command's output 15K tokens. Ten rounds of tool-heavy work can consume 100K tokens of conversation history. The budget problem is not theoretical; it is the primary failure mode of long-running AI coding sessions.

### The Layered Defense

Claude Code addresses this with five strategies, listed here in order from least to most aggressive:

1. **Content Replacement** (`toolResultStorage.ts`): When a tool result exceeds a per-tool threshold, the full content is persisted to disk and the in-conversation result is replaced with a file reference and a preview. This happens at tool-result creation time, before the result ever enters the conversation.

2. **Microcompaction** (`microCompact.ts`): On each turn, old tool results from compactable tools (file reads, shell commands, grep, glob, web fetches, file edits) are cleared. Two sub-strategies exist: *time-based* microcompaction (if the user has been away long enough for the server cache to expire, clear aggressively since the cache will be rewritten anyway) and *cached* microcompaction (use the API's cache-editing mechanism to delete tool results without invalidating the cached prefix).

3. **Snip Compaction** (feature-gated `snipCompact`): Removes low-value middle messages entirely from the conversation, keeping the beginning (for context) and the end (for recency). This is a structural removal — messages are marked as snipped and filtered from the API payload.

4. **Context Collapse** (feature-gated `contextCollapse`): A read-time projection system that replaces groups of old tool interactions with model-generated summaries, stored in a separate collapse log rather than the REPL's message array. The summaries persist across turns without re-summarization.

5. **Full Compaction** (`compact.ts`, `autoCompact.ts`): The nuclear option. A forked model call summarizes the entire conversation into a structured 9-section summary, and the conversation is replaced wholesale with the summary plus re-injected attachments (recently-read files, skill content, plan state). This is triggered automatically when token usage exceeds the autocompact threshold, or manually via the `/compact` command.

### The Orchestration Sequence

These strategies fire in a specific order in the query loop (see `query.ts`, lines 396-535). On every turn:

1. Content replacement has already happened (at tool-result creation time).
2. **Snip** runs first, removing low-value middle content and reporting how many tokens it freed.
3. **Microcompact** runs second, clearing old tool results (either via cache editing or direct content mutation).
4. **Context collapse** runs third, projecting the collapsed view and potentially committing new collapses.
5. **Autocompact** runs last, checking whether token usage (adjusted for snip savings) still exceeds the threshold, and if so, triggering session-memory compaction or full compaction.

This ordering is deliberate. Each less-aggressive strategy reduces token usage, potentially bringing it below the autocompact threshold and avoiding the expensive (and lossy) full compaction. Context collapse runs before autocompact specifically so that its granular summaries are preserved instead of being consumed by a single monolithic summary.

### The Compaction Boundary

Every compaction leaves a **boundary marker** — a `SystemCompactBoundaryMessage` in the message stream that records the compaction type (auto/manual), the pre-compaction token count, and metadata about preserved message segments. This marker serves three purposes: it tells the session loader where compacted history ends and live messages begin; it carries metadata for chain reconstruction (preserved segments need their parent-UUID links patched); and it provides an audit trail for debugging compaction behavior.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 Content Replacement: The First Line of Defense

Before a tool result even enters the conversation, `toolResultStorage.ts` checks whether it exceeds the tool's persistence threshold. The threshold is resolved per-tool through a layered system:

```typescript
// utils/toolResultStorage.ts
export function getPersistenceThreshold(
  toolName: string,
  declaredMaxResultSizeChars: number,
): number {
  // Infinity = hard opt-out. Read self-bounds via maxTokens; persisting its
  // output to a file the model reads back with Read is circular.
  if (!Number.isFinite(declaredMaxResultSizeChars)) {
    return declaredMaxResultSizeChars
  }
  const overrides = getFeatureValue_CACHED_MAY_BE_STALE<Record<
    string, number
  > | null>(PERSIST_THRESHOLD_OVERRIDE_FLAG, {})
  const override = overrides?.[toolName]
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override
  }
  return Math.min(declaredMaxResultSizeChars, DEFAULT_MAX_RESULT_SIZE_CHARS)
}
```

The key insight: tools that produce inherently unbounded output (like `Read`, which sets `maxResultSizeChars: Infinity`) are excluded from persistence — persisting a file read to disk and then having the model read it back with the Read tool would create a circular dependency. The GrowthBook override map (`tengu_satin_quoll`) allows server-side tuning of thresholds per tool without a code deploy.

When a result exceeds the threshold, it is written to `~/.claude/projects/<slug>/<sessionId>/tool-results/<toolUseId>.{txt,json}`, and the in-conversation result is replaced with a file reference, a 2KB preview, and instructions for the model to read the full file if needed.

### 3.2 Microcompaction: Surgical Tool Result Clearing

Microcompaction operates on the set of "compactable tools" — a carefully curated allowlist:

```typescript
// services/compact/microCompact.ts
const COMPACTABLE_TOOLS = new Set<string>([
  FILE_READ_TOOL_NAME,
  ...SHELL_TOOL_NAMES,
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  FILE_EDIT_TOOL_NAME,
  FILE_WRITE_TOOL_NAME,
])
```

Only results from these tools are candidates for clearing. Other tool results (agent delegation, MCP tools, permission prompts) are left intact because their content may be structurally necessary for the conversation to make sense.

**Time-based microcompaction** fires when the gap since the last assistant message exceeds a configurable threshold (indicating the user stepped away and the server-side prompt cache has gone cold):

```typescript
export function evaluateTimeBasedTrigger(
  messages: Message[],
  querySource: QuerySource | undefined,
): { gapMinutes: number; config: TimeBasedMCConfig } | null {
  const config = getTimeBasedMCConfig()
  if (!config.enabled || !querySource || !isMainThreadSource(querySource)) {
    return null
  }
  const lastAssistant = messages.findLast(m => m.type === 'assistant')
  if (!lastAssistant) return null
  const gapMinutes =
    (Date.now() - new Date(lastAssistant.timestamp).getTime()) / 60_000
  if (!Number.isFinite(gapMinutes) || gapMinutes < config.gapThresholdMinutes) {
    return null
  }
  return { gapMinutes, config }
}
```

The logic: if the cache is cold, the entire prefix will be rewritten regardless. Clearing old tool results before the request shrinks what gets rewritten, saving both latency and cost. The cleared content is replaced with the sentinel string `'[Old tool result content cleared]'`.

**Cached microcompaction** uses the API's cache-editing mechanism. Instead of mutating message content locally, it queues `cache_edits` blocks that tell the API server to delete specific tool results from the cached prefix without invalidating the rest:

```typescript
async function cachedMicrocompactPath(
  messages: Message[],
  querySource: QuerySource | undefined,
): Promise<MicrocompactResult> {
  const mod = await getCachedMCModule()
  const state = ensureCachedMCState()
  const config = mod.getCachedMCConfig()

  const compactableToolIds = new Set(collectCompactableToolIds(messages))
  // Register tool results grouped by user message
  for (const message of messages) {
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      const groupIds: string[] = []
      for (const block of message.message.content) {
        if (block.type === 'tool_result' &&
            compactableToolIds.has(block.tool_use_id) &&
            !state.registeredTools.has(block.tool_use_id)) {
          mod.registerToolResult(state, block.tool_use_id)
          groupIds.push(block.tool_use_id)
        }
      }
      mod.registerToolMessage(state, groupIds)
    }
  }

  const toolsToDelete = mod.getToolResultsToDelete(state)
  if (toolsToDelete.length > 0) {
    const cacheEdits = mod.createCacheEditsBlock(state, toolsToDelete)
    if (cacheEdits) { pendingCacheEdits = cacheEdits }
    // Messages are NOT modified locally — edits happen at API layer
    return { messages, compactionInfo: { pendingCacheEdits: { ... } } }
  }
  return { messages }
}
```

This is a crucial distinction. Cached microcompaction does not modify the local message array. The `cache_edits` blocks are injected at the API request layer, and the local messages retain their full content. This means the session transcript still contains the complete tool results (important for `--resume`), while the API only sees the cleared versions. The `pendingCacheEdits` are consumed by the query loop and pinned to specific user message positions so they are re-sent on subsequent API calls.

### 3.3 The Token Estimation System

Accurate token counting is essential for triggering compaction at the right time. The system uses a layered estimation approach:

```typescript
// services/compact/microCompact.ts
export function estimateMessageTokens(messages: Message[]): number {
  let totalTokens = 0
  for (const message of messages) {
    if (message.type !== 'user' && message.type !== 'assistant') continue
    if (!Array.isArray(message.message.content)) continue
    for (const block of message.message.content) {
      if (block.type === 'text') {
        totalTokens += roughTokenCountEstimation(block.text)
      } else if (block.type === 'tool_result') {
        totalTokens += calculateToolResultTokens(block)
      } else if (block.type === 'image' || block.type === 'document') {
        totalTokens += IMAGE_MAX_TOKEN_SIZE  // 2000 tokens
      } else if (block.type === 'thinking') {
        totalTokens += roughTokenCountEstimation(block.thinking)
      }
      // ... more block types
    }
  }
  // Pad by 4/3 to be conservative
  return Math.ceil(totalTokens * (4 / 3))
}
```

The 4/3 padding factor is a pragmatic choice: client-side token estimation (based on character-to-token ratios) systematically underestimates because it does not account for JSON framing, API overhead, or tokenizer-specific edge cases. Overestimating is safer — it triggers compaction slightly earlier than strictly necessary, which is far better than triggering it too late and hitting a `prompt_too_long` error.

### 3.4 Autocompaction: The Threshold System

The autocompact threshold is derived from the model's effective context window:

```typescript
// services/compact/autoCompact.ts
export function getEffectiveContextWindowSize(model: string): number {
  const reservedTokensForSummary = Math.min(
    getMaxOutputTokensForModel(model),
    MAX_OUTPUT_TOKENS_FOR_SUMMARY,  // 20,000
  )
  let contextWindow = getContextWindowForModel(model, getSdkBetas())
  // Allow env override for testing
  const autoCompactWindow = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  if (autoCompactWindow) {
    const parsed = parseInt(autoCompactWindow, 10)
    if (!isNaN(parsed) && parsed > 0) {
      contextWindow = Math.min(contextWindow, parsed)
    }
  }
  return contextWindow - reservedTokensForSummary
}

export function getAutoCompactThreshold(model: string): number {
  const effectiveContextWindow = getEffectiveContextWindowSize(model)
  return effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS  // 13,000
}
```

For a 200K-token model: effective window = 200K - 20K = 180K, threshold = 180K - 13K = 167K. When `tokenCountWithEstimation` reports usage above 167K tokens, autocompact fires. The 13K buffer provides headroom for the summary request itself (which must fit within the context window) and for any post-compaction attachments that need to be re-injected.

The system includes a **circuit breaker**: after `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES` (3) consecutive failures, autocompact stops trying. This prevents sessions where context is irrecoverably over the limit from burning API calls on doomed compaction attempts:

```typescript
if (tracking?.consecutiveFailures !== undefined &&
    tracking.consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
  return { wasCompacted: false }
}
```

A comment in the source reveals the scale of the problem this solves: "BQ 2026-03-10: 1,279 sessions had 50+ consecutive failures (up to 3,272) in a single session, wasting ~250K API calls/day globally."

### 3.5 Session Memory Compaction: The Lightweight Alternative

Before falling through to full compaction, the autocompact path tries **session memory compaction** — a mechanism that uses previously extracted session memories as a substitute for the full summary:

```typescript
// services/compact/autoCompact.ts (inside autoCompactIfNeeded)
const sessionMemoryResult = await trySessionMemoryCompaction(
  messages,
  toolUseContext.agentId,
  recompactionInfo.autoCompactThreshold,
)
if (sessionMemoryResult) {
  setLastSummarizedMessageId(undefined)
  runPostCompactCleanup(querySource)
  return { wasCompacted: true, compactionResult: sessionMemoryResult }
}
```

Session memory compaction is cheaper than full compaction because it does not require a model call to generate the summary — the session memory content has already been extracted by a background agent running between turns. The `sessionMemoryCompact.ts` module determines how many recent messages to preserve based on configurable thresholds:

```typescript
export const DEFAULT_SM_COMPACT_CONFIG: SessionMemoryCompactConfig = {
  minTokens: 10_000,       // Minimum tokens to preserve
  minTextBlockMessages: 5, // Minimum messages with text blocks to keep
  maxTokens: 40_000,       // Hard cap on preserved tokens
}
```

The algorithm walks backward from the end of the message array, counting tokens and text-block-bearing messages, stopping when both minimums are met (or the hard cap is hit). It then adjusts the split point to avoid breaking tool_use/tool_result pairs — a critical detail, since an orphaned `tool_use` without its corresponding `tool_result` would cause the API to reject the request.

### 3.6 Full Compaction: The Summary Pipeline

When session memory compaction is unavailable or insufficient, the system falls back to full compaction. The `compactConversation` function orchestrates a multi-phase process:

**Phase 1: Pre-processing.** Images are stripped from messages (they are not needed for summarization and can cause the compaction request itself to hit prompt-too-long). Skill discovery/listing attachments are filtered (they will be re-injected post-compaction). Pre-compact hooks are executed, which can inject custom summarization instructions.

```typescript
export function stripImagesFromMessages(messages: Message[]): Message[] {
  return messages.map(message => {
    if (message.type !== 'user') return message
    const content = message.message.content
    if (!Array.isArray(content)) return message
    // Replace image/document blocks with text markers
    const newContent = content.flatMap(block => {
      if (block.type === 'image') return [{ type: 'text', text: '[image]' }]
      if (block.type === 'document') return [{ type: 'text', text: '[document]' }]
      // Also strip from nested tool_result content
      // ...
    })
    return { ...message, message: { ...message.message, content: newContent } }
  })
}
```

**Phase 2: Summary generation.** The conversation is sent to the model with a carefully crafted compaction prompt (detailed in Section 3.7). The response is streamed, with retry logic for prompt-too-long errors. If the compaction request itself is too large, `truncateHeadForPTLRetry` drops the oldest API-round groups until the token gap is covered:

```typescript
export function truncateHeadForPTLRetry(
  messages: Message[],
  ptlResponse: AssistantMessage,
): Message[] | null {
  const groups = groupMessagesByApiRound(input)
  if (groups.length < 2) return null

  const tokenGap = getPromptTooLongTokenGap(ptlResponse)
  let dropCount: number
  if (tokenGap !== undefined) {
    let acc = 0; dropCount = 0
    for (const g of groups) {
      acc += roughTokenCountEstimationForMessages(g)
      dropCount++
      if (acc >= tokenGap) break
    }
  } else {
    dropCount = Math.max(1, Math.floor(groups.length * 0.2))
  }
  dropCount = Math.min(dropCount, groups.length - 1) // Keep at least one
  // ...
}
```

**Phase 3: Post-processing and attachment regeneration.** After the summary is generated, the system re-creates the conversation context from scratch. This includes:

- Re-reading the most recently accessed files (up to 5, capped at 50K total tokens and 5K per file)
- Re-injecting invoked skill content (capped at 5K tokens per skill, 25K total)
- Re-announcing deferred tools, agent listings, and MCP instructions
- Executing session-start hooks
- Creating a plan attachment if plan mode is active
- Re-appending session metadata for the `--resume` picker

```typescript
export const POST_COMPACT_MAX_FILES_TO_RESTORE = 5
export const POST_COMPACT_TOKEN_BUDGET = 50_000
export const POST_COMPACT_MAX_TOKENS_PER_FILE = 5_000
export const POST_COMPACT_MAX_TOKENS_PER_SKILL = 5_000
export const POST_COMPACT_SKILLS_TOKEN_BUDGET = 25_000
```

### 3.7 The Compaction Prompt: Self-Summarization

The compaction prompt (`prompt.ts`) is one of the most carefully engineered prompts in the entire system. It instructs the model to produce a two-part response: an `<analysis>` block (a drafting scratchpad that is stripped before the summary enters context) and a `<summary>` block with nine mandatory sections:

```
1. Primary Request and Intent
2. Key Technical Concepts
3. Files and Code Sections (with code snippets)
4. Errors and fixes
5. Problem Solving
6. All user messages (non-tool-result)
7. Pending Tasks
8. Current Work (with file names and code snippets)
9. Optional Next Step (with direct quotes from recent conversation)
```

The prompt explicitly instructs the model not to use any tools:

```typescript
const NO_TOOLS_PREAMBLE = `CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.

- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.
- You already have all the context you need in the conversation above.
- Tool calls will be REJECTED and will waste your only turn — you will fail the task.
- Your entire response must be plain text: an <analysis> block followed by a <summary> block.
`
```

This preamble exists because of a real problem: on newer models (Sonnet 4.6+), the model sometimes attempts tool calls despite the system prompt instruction, especially when the conversation context contains many tool interactions. The aggressive preamble placement (first in the message, before the summarization instructions) and the trailing reminder prevent the wasted turn that a rejected tool call would cause.

The `<analysis>` block is a key design insight. By asking the model to think through the conversation chronologically before producing the summary, the prompt leverages chain-of-thought reasoning to improve summary quality. But the analysis is stripped by `formatCompactSummary` before it enters the post-compaction context:

```typescript
export function formatCompactSummary(summary: string): string {
  let formattedSummary = summary
  // Strip analysis — it's a drafting scratchpad
  formattedSummary = formattedSummary.replace(
    /<analysis>[\s\S]*?<\/analysis>/, ''
  )
  // Extract and format summary section
  const summaryMatch = formattedSummary.match(/<summary>([\s\S]*?)<\/summary>/)
  if (summaryMatch) {
    formattedSummary = formattedSummary.replace(
      /<summary>[\s\S]*?<\/summary>/,
      `Summary:\n${summaryMatch[1]?.trim()}`,
    )
  }
  return formattedSummary.trim()
}
```

The summary is then wrapped in a continuity message that frames it for the model:

```typescript
export function getCompactUserSummaryMessage(summary, suppressFollowUpQuestions, ...) {
  let baseSummary = `This session is being continued from a previous conversation
  that ran out of context. The summary below covers the earlier portion...`

  if (transcriptPath) {
    baseSummary += `\n\nIf you need specific details from before compaction
    (like exact code snippets, error messages, or content you generated),
    read the full transcript at: ${transcriptPath}`
  }
  // ...
}
```

Note the transcript path reference: even after compaction, the full conversation history is recoverable from the session transcript on disk. The summary is lossy, but the lossless data persists.

### 3.8 Post-Compact Cleanup: Resetting State

Compaction invalidates numerous caches and tracking structures. The `runPostCompactCleanup` function centralizes these resets:

```typescript
export function runPostCompactCleanup(querySource?: QuerySource): void {
  const isMainThreadCompact =
    querySource === undefined ||
    querySource.startsWith('repl_main_thread') ||
    querySource === 'sdk'

  resetMicrocompactState()
  if (feature('CONTEXT_COLLAPSE')) {
    if (isMainThreadCompact) {
      require('../contextCollapse/index.js').resetContextCollapse()
    }
  }
  if (isMainThreadCompact) {
    getUserContext.cache.clear?.()
    resetGetMemoryFilesCache('compact')
  }
  clearSystemPromptSections()
  clearClassifierApprovals()
  clearSpeculativeChecks()
  clearBetaTracingState()
  clearSessionMessagesCache()
}
```

The `isMainThreadCompact` guard is critical. Subagents (session memory extraction, prompt suggestion, etc.) share the same process and module-level state as the main thread. If a subagent's compaction reset the main thread's context-collapse store or memory file cache, it would corrupt the main conversation. Only main-thread compactions reset main-thread state.

Notably, the function intentionally does NOT reset `sentSkillNames`. The comment explains: re-injecting the full skill listing (~4K tokens) post-compact would be pure cache creation cost with marginal benefit, since the model still has the SkillTool in its schema and invoked skills are preserved via the attachment system.

### 3.9 The Memory System: Persistence Across Conversations

While compaction manages memory within a single conversation, the **memory system** (`memdir/`) manages persistence across conversations. It is a file-based system with a four-type taxonomy:

```typescript
// memdir/memoryTypes.ts
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const
```

- **user**: Information about the person (role, expertise, preferences)
- **feedback**: Guidance on how to work (corrections and confirmations)
- **project**: Ongoing work context (deadlines, initiatives, decisions)
- **reference**: Pointers to external resources (Linear projects, Grafana dashboards)

Each memory is a markdown file with frontmatter (`name`, `description`, `type`) stored in a project-scoped directory. An index file (`MEMORY.md`) provides a table of contents capped at 200 lines. The system is designed so that MEMORY.md is always loaded into the system prompt, while individual memory files are loaded on-demand by a relevance selection system.

The `findRelevantMemories` function uses a Sonnet sidecar call to select which memories are relevant to the current query:

```typescript
// memdir/findRelevantMemories.ts
export async function findRelevantMemories(
  query: string, memoryDir: string, signal: AbortSignal,
  recentTools: readonly string[] = [],
  alreadySurfaced: ReadonlySet<string> = new Set(),
): Promise<RelevantMemory[]> {
  const memories = (await scanMemoryFiles(memoryDir, signal))
    .filter(m => !alreadySurfaced.has(m.filePath))
  if (memories.length === 0) return []

  const selectedFilenames = await selectRelevantMemories(
    query, memories, signal, recentTools
  )
  // ... map filenames back to paths
}
```

The `recentTools` parameter prevents a subtle false-positive problem: if the user is actively using a tool (e.g., running bash commands), the selector would match on keyword overlap between the query and a memory about that tool's documentation. The filter excludes API documentation for tools already in use, but still surfaces warnings and gotchas about those tools — "active use is exactly when those matter."

The memory path resolution system (`paths.ts`) implements a security-conscious override chain:

```
1. CLAUDE_COWORK_MEMORY_PATH_OVERRIDE (env var, full path, used by SDK/Cowork)
2. autoMemoryDirectory (settings.json, trusted sources only — NOT project settings)
3. <memoryBase>/projects/<sanitized-git-root>/memory/ (default)
```

Project-level settings (`.claude/settings.json` committed to a repo) are intentionally excluded from the override chain. The comment explains why: "a malicious repo could otherwise set autoMemoryDirectory: '~/.ssh' and gain silent write access to sensitive directories." This is a textbook example of the trust boundary analysis that permeates Claude Code's security model.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Graduated Information Loss

The compaction pipeline implements five strategies with increasing information loss: content replacement (lossless — full data on disk), microcompaction (lossy — tool results cleared), snip (structural — messages removed), context collapse (summarized — model-generated group summaries), and full compaction (wholesale — entire conversation replaced with summary). Each fires only when less-aggressive strategies have failed to bring token usage below threshold. This graduated approach maximizes information retention at every budget level.

### Pattern 2: The Drafting Scratchpad

The compaction prompt uses an `<analysis>` block as a chain-of-thought scratchpad that improves summary quality but is stripped before the result enters context. This separates the *process* of reasoning from the *output* of reasoning, allowing the model to think freely without consuming post-compaction tokens. The same pattern could be applied to any model-as-infrastructure call where reasoning quality matters but reasoning tokens do not.

### Pattern 3: Circuit Breaker

The autocompact system tracks consecutive failures and stops retrying after three. This prevents degenerate loops where an irrecoverably large context hammers the API with doomed compaction attempts. The circuit breaker pattern is essential for any system that retries expensive operations — the unbounded version was wasting 250K API calls per day.

### Pattern 4: Cache-Aware Operations

Microcompaction has two entirely different implementations depending on whether the server-side prompt cache is warm or cold. When warm, it uses cache-editing (structural deletions that preserve the cached prefix). When cold, it mutates content directly (the cache will be rewritten anyway). This cache-awareness transforms a single logical operation into two physically different strategies optimized for their respective cache states.

### Pattern 5: Boundary Markers as Recovery Points

Every compaction inserts a `SystemCompactBoundaryMessage` that serves as both a structural marker (telling downstream code where summarized content ends) and a metadata carrier (recording pre-compaction state, preserved segments, and discovered tools). This is the Checkpoint pattern: system-wide state transitions are recorded as first-class entities in the data stream.

### Pattern 6: Separation of Read-Time and Write-Time Views

Context collapse creates summaries that live in a separate store, not in the REPL's message array. The collapsed view is a read-time projection applied on every query loop entry via `projectView()`. This means the REPL always has the full conversation history; the model sees the collapsed version. The same data supports two different views without mutation.

### Pattern 7: Post-Operation Attachment Regeneration

After full compaction replaces the conversation, the system regenerates essential context: recently-read files, skill content, plan state, deferred tool announcements, agent listings, MCP instructions, and session-start hook results. This recognizes that compaction is not just "replace old messages with summary" — it is "reconstruct the minimum viable context for the next turn."

### Pattern 8: Query-Source-Gated Side Effects

Post-compact cleanup uses `querySource` to determine which state to reset. Subagent compactions (where `querySource` starts with `agent:`) skip main-thread resets. This guards against a class of bugs where shared module-level state is corrupted by operations running in forked contexts. The pattern: tag every operation with its origin, and gate side effects on that tag.

### Pattern 9: Fail-Safe Threshold Layering

The token warning system maintains four thresholds: warning (informational), error (alarming), autocompact (action trigger), and blocking (hard limit). Each has its own buffer. The blocking limit is only enforced when autocompact is off, serving as a last resort for users who manually manage compaction. This layered threshold design prevents both premature action and catastrophic overflow.

### Pattern 10: The Prompt-Too-Long Retry Loop

When the compaction request itself exceeds the context window (a delicious irony), the system drops the oldest API-round groups and retries, up to three times. The fallback percentage (20% of groups if the exact token gap is unparseable) balances progress against information loss. This is the pattern of self-healing in the face of your own medicine — the compaction system must be robust to the same problem it solves.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Never Discard What You Can Demote

The compaction pipeline's central insight is that information management is not binary. Instead of deciding "keep or delete," design systems with multiple retention tiers. Full fidelity for recent data. Compressed references for medium-age data. Summaries for old data. Disk persistence for everything. Each tier has different access patterns and cost profiles, and the system dynamically promotes and demotes data between tiers based on context pressure.

### Principle 2: Make Expensive Operations Interruptible

Full compaction is expensive — it requires a full model call. The system makes this interruptible via abort controllers, provides progress callbacks, and falls back gracefully on failure. Any operation that takes seconds should be cancellable; any operation that takes tens of seconds should have progress indication.

### Principle 3: Estimate Conservatively, Act on Hard Numbers

Token estimation uses a 4/3 padding factor to avoid underestimation. The autocompact threshold includes a 13K buffer. The effective context window reserves 20K for output. These conservative estimates mean compaction fires slightly early rather than slightly late. In systems where "too late" means failure (prompt-too-long error, service rejection), conservative triggering is always the correct choice.

### Principle 4: Guard Against Degenerate Loops

The circuit breaker (3 consecutive failures), the PTL retry limit (3 attempts), and the group-drop floor (keep at least one group) all prevent unbounded loops. Any retry system that lacks a termination condition will eventually consume all available resources. Design the exit condition first, then the retry logic.

### Principle 5: Separate Process State from User State

Post-compact cleanup carefully distinguishes between main-thread state and shared state. The `querySource` parameter flows through the entire compaction pipeline specifically to enable this distinction. When multiple execution contexts share a process, every state mutation must know whose state it is mutating.

### Principle 6: Design for the Cold Start

The compaction summary includes a transcript path so the model can recover specific details that were lost in summarization. The post-compaction attachment regeneration re-reads files and re-injects skills. The session-start hooks re-fire. The system treats the post-compaction state as a "warm boot" — not starting from zero, but not assuming anything survived the transition.

### Principle 7: Use the Model as Infrastructure

The compaction system uses the model to summarize its own conversation — turning the AI into infrastructure for managing its own context. This is not self-reference for its own sake; the model is uniquely qualified to identify what is important in its own conversation history. The `<analysis>` scratchpad technique amplifies this capability by giving the model space to reason about what matters.

### Principle 8: Security Follows the Override Chain

The memory path system rejects project-level settings for `autoMemoryDirectory` while accepting user-level settings. The `validateMemoryPath` function rejects relative paths, root paths, UNC paths, and null bytes. Every override point in the resolution chain has its own trust boundary analysis. The pattern: design the override chain first, then audit each link for the trust properties of its source.

---

## 6. NON-TECHNICAL TRANSLATION

### The Librarian's Dilemma

Imagine you are a reference librarian with a peculiar constraint: your desk can hold exactly one hundred books. Patrons come to you with complex, multi-day research projects. They ask you to look things up, cross-reference sources, make notes, and build on previous findings. Each book you consult stays on your desk — you need it for reference. But after fifty consultations, your desk is full.

**Content replacement** is like photocopying a book, filing the copy in your cabinet, and keeping only the first page on your desk with a note saying "full text in cabinet, drawer 7." You have not lost the information, but your desk has room now.

**Microcompaction** is like returning books you looked at three hours ago to the shelf. You remember what they said well enough; the exact text is no longer needed on your desk. If the patron has been gone for lunch (time-based trigger), you return more aggressively — you will need to re-pull everything anyway when they come back.

**Snip compaction** is like clearing the middle section of your desk — keeping the original research question (first books) and the most recent findings (last books), but removing the intermediate lookups that led from one to the other. The path is less important than the endpoints.

**Context collapse** is like writing a one-paragraph summary on an index card and pinning it where a stack of five books used to sit. The card says "Consulted Smith (2019), Jones (2020), and Patel (2021) on the migration patterns. Key finding: northern route is preferred in odd years." The books go back to the shelf; the card stays on your desk at a fraction of the space.

**Full compaction** is the nuclear option: you clear your entire desk, write a detailed memo about everything you have done so far, and place that memo at the center of a clean desk along with the five most recently consulted books. The memo is your institutional memory. It is good — you wrote it carefully — but it is not the same as having the original books.

The art is in the ordering. You try photocopying first. Then returning old books. Then clearing the middle. Then writing index cards. Only when none of those suffice do you clear the desk entirely. And crucially, the filing cabinet always has the full record — the lossy compression is only for the desk.

---

## 7. CONNECTIONS

### To Previous Lessons

**Lesson 1 (30,000-Foot View):** The compaction pipeline is one of the subsystems that makes Claude Code feel like a single continuous agent rather than a stateless API wrapper. The "persistence illusion" mentioned in Lesson 1 depends entirely on compaction maintaining conversational coherence across context boundaries.

**Lesson 3 (State Management):** The `AutoCompactTrackingState` — with its `compacted` flag, `turnCounter`, `turnId`, and `consecutiveFailures` — follows the same state-threading pattern as other query-loop state. The tracking state is passed through each iteration and reset on compaction events, exactly as described in Lesson 3's coverage of the state lifecycle.

**Lesson 5 (The Tool Abstraction):** The `COMPACTABLE_TOOLS` set in microcompaction demonstrates how tool identity flows beyond execution. A tool's name is not just for dispatch — it determines whether the tool's results are candidates for context management. The `maxResultSizeChars` property on the `Tool` interface feeds directly into content replacement thresholds.

**Lesson 9 (The Query Loop):** The compaction pipeline is orchestrated by the query loop, which calls snip, microcompact, context collapse, and autocompact in sequence on every turn. The `deps.microcompact` and `deps.autocompact` dependency-injection pattern from Lesson 9's testability discussion is how these strategies are wired in.

**Lesson 10 (Context Assembly):** Compaction is the mirror image of context assembly. Where Lesson 10 described how the system prompt, tools, user context, and memories are assembled into the API request, this lesson describes how old content is removed to make room for new assembly. The `POST_COMPACT_MAX_FILES_TO_RESTORE` constant directly intersects with context assembly's file attachment system.

**Lesson 11 (The API Client):** The prompt-too-long retry logic in `truncateHeadForPTLRetry` relies on error parsing from the API client (specifically `getPromptTooLongTokenGap`). The `streamCompactSummary` function uses the same `queryModelWithStreaming` and `runForkedAgent` infrastructure described in Lesson 11, with the same cache-sharing fork path.

**Lesson 12 (Skills and Commands):** The `/compact` command is a direct entry point into the compaction pipeline. Skill content is re-injected post-compaction via `createSkillAttachmentIfNeeded`, with per-skill token caps. The `sentSkillNames` tracking is deliberately NOT reset during cleanup — a design decision that reflects the skill system's own persistence requirements.

**Lesson 16 (Session Management):** The compaction boundary marker is a first-class entity in the session transcript. The `buildConversationChain` function from Lesson 16 uses boundary markers to reconstruct the conversation on resume. The `preservedSegment` annotation on boundaries patches parent-UUID links for messages that survive compaction, directly extending the chain reconstruction logic.

### To Lesson 20

**Lesson 20 (Testing and Quality):** The compaction pipeline presents unique testing challenges. How do you test that a summary preserves the right information? How do you verify that the circuit breaker fires after exactly N failures? How do you test cache-editing without a real API server? Lesson 20 will examine the testing strategies used across Claude Code, including the dependency injection that makes compaction testable (the `deps` parameter in `query()`) and the analytics-based quality monitoring (the `tengu_compact` event with its rich metadata).

---

## 8. DISCUSSION QUESTIONS

### Question 1: The Fidelity-Efficiency Tradeoff

The compaction pipeline implements five strategies with increasing information loss. Is there a "sweet spot" in this gradient where the tradeoff between context fidelity and token efficiency is optimal? How would you measure this empirically? What metrics would indicate that compaction is firing too aggressively (losing important context) versus too conservatively (wasting tokens on low-value history)?

### Question 2: Self-Summarization Reliability

The model summarizes its own conversation. What are the failure modes of self-summarization? Can the model systematically under-report errors it made, over-emphasize recent work at the expense of earlier context, or lose the user's original intent through iterative re-summarization (summary of a summary of a summary)? How does the nine-section structure in the compaction prompt mitigate these risks, and where does it fall short?

### Question 3: The Circuit Breaker Threshold

The circuit breaker trips after 3 consecutive failures. Why 3? What would happen with 1 (trip immediately)? With 10 (trip very late)? The BQ data showed sessions with 3,272 consecutive failures. What does a session look like that fails compaction 3,272 times? What is the user experiencing? Could the circuit breaker be adaptive rather than fixed?

### Question 4: Cache-Awareness as a Design Principle

Microcompaction implements two entirely different strategies based on cache state (warm vs. cold). Is this level of infrastructure awareness appropriate for an application-level module? What happens if the cache behavior changes (e.g., the API provider extends cache TTLs or changes cache-key semantics)? How would you decouple the compaction strategy from cache implementation details while preserving the optimization?

### Question 5: Memory Across Conversations

The memory system (`memdir/`) persists knowledge across conversations, while compaction manages knowledge within a conversation. These two systems overlap: session memory extraction runs during compaction, and memories influence the compaction prompt via custom instructions. Is this coupling healthy? Could the two systems be more tightly integrated (e.g., memories automatically created during compaction) or more cleanly separated (e.g., memory never consulted during compaction)?

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace the Compaction Sequence

Read `query.ts` lines 396-535. Draw a flowchart showing the decision points for each compaction strategy: snip, microcompact, context collapse, and autocompact. For each strategy, annotate:
- What triggers it (token threshold, time threshold, feature gate)
- What it modifies (messages array, cache edits, separate store)
- What it yields to the REPL (boundary messages, compacted messages)
- What state it resets or updates (tracking, caches, counters)

Verify your flowchart against the actual message flow by adding a `console.log` at each checkpoint (`query_snip_start`, `query_microcompact_start`, etc.) and running a long conversation that triggers autocompact.

### Part 2: Analyze the Compaction Prompt

Read `prompt.ts` in its entirety. Compare the three prompt variants:
- `BASE_COMPACT_PROMPT` (full conversation summarization)
- `PARTIAL_COMPACT_PROMPT` (summarize recent messages only, keep earlier context)
- `PARTIAL_COMPACT_UP_TO_PROMPT` (summarize early messages, keep recent context)

For each variant, answer: What information does it prioritize? What does it risk losing? How does the "Optional Next Step" / "Context for Continuing Work" section differ, and why?

Write a test conversation (10 user messages, 10 assistant responses with tool calls) and manually produce the summary that each prompt variant would generate. Compare the three summaries. Which preserves the most actionable context per token? Which handles error-recovery context best?

### Part 3: Implement a Custom Microcompact Strategy

The current microcompact clears tool results uniformly — every compactable tool result older than the keep threshold gets the same treatment. Design and implement a **content-aware** microcompact strategy that:

1. Preserves tool results containing error messages (they are more valuable for debugging context)
2. Preserves tool results from files that were subsequently edited (they show the before-state)
3. Clears tool results from glob/grep before file reads (search results are less valuable than file content)

Implement this as a function with the signature:
```typescript
function contentAwareMicrocompact(
  messages: Message[],
  keepRecent: number,
): MicrocompactResult
```

Test it against the existing `maybeTimeBasedMicrocompact` on a real session transcript (load one from `~/.claude/projects/`).

### Part 4: Measure Compaction Quality

Design an evaluation framework for compaction quality. Define:
- A **completeness** metric: does the summary contain all information the model needs to continue the task?
- A **conciseness** metric: how many tokens does the summary use relative to the original?
- A **accuracy** metric: does the summary correctly represent what happened?

Implement automated checks for at least one of these metrics by comparing a compacted conversation's behavior (does the model continue the task correctly?) against an uncompacted baseline. Use the transcript path reference in the compaction message to access the full original conversation for comparison.

---

## 10. KEY TAKEAWAYS

- **Context windows are the fundamental constraint** that shapes the entire conversation management architecture. Every strategy in the compaction pipeline exists because the model cannot see everything at once. The 200K token limit is large but finite, and a tool-heavy session can exhaust it in under an hour.

- **Compaction is a graduated system, not a binary switch.** Five strategies — content replacement, microcompaction, snip, context collapse, and full compaction — fire in order from least to most aggressive. Each reduces token usage while preserving as much information as possible at its tier. The ordering is deliberate: less-aggressive strategies fire first, potentially avoiding the need for more-aggressive ones.

- **The model summarizes its own conversation** using a structured 9-section prompt that leverages chain-of-thought reasoning (the `<analysis>` scratchpad) to improve summary quality. The analysis is stripped from the final output — it is scaffolding, not content. This use of the model as infrastructure for managing its own context is a defining pattern of AI-native applications.

- **Cache-awareness drives implementation choices.** Microcompaction has two entirely different implementations depending on whether the server-side prompt cache is warm or cold. The warm-cache path uses structural cache edits; the cold-cache path mutates content directly. This kind of infrastructure-aware optimization is invisible to the user but has significant cost and latency implications at fleet scale.

- **Safety mechanisms prevent degenerate behavior.** The circuit breaker (3 consecutive failures), the PTL retry limit (3 attempts), the conservative token estimation (4/3 padding), and the blocking limit (hard stop when autocompact is off) all prevent unbounded resource consumption. The BQ data showing 250K wasted API calls/day before the circuit breaker was added is a powerful reminder that retry systems need termination conditions.

- **Post-compaction is reconstruction, not resumption.** After full compaction, the system does not simply continue with the summary. It regenerates file attachments, skill content, plan state, tool announcements, and hook results. It re-fires session-start hooks. It resets caches and tracking state. The post-compaction state is a carefully constructed "warm boot" designed to give the model everything it needs for the next turn, assembled from scratch.

- **The memory system complements compaction by persisting knowledge across conversations.** While compaction manages the within-conversation token budget, the memory system (`memdir/`) extracts and stores insights that survive session boundaries. The four-type taxonomy (user, feedback, project, reference) and the relevance-based retrieval system ensure that cross-session knowledge does not depend on any single conversation's compaction state. Together, they create a two-tier memory architecture: compaction for short-term coherence, memdir for long-term learning.
