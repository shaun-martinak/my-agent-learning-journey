# Lesson 10: Context Assembly — Feeding the Right Information to the AI

**Module III: The Query Engine & LLM Orchestration**

**Core Question:** How do you assemble the perfect context window for an AI, and what happens when it overflows?

---

## 1. Opening Hook

Every time you type a message into Claude Code, something remarkable happens before your query ever reaches the language model. The system constructs a meticulously layered document — tens of thousands of tokens of system instructions, your project's CLAUDE.md files, git status information, memory from past conversations, tool descriptions, MCP server instructions, and more — all organized in a precise order designed to maximize the model's effectiveness. This document is the **context window**, and assembling it correctly is arguably the single most consequential engineering challenge in the entire harness.

The context window is finite. Even with 1M-token models, every byte matters. The system prompt alone can exceed 54,000 characters. A single `git status` can consume 2,000 characters. Each tool result from a file read or grep adds thousands more. Over the course of a long coding session, the accumulated context can easily push past 200,000 tokens — the default limit. What happens then? The system doesn't crash. It doesn't truncate. It executes a sophisticated multi-layered compaction pipeline that summarizes, snips, and collapses the conversation while preserving the information the model needs most.

This lesson takes you inside that pipeline. We will trace the journey of a context window from its initial assembly through the inevitable moment when it overflows, examining the architectural decisions that make it possible to sustain arbitrarily long coding sessions within a fundamentally bounded resource.

---

## 2. Conceptual Foundation

### The Context Window as Scarce Real Estate

A language model's context window is a fixed-size buffer. Every token that enters — system prompt, user message, assistant response, tool result — competes for space within that buffer. The analogy to memory management in operating systems is precise: the context window is RAM, the system prompt is the kernel, user messages are running processes, and tool results are I/O buffers. When RAM fills up, the OS swaps pages to disk. When the context window fills up, Claude Code compacts.

But unlike an OS, the language model has no concept of "paging back in." Once information leaves the context window, it is gone unless explicitly re-injected. This makes the stakes higher: every compaction decision is irreversible within that session. The system must be conservative about what it discards and aggressive about what it preserves.

### The Three Layers of Context

Claude Code's context assembles from three distinct layers, each with different lifecycles and caching characteristics:

1. **System context** — git status, branch information, recent commits, environment details. Computed once at conversation start, memoized for the session's duration. This is the "where am I?" layer.

2. **User context** — CLAUDE.md files discovered by walking the directory tree, auto-memory entries, the current date. Also memoized, but subject to more complex discovery logic. This is the "what are my instructions?" layer.

3. **Dynamic context** — tool results, conversation history, skill listings, MCP server instructions. This is the layer that grows unboundedly and triggers compaction. This is the "what have we done so far?" layer.

The system prompt itself straddles all three layers. It contains static instructions (cacheable across organizations), session-specific guidance (cacheable within a session), and volatile sections that recompute every turn (cache-breaking by design).

### The Compaction Imperative

Long coding sessions are the norm, not the exception. A developer might spend hours refactoring a module, reading dozens of files, running hundreds of commands. Each interaction adds to the context. Without compaction, the session would hit the context limit and stop. Claude Code solves this with a four-stage pipeline: **microcompact** (clear old tool results), **snip** (remove attachment metadata), **autocompact** (full conversation summary), and **session memory** (extract long-term facts before summarizing). Together, these stages create the illusion of unlimited context — the system prompt tells the model "the conversation has unlimited context through automatic summarization."

### The Cache Boundary

A critical architectural insight in Claude Code's context assembly is the **dynamic boundary marker** (`SYSTEM_PROMPT_DYNAMIC_BOUNDARY`). Everything before this marker in the system prompt array is static — identical for every user in the same configuration. Everything after contains session-specific content. This boundary enables **global cache scope**: the API can reuse the cached prefix across requests from different users, dramatically reducing latency and cost. Moving a single conditional check from before the boundary to after it can fragment the cache into 2^N variants. The codebase treats this boundary with extraordinary care, with comments warning that reordering will break cache logic in multiple files.

---

## 3. Deep Dive — Code Walkthrough

### 3.1 System Context: The `getGitStatus` Snapshot

The system context is the first thing computed and the last thing to change. In `context.ts`, the `getGitStatus` function runs five git commands in parallel to build a snapshot of the repository state:

```typescript
const [branch, mainBranch, status, log, userName] = await Promise.all([
  getBranch(),
  getDefaultBranch(),
  execFileNoThrow(gitExe(), ['--no-optional-locks', 'status', '--short'], {
    preserveOutputOnError: false,
  }).then(({ stdout }) => stdout.trim()),
  execFileNoThrow(
    gitExe(),
    ['--no-optional-locks', 'log', '--oneline', '-n', '5'],
    { preserveOutputOnError: false },
  ).then(({ stdout }) => stdout.trim()),
  execFileNoThrow(gitExe(), ['config', 'user.name'], {
    preserveOutputOnError: false,
  }).then(({ stdout }) => stdout.trim()),
])
```

Two design decisions stand out. First, the `--no-optional-locks` flag prevents git from acquiring locks that could interfere with concurrent operations — the user might be running git commands simultaneously. Second, `status` output is hard-capped at 2,000 characters (`MAX_STATUS_CHARS`). A repository with thousands of uncommitted changes would otherwise consume a disproportionate share of the context window. The truncation message explicitly tells the model to use `BashTool` for more detail if needed.

The entire function is wrapped in `memoize`, meaning it runs exactly once per session. The system prompt explicitly warns the model: "this status is a snapshot in time, and will not update during the conversation."

### 3.2 User Context: CLAUDE.md Discovery

The `getUserContext` function in `context.ts` builds the user-facing instructions:

```typescript
export const getUserContext = memoize(
  async (): Promise<{ [k: string]: string }> => {
    const shouldDisableClaudeMd =
      isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS) ||
      (isBareMode() && getAdditionalDirectoriesForClaudeMd().length === 0)

    const claudeMd = shouldDisableClaudeMd
      ? null
      : getClaudeMds(filterInjectedMemoryFiles(await getMemoryFiles()))

    setCachedClaudeMdContent(claudeMd || null)

    return {
      ...(claudeMd && { claudeMd }),
      currentDate: `Today's date is ${getLocalISODate()}.`,
    }
  },
)
```

The `--bare` flag creates a surgical mode: skip auto-discovery, but honor explicit `--add-dir` arguments. The comment captures this precisely: "bare means skip what I didn't ask for, not ignore what I asked for."

The CLAUDE.md discovery system (`utils/claudemd.ts`) is remarkably sophisticated. It loads files in a strict priority order:

1. **Managed memory** (`/etc/claude-code/CLAUDE.md`) — global instructions for all users, set by IT administrators
2. **User memory** (`~/.claude/CLAUDE.md`) — private global instructions for all projects
3. **Project memory** (`CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules/*.md`) — checked into the codebase
4. **Local memory** (`CLAUDE.local.md`) — private project-specific instructions, not committed

Files are loaded in reverse priority order — later files override earlier ones, and the model pays more attention to content that appears later in its context. The discovery walks upward from the current directory to the filesystem root, collecting files at each level:

```typescript
let currentDir = originalCwd
while (currentDir !== parse(currentDir).root) {
  dirs.push(currentDir)
  currentDir = dirname(currentDir)
}
// Process from root downward to CWD
for (const dir of dirs.reverse()) {
  // CLAUDE.md, .claude/CLAUDE.md, .claude/rules/*.md, CLAUDE.local.md
}
```

The reversal is key: files closer to the current directory appear later in the assembled context, giving them higher effective priority. This means a `CLAUDE.md` in your project root overrides a `CLAUDE.md` three directories up.

The system also supports `@include` directives — a CLAUDE.md file can reference other files using `@path`, `@./relative`, `@~/home`, or `@/absolute` syntax. Includes are resolved recursively up to a depth of 5, with circular reference prevention via a `processedPaths` set. Only text file extensions are allowed (a comprehensive allowlist of ~100 extensions), preventing accidental injection of binary data.

### 3.3 The System Prompt: Assembling 54K+ Characters

The `getSystemPrompt` function in `constants/prompts.ts` is the orchestrator. It returns an array of strings that, when concatenated, form the complete system prompt. The structure is deliberately split into static and dynamic halves:

```typescript
return [
  // --- Static content (cacheable) ---
  getSimpleIntroSection(outputStyleConfig),
  getSimpleSystemSection(),
  getSimpleDoingTasksSection(),
  getActionsSection(),
  getUsingYourToolsSection(enabledTools),
  getSimpleToneAndStyleSection(),
  getOutputEfficiencySection(),
  // === BOUNDARY MARKER - DO NOT MOVE OR REMOVE ===
  ...(shouldUseGlobalCacheScope() ? [SYSTEM_PROMPT_DYNAMIC_BOUNDARY] : []),
  // --- Dynamic content (registry-managed) ---
  ...resolvedDynamicSections,
].filter(s => s !== null)
```

The static sections form a substantial document covering:
- Identity and capabilities ("You are an interactive agent that helps users with software engineering tasks")
- Coding style rules ("Don't add features beyond what was asked," "Don't add error handling for impossible scenarios")
- Tool usage guidance (prefer dedicated tools over Bash, parallelize independent calls)
- Safety protocols ("Carefully consider the reversibility and blast radius of actions")
- Communication guidelines ("Go straight to the point")

The dynamic sections are managed through a registry system defined in `systemPromptSections.ts`:

```typescript
export function systemPromptSection(
  name: string,
  compute: ComputeFn,
): SystemPromptSection {
  return { name, compute, cacheBreak: false }
}

export function DANGEROUS_uncachedSystemPromptSection(
  name: string,
  compute: ComputeFn,
  _reason: string,
): SystemPromptSection {
  return { name, compute, cacheBreak: true }
}
```

The `DANGEROUS_` prefix is not hyperbole. An uncached section recomputes every turn, breaking the prompt cache. The naming convention forces developers to justify cache-breaking with a `_reason` parameter. Currently, only one section uses this: MCP instructions, because "MCP servers connect/disconnect between turns."

All other dynamic sections — session guidance, memory, environment info, language, output style, scratchpad instructions, function result clearing — are computed once and cached until `/clear` or `/compact` resets them.

### 3.4 Tool Descriptions as Dynamic Context

Tool descriptions are themselves a form of context. The `getUsingYourToolsSection` function dynamically generates guidance based on which tools are enabled:

```typescript
const providedToolSubitems = [
  `To read files use ${FILE_READ_TOOL_NAME} instead of cat, head, tail, or sed`,
  `To edit files use ${FILE_EDIT_TOOL_NAME} instead of sed or awk`,
  `To create files use ${FILE_WRITE_TOOL_NAME} instead of cat with heredoc`,
  `To search for files use ${GLOB_TOOL_NAME} instead of find or ls`,
  `To search the content of files, use ${GREP_TOOL_NAME} instead of grep or rg`,
]
```

When embedded search tools are active (an internal variant that aliases `find`/`grep` to optimized binaries), the Glob/Grep guidance is omitted entirely. When REPL mode is enabled, all file-operation guidance is stripped because the REPL's own prompt handles it. The tool descriptions literally change shape based on the runtime configuration.

### 3.5 Microcompact: Clearing Old Tool Results

The first line of defense against context overflow is **microcompact**, implemented in `services/compact/microCompact.ts`. Its job is surgical: identify old tool results (file reads, shell outputs, grep results) and replace their content with a stub marker `[Old tool result content cleared]`.

The system defines a precise set of compactable tools:

```typescript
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

Two distinct microcompact paths exist. The **time-based** path fires when the gap since the last assistant message exceeds a threshold — if the server's prompt cache has expired, the full prefix will be rewritten anyway, so clearing old results now reduces what gets rewritten. The **cached microcompact** path is more sophisticated: it uses the API's `cache_edits` mechanism to delete tool results from the cached prefix without invalidating it, tracked through a `CachedMCState` that monitors which tool results have been registered and which are eligible for deletion.

The system prompt prepares the model for this behavior:

```typescript
const SUMMARIZE_TOOL_RESULTS_SECTION =
  `When working with tool results, write down any important information you
   might need later in your response, as the original tool result may be
   cleared later.`
```

This is a remarkable instruction: the system tells the model to take notes *because its own memory will be erased*. The model must learn to distill information from tool results into its own text output, creating a self-reinforcing pattern where the model's summaries survive compaction even as the raw data disappears.

### 3.6 The Full Compaction Pipeline

When microcompact is insufficient and the context crosses the autocompact threshold, `autoCompact.ts` triggers a full conversation summary. The threshold calculation is precise:

```typescript
export function getAutoCompactThreshold(model: string): number {
  const effectiveContextWindow = getEffectiveContextWindowSize(model)
  return effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS  // 13,000 token buffer
}
```

The `effectiveContextWindow` itself subtracts reserved output tokens (20,000 for the summary itself) from the model's context window. So for a 200K model, autocompact triggers at roughly `200,000 - 20,000 - 13,000 = 167,000` tokens.

The compaction prompt (`services/compact/prompt.ts`) is itself a carefully structured document that instructs the summarizer to:

1. Chronologically analyze every message
2. Capture file names, code snippets, function signatures, and file edits
3. Record errors and their fixes
4. Document all user messages verbatim (critical for preserving feedback)
5. Track pending tasks and current work
6. Suggest a next step aligned with the user's most recent request

The summary uses `<analysis>` and `<summary>` XML blocks. The analysis block is a scratchpad that gets stripped before injection — the model reasons through the conversation in detail, then produces a condensed summary. This two-pass approach yields higher-quality summaries than a single-pass instruction.

After compaction, the system runs `postCompactCleanup` to restore critical context: recently-read files (up to 5, budget of 50,000 tokens), invoked skill definitions (capped at 5,000 tokens per skill, 25,000 total), plan files, and task state. The ordering is deterministic: boundary marker, summary messages, preserved messages, attachments, hook results.

### 3.7 Session Memory: Extracting Long-Term Facts

Before the main compaction runs, the system attempts **session memory compaction** — extracting facts worth remembering across sessions. This is configured with carefully tuned thresholds:

```typescript
export const DEFAULT_SM_COMPACT_CONFIG: SessionMemoryCompactConfig = {
  minTokens: 10_000,
  minTextBlockMessages: 5,
  maxTokens: 40_000,
}
```

The system only attempts session memory extraction when there are enough messages with actual text content (not just tool results). It preserves a configurable tail of recent messages so the conversation doesn't lose its immediate working context. The config is remotely tunable via GrowthBook, allowing Anthropic to adjust extraction aggressiveness based on fleet-wide data.

### 3.8 The Auto-Memory System (Memdir)

The `memdir/` directory implements Claude Code's persistent memory — information that survives not just compaction but entire session boundaries. The system uses a file-based architecture with a MEMORY.md entrypoint:

```typescript
export const ENTRYPOINT_NAME = 'MEMORY.md'
export const MAX_ENTRYPOINT_LINES = 200
export const MAX_ENTRYPOINT_BYTES = 25_000
```

The memory taxonomy is constrained to four types defined in `memoryTypes.ts`:

```typescript
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const
```

- **User** — role, goals, expertise level ("deep Go expertise, new to React")
- **Feedback** — corrections and confirmations ("don't mock the database in tests")
- **Project** — ongoing work context ("merge freeze begins 2026-03-05")
- **Reference** — pointers to external systems ("pipeline bugs tracked in Linear project INGEST")

The system explicitly excludes information derivable from the current project state — code patterns, architecture, git history are all discoverable via tools and should not be stored as memories. This prevents memory staleness: a saved "the auth module uses Express middleware" becomes wrong the moment someone refactors it, but "the user prefers bundled PRs over split PRs" remains stable.

The `buildMemoryLines` function generates behavioral instructions for the model, including a two-step save process (write the memory file, then update the MEMORY.md index) and guidance on when to read versus write memories. The entrypoint is truncated to prevent runaway growth, with both line (200) and byte (25KB) caps.

---

## 4. Design Patterns Catalog

### Pattern 1: Memoized Context with Explicit Invalidation

Both `getSystemContext` and `getUserContext` use `lodash/memoize` to compute once per session. The `setSystemPromptInjection` function demonstrates the invalidation path — when the injection changes, both caches are explicitly cleared:

```typescript
export function setSystemPromptInjection(value: string | null): void {
  systemPromptInjection = value
  getUserContext.cache.clear?.()
  getSystemContext.cache.clear?.()
}
```

This is preferable to time-based expiry because context assembly involves filesystem I/O (reading CLAUDE.md files) and subprocess execution (git commands). Recomputing on every turn would add hundreds of milliseconds of latency.

### Pattern 2: The Static/Dynamic Boundary

The `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` marker splits the prompt into two caching zones. Content before the boundary gets `scope: 'global'` caching (shared across users). Content after gets session-scoped caching. This enables a comment like:

```
// WARNING: Do not remove or reorder this marker without updating cache logic in:
// - src/utils/api.ts (splitSysPromptPrefix)
// - src/services/api/claude.ts (buildSystemPromptBlocks)
```

### Pattern 3: Defensive Naming (`DANGEROUS_` Prefix)

Cache-breaking sections are named with a `DANGEROUS_` prefix and require a reason string. This creates social and technical friction against casual cache-breaking — you must explain why your section needs to recompute every turn, making it easy for reviewers to challenge the decision.

### Pattern 4: Graduated Compaction

Context management uses four escalating strategies: microcompact (cheapest, clears tool results), time-based microcompact (piggybacks on cache expiry), cached microcompact (uses API cache editing), and full autocompact (summarizes the entire conversation). Each level handles a different failure mode, and the system falls through to the next level only when the current one is insufficient.

### Pattern 5: Priority-Ordered File Discovery

CLAUDE.md files load from root downward to CWD, with later files having higher effective priority. This is the CSS cascade applied to AI instructions — global rules set defaults, project rules customize, and local rules override.

### Pattern 6: Self-Documenting Context Loss

The system prompt warns the model that tool results "may be cleared later" and instructs it to "write down any important information." This is a metacognitive instruction — the system teaches the model about its own memory limitations and asks it to compensate proactively.

### Pattern 7: Circuit Breakers on Compaction

After `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` consecutive failures, autocompact stops trying. This prevents a pathological loop where the context is irrecoverably over the limit and each compaction attempt wastes an API call:

```
// BQ 2026-03-10: 1,279 sessions had 50+ consecutive failures (up to 3,272)
// in a single session, wasting ~250K API calls/day globally.
```

### Pattern 8: Head Truncation as Last Resort

When even the compaction request itself hits `prompt_too_long`, the system drops the oldest API-round groups and retries:

```typescript
export function truncateHeadForPTLRetry(
  messages: Message[],
  ptlResponse: AssistantMessage,
): Message[] | null {
  const groups = groupMessagesByApiRound(input)
  // Drop oldest groups until tokenGap is covered, or 20% as fallback
  dropCount = Math.min(dropCount, groups.length - 1) // Keep at least one
}
```

This is "lossy but unblocking" — the user's session continues even at the cost of losing some early context.

### Pattern 9: Closed Taxonomy for Memories

The memory system constrains memories to exactly four types (`user`, `feedback`, `project`, `reference`), excluding anything derivable from code. This prevents the memory from becoming a stale mirror of the codebase and focuses it on the genuinely durable facts that tools cannot rediscover.

### Pattern 10: Image Stripping for Compaction

Before sending messages for summarization, `stripImagesFromMessages` replaces image blocks with `[image]` text markers. Images cannot be meaningfully summarized by the compaction model and would cause the compaction request itself to hit context limits. The marker preserves the fact that an image was shared without consuming visual-processing tokens.

---

## 5. Best Practices Derived

### Principle 1: Treat Context as a Budget, Not a Buffer

Every byte of context should earn its place. The system prompt's `MAX_STATUS_CHARS = 2000` cap on git status, the `MAX_ENTRYPOINT_LINES = 200` cap on MEMORY.md, and the `POST_COMPACT_MAX_TOKENS_PER_FILE = 5000` cap on restored files all reflect this philosophy. Default to tight budgets and provide escape hatches (like telling the model to run `git status` via Bash for more detail).

### Principle 2: Separate Static from Dynamic, Then Cache Aggressively

The static/dynamic boundary is not just an optimization — it is an architectural constraint that shapes how features are implemented. Adding a new conditional to the static section fragments the cache exponentially. The codebase has dedicated comments tracking which PRs introduced cache-fragmenting bugs and how they were fixed.

### Principle 3: Degrade Gracefully, Never Crash

When the context overflows, the system does not error. It microcompacts, then autocompacts, then truncates heads, then circuit-breaks. Each level preserves less information but keeps the session alive. The user experience degrades gradually from "all context preserved" to "summary available" to "conversation can continue."

### Principle 4: Make the Model a Partner in Context Management

The `SUMMARIZE_TOOL_RESULTS_SECTION` instruction and the memory system's behavioral guidelines turn the model into an active participant in managing its own context. Rather than relying solely on engineering to decide what to keep and discard, the system asks the model to preemptively extract and preserve critical information.

### Principle 5: Memoize Expensive Operations, Invalidate Explicitly

Context assembly involves filesystem traversal, subprocess execution, and remote config fetching. Memoizing these results for the session's duration eliminates redundant I/O. Explicit cache clearing (via `cache.clear()`) on state changes prevents stale data without resorting to time-based polling.

### Principle 6: Use Closed Taxonomies to Prevent Drift

The four-type memory taxonomy prevents the memory system from becoming a catch-all. By explicitly defining what *should not* be stored (code patterns, architecture, file structure), the system avoids the failure mode where every fact gets saved and the memory grows unbounded.

### Principle 7: Measure Before Optimizing Compaction

Comments throughout the codebase reference specific measurements: "BQ p99 output = 4,911 tokens," "p99.99 of compact summary output being 17,387 tokens," "1,279 sessions had 50+ consecutive failures." Compaction thresholds are not guesses — they are derived from fleet-wide telemetry and adjusted via remote configuration (GrowthBook).

---

## 6. Non-Technical Translation: The Librarian Analogy

Imagine a librarian managing a reading room with a single, fixed-size desk. A researcher (the language model) sits at this desk and can only work with the materials physically on it. The librarian's job is to ensure the researcher always has the right materials, even though the desk cannot hold everything the researcher has ever seen.

**Opening the session** is like the researcher arriving in the morning. The librarian places the house rules on the desk (system prompt), a summary of the researcher's preferences from previous visits (CLAUDE.md files and auto-memory), and a snapshot of what's currently on the shelves (git status). These materials stay on the desk for the entire day.

**Each question** the researcher asks requires the librarian to fetch materials — books (file reads), reference cards (grep results), phone call notes (shell command outputs). Each fetched item goes on the desk. The desk gets fuller with each question.

**Microcompact** is the librarian replacing old reference cards with sticky notes summarizing their key findings. The card said "searched 47 files, found matches in auth.ts:142, auth.ts:267, middleware.ts:89." The sticky note says "checked — relevant code in auth.ts and middleware.ts." The detailed content is gone, but the essential finding is preserved.

**Autocompact** happens when even the sticky notes are not enough. The librarian asks the researcher to dictate a comprehensive summary of everything they have worked on so far. Then the librarian clears the entire desk, places the summary front and center, and restores only the five most recently consulted books. The researcher can keep working from the summary, but the raw materials from earlier in the day are gone.

**Session memory** is the librarian's private notebook. Before clearing the desk, the librarian jots down durable facts: "This researcher prefers bundled PRs," "The auth module rewrite is driven by compliance, not tech debt." These notes survive desk clearings and even survive the researcher going home and coming back tomorrow.

**The cache boundary** is a velvet rope down the middle of the desk. Materials to the left of the rope are standard — the same house rules every researcher gets. Materials to the right are personalized. When a new researcher sits down, the librarian only needs to change the right side. Moving a personalized item to the left side would force the librarian to maintain separate left-side arrangements for every researcher.

---

## 7. Connections

### To Previous Lessons

**Lesson 1 (30,000-Foot View):** We identified the system prompt as the "personality" of the harness. Now we see exactly how that personality is constructed — a 54K+ character document assembled from ~15 section generators, split at a cache boundary, with both cached and volatile sections.

**Lesson 2 (Startup and Initialization):** The memoized `getGitStatus`, `getSystemContext`, and `getUserContext` functions run during initialization. The `setCachedClaudeMdContent` call in `getUserContext` bridges to the YOLO classifier from bootstrap — the cache exists specifically to break what would otherwise be a circular import.

**Lesson 3 (State Management):** The `systemPromptSectionCache` in bootstrap state and the `AutoCompactTrackingState` type demonstrate how context management state is threaded through the application. The `markPostCompaction` flag in bootstrap state coordinates between compaction and the main query loop.

**Lesson 4 (The Type System):** The `MemoryFileInfo` type with its `contentDiffersFromDisk` flag and `MemoryType` union (`'Managed' | 'User' | 'Project' | 'Local' | 'AutoMem' | 'TeamMem'`) show how the type system enforces the file discovery hierarchy.

**Lesson 5 (The Tool Abstraction):** Tool descriptions are themselves context — `getUsingYourToolsSection` dynamically generates instructions based on `enabledTools`. The `COMPACTABLE_TOOLS` set in microcompact.ts determines which tool results can be cleared, directly coupling the tool registry to context management.

**Lesson 7 (The Permission System):** The `shouldIncludeGitInstructions()` check in `getSystemContext` and `isSettingSourceEnabled('projectSettings')` in CLAUDE.md discovery show how permissions gate context injection. A disabled setting source means entire categories of CLAUDE.md files are silently skipped.

**Lesson 8 (The Agent Tool):** Subagents receive a reduced context. The `cachedMicrocompactPath` explicitly checks `isMainThreadSource(querySource)` to prevent forked agents from corrupting the main thread's microcompact state. Session memory extraction is suppressed for the `session_memory` and `compact` query sources to prevent recursion.

**Lesson 9 (The Query Loop):** The query loop calls `microcompactMessages` before every API request and `autoCompactIfNeeded` after every response. The `shouldAutoCompact` function is the bridge between the query loop's turn counter and the compaction pipeline's threshold logic.

### To Future Lessons

**Lesson 11 (The API Client):** The system prompt's `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` directly controls how `buildSystemPromptBlocks` in the API client splits content for caching. The `cache_edits` mechanism used by cached microcompact is an API-level feature that the client must support.

**Lesson 12 (Skills and Commands):** Skills are re-injected post-compaction with per-skill token budgets (`POST_COMPACT_MAX_TOKENS_PER_SKILL = 5000`). The `/compact` command is a user-facing entry point into the same `compactConversation` function that autocompact uses, but with different parameters (manual vs. auto trigger, custom instructions support).

---

## 8. Discussion Questions

**Question 1:** The system prompt tells the model to "write down any important information you might need later" because tool results will be cleared. This creates a dependency on model behavior for system correctness. What happens if the model fails to take notes? How could you make context preservation more robust without relying on the model's cooperation?

**Question 2:** The `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` creates a strong architectural constraint: any new feature that adds conditional content must decide which side of the boundary it belongs on. How would you evaluate whether a new system prompt section should be static (pre-boundary) or dynamic (post-boundary)? What are the cost implications of getting this wrong?

**Question 3:** The memory system excludes information "derivable from the current project state" (code patterns, architecture, file structure). But some derivable information is expensive to re-derive — a complex build system's quirks, for example. Where should the line be drawn between "store it as memory" and "rediscover it each session"?

**Question 4:** Claude Code's compaction pipeline performs a lossy compression of the conversation. In what ways could this lossiness cause the model to make errors it would not have made with full context? Design a test that would detect compaction-induced regressions.

**Question 5:** The CLAUDE.md priority system (Managed > User > Project > Local, with later = higher priority) mirrors CSS cascade rules. What are the failure modes of this approach? Consider a scenario where a project CLAUDE.md contains instructions that conflict with a managed CLAUDE.md — how should the system handle the conflict, and how does it actually handle it?

---

## 9. Hands-On Exercise

### Part 1: Map the Context Assembly Pipeline

Trace the full lifecycle of a system prompt for a fresh Claude Code session. Starting from `getSystemPrompt` in `constants/prompts.ts`, create a diagram (textual or visual) showing:

- Which functions are called and in what order
- Which results are memoized vs. recomputed each turn
- Where the static/dynamic boundary falls
- How the final string array is assembled

Annotate each section with its approximate token cost (use the `roughTokenCountEstimation` function's heuristic: character count divided by 4).

### Part 2: Simulate a Compaction Decision

Given the following scenario:
- Model: `claude-sonnet-4-6` (200K context window)
- Current token usage: 178,000 tokens
- `AUTOCOMPACT_BUFFER_TOKENS = 13,000`
- `MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20,000`

Calculate:
1. The effective context window size
2. The autocompact threshold
3. Whether autocompact should trigger
4. How much headroom remains after compaction if the summary is 15,000 tokens

### Part 3: Build a CLAUDE.md Discovery Simulator

Write a script (in any language) that simulates the CLAUDE.md discovery algorithm. Given a directory tree like:

```
/home/user/projects/myapp/src/components/
```

Your script should identify all directories that would be checked for CLAUDE.md files, in the correct order (root to CWD), and list which file types (Managed, User, Project, Local, rules) would be searched at each level. Include handling for `--bare` mode and `--add-dir` arguments.

### Part 4: Analyze a Compaction Summary

Read the `BASE_COMPACT_PROMPT` in `services/compact/prompt.ts`. The prompt requires nine specific sections in the summary. Design an automated validator that checks whether a compaction summary actually includes all nine sections. Consider: what would you do if section 9 ("Optional Next Step") contains a task that was already completed in the conversation? How could you detect and flag this?

---

## 10. Key Takeaways

- **Context assembly is a layered pipeline** with three tiers: system context (git/environment, computed once), user context (CLAUDE.md files and memory, computed once), and dynamic context (conversation history, growing unboundedly). Each layer has distinct caching characteristics and invalidation triggers.

- **The static/dynamic boundary in the system prompt is load-bearing architecture.** Everything before the `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` marker can be cached globally across users. Moving a single runtime conditional before this boundary can fragment the cache exponentially, as documented by multiple bug-fix PRs in the codebase.

- **Compaction is a four-stage graduated pipeline:** microcompact clears individual tool results, time-based microcompact piggybacks on cache expiry, cached microcompact uses API cache editing to avoid invalidation, and autocompact summarizes the entire conversation. Each stage is cheaper and less lossy than the next, and the system only escalates when necessary.

- **The model is an active participant in context management.** The system prompt instructs the model to take notes from tool results before they are cleared, and the memory system asks the model to distill durable facts into categorized files. This metacognitive delegation is not a nice-to-have — it is a correctness requirement for long sessions.

- **CLAUDE.md discovery implements a CSS-like cascade** from managed (enterprise) through user (global personal) through project (repo-specific) to local (private per-project), with files closer to the working directory having higher priority. The `@include` directive, glob-based conditional rules, and HTML comment stripping add flexibility without breaking the priority model.

- **Every constant in the compaction system is empirically derived.** The 13,000-token autocompact buffer, the 20,000-token summary reserve, the 3-failure circuit breaker, the 2,000-character git status cap — each traces back to fleet-wide telemetry (BigQuery analyses referenced in comments) and is remotely tunable via GrowthBook for continuous optimization.

- **The memory system uses a closed four-type taxonomy** (user, feedback, project, reference) that explicitly excludes code-derivable information. This design prevents memory staleness and keeps the memory focused on the class of facts that tools alone cannot rediscover: human preferences, project context, and external system pointers.
