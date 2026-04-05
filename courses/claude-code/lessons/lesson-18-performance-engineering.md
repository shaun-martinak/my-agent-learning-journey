# Lesson 18: Performance Engineering -- Making AI Feel Fast

**Module V: Advanced Patterns & Best Practices**
**Core Question:** How do you make a system that talks to a slow API feel responsive?

---

## 1. OPENING HOOK

The most important API call in Claude Code takes between three and thirty seconds. That is the time from when the user presses Enter to when Claude's first token begins streaming back. No amount of caching, parallelism, or algorithmic optimization on the client side can change that number. The server needs to process a system prompt, dozens of tool schemas, potentially hundreds of conversation turns, and then generate a response token by token. The round trip is irreducible. And yet Claude Code feels fast. Users report that it "just works," that it is responsive, that it does not waste their time. This perception is not accidental. It is the result of a systematic performance engineering effort that touches every layer of the system, from the first byte of the entry point to the last pixel of the terminal frame.

Performance engineering for an AI-powered CLI is a fundamentally different discipline than performance engineering for a web server or a database. The bottleneck is not CPU or memory or I/O in any traditional sense -- it is the human's perception of time. A 200-millisecond startup delay is invisible. A 500-millisecond delay is noticeable. A one-second delay breaks flow. And between keystrokes and API responses, there are hundreds of milliseconds of dead time that the system can either waste or exploit. The art is in exploiting every one of them: launching subprocesses during import evaluation, warming TCP connections while the user types, executing tools before the model finishes streaming, and rendering partial results as they arrive rather than waiting for completion.

This lesson examines the full spectrum of performance techniques in the Claude Code codebase. We will trace a request from startup profiling through parallel prefetching, lazy loading, streaming execution, prompt cache optimization, token budget management, and terminal rendering performance. Each technique is grounded in real code, with real measurements and real tradeoffs. Together, they form a coherent philosophy: the system should never make the user wait for something that could have been done earlier, and it should never compute something that will not be needed.

---

## 2. CONCEPTUAL FOUNDATION

### The Perception Budget

Every interactive system has a perception budget -- the total latency the user will tolerate before their attention drifts or their frustration mounts. For a CLI tool, this budget is roughly 100 milliseconds for keystroke response, 200 milliseconds for startup, and perhaps 10 seconds for an AI response before the user starts wondering if something is broken. Claude Code's performance strategy is organized around these thresholds. Startup must be imperceptible. Input must be captured even before the REPL exists. And during the multi-second API call, the system must provide continuous visual feedback that work is happening.

### Overlap, Do Not Serialize

The single most impactful principle in the codebase is overlapping I/O operations rather than serializing them. A naive startup sequence would be: load modules, read configuration, check authentication, resolve git status, connect to the API, and then accept user input. Each step waits for the previous one. In Claude Code, these operations are shattered into independent tasks that run concurrently. MDM (Mobile Device Management) subprocess reads are launched during import evaluation -- before the main function even begins. Keychain prefetches fire in the module preamble. The API TCP+TLS handshake happens during initialization. Git status, user context, tips, file counts, and analytics gates are all prefetched after the first render, while the user is still composing their prompt. The key insight is that the user's typing time is free compute time, and every millisecond of it should be used.

### The Cost Hierarchy

Not all computations are equal. The codebase implicitly organizes operations by cost:

- **Free**: anything that can overlap with user typing or API streaming (prefetches, preconnects, background git commands)
- **Cheap**: integer comparisons, memoized lookups, cached values (~microseconds)
- **Moderate**: JSON serialization, schema validation, token estimation (~milliseconds)
- **Expensive**: subprocess spawning, file system traversal, API calls (~tens to hundreds of milliseconds)
- **Dominant**: API round trips (~seconds)

The performance strategy moves as much work as possible from expensive categories into the free category by rescheduling it to overlap with dominant-cost operations. When overlap is impossible, the strategy is to make operations cheaper through memoization, lazy evaluation, and dead code elimination.

### Measure Everything, Pay for Nothing

A performance system that cannot measure itself is flying blind. Claude Code includes a startup profiler that measures every phase of initialization to sub-millisecond precision, an FPS tracker that records terminal rendering frame times, and a prompt cache break detector that diagnoses when the API's prompt cache is invalidated. But measurement itself has a cost, and the system is careful to avoid the observer effect. The startup profiler is a no-op for 99.5% of external users (only 0.5% are sampled). The FPS tracker stores raw durations in a flat array with zero allocations per frame. The cache break detector uses lazy computation -- diffable content strings are only built if a break is actually detected. This discipline -- measure everything in principle, pay for nothing in practice -- runs through the entire codebase.

---

## 3. DEEP DIVE -- CODE WALKTHROUGH

### 3.1 Startup Profiling: Measuring Every Millisecond

The startup profiler (`utils/startupProfiler.ts`) wraps Node.js's built-in `performance.mark()` API with a two-tier sampling system:

```typescript
// Module-level state - decided once at module load
const DETAILED_PROFILING = isEnvTruthy(process.env.CLAUDE_CODE_PROFILE_STARTUP)

// Sampling for Statsig logging: 100% ant, 0.5% external
const STATSIG_SAMPLE_RATE = 0.005
const STATSIG_LOGGING_SAMPLED =
  process.env.USER_TYPE === 'ant' || Math.random() < STATSIG_SAMPLE_RATE

const SHOULD_PROFILE = DETAILED_PROFILING || STATSIG_LOGGING_SAMPLED
```

The design is notable for what it eliminates. The `SHOULD_PROFILE` flag is computed once at module load. Every subsequent `profileCheckpoint()` call begins with `if (!SHOULD_PROFILE) return` -- a single boolean check that costs effectively nothing. For the 99.5% of external users not sampled, the profiler is truly zero-cost, not just low-cost.

When profiling is active, the system tracks named phases that map directly to the startup sequence:

```typescript
const PHASE_DEFINITIONS = {
  import_time: ['cli_entry', 'main_tsx_imports_loaded'],
  init_time: ['init_function_start', 'init_function_end'],
  settings_time: ['eagerLoadSettings_start', 'eagerLoadSettings_end'],
  total_time: ['cli_entry', 'main_after_run'],
} as const
```

These phase names reveal the engineering team's priorities: import time, init time, settings time, and total time are the four numbers they watch. Memory snapshots (via `process.memoryUsage()`) are captured alongside timing marks, but only in detailed mode -- memory measurement is expensive and reserved for developer debugging, never sampled to analytics.

### 3.2 Parallel Prefetching: The Import-Time Trick

The most unusual performance technique in the codebase is import-time side effects. The very first lines of `main.tsx` are:

```typescript
import { profileCheckpoint, profileReport } from './utils/startupProfiler.js';
profileCheckpoint('main_tsx_entry');

import { startMdmRawRead } from './utils/settings/mdm/rawRead.js';
startMdmRawRead();

import { ensureKeychainPrefetchCompleted, startKeychainPrefetch }
  from './utils/secureStorage/keychainPrefetch.js';
startKeychainPrefetch();
```

These are not normal imports. They are interleaved with function calls because JavaScript modules are evaluated sequentially -- each `import` statement causes the imported module (and all its transitive dependencies) to be fully evaluated before the next statement runs. By placing `startMdmRawRead()` after its import but before the remaining ~135ms of subsequent imports, the MDM subprocess (which calls `plutil` on macOS or reads the Windows registry) runs in parallel with module evaluation. The keychain prefetch similarly fires two macOS keychain reads concurrently, eliminating ~65ms of sequential `security find-generic-password` calls that would otherwise happen during settings initialization.

The comment in the source is explicit about this: "These side-effects must run before all other imports: 1. profileCheckpoint marks entry before heavy module evaluation begins 2. startMdmRawRead fires MDM subprocesses so they run in parallel with the remaining ~135ms of imports below 3. startKeychainPrefetch fires both macOS keychain reads in parallel."

After the REPL renders, a second wave of prefetches fires from `startDeferredPrefetches()`:

```typescript
export function startDeferredPrefetches(): void {
  if (isEnvTruthy(process.env.CLAUDE_CODE_EXIT_AFTER_FIRST_RENDER) ||
      isBareMode()) {
    return;
  }

  // Process-spawning prefetches (consumed at first API call, user is still typing)
  void initUser();
  void getUserContext();
  prefetchSystemContextIfSafe();
  void getRelevantTips();
  void countFilesRoundedRg(getCwd(), AbortSignal.timeout(3000), []);

  // Analytics and feature flag initialization
  void initializeAnalyticsGates();
  void prefetchOfficialMcpUrls();
  void refreshModelCapabilities();

  // File change detectors deferred from init() to unblock first render
  void settingsChangeDetector.initialize();
  void skillChangeDetector.initialize();
}
```

Every call is `void`-prefixed -- fire-and-forget promises whose results are consumed later through memoized accessors. The function explicitly skips all prefetching in `--bare` mode (scripted `-p` calls) because there is no "user is typing" window to hide the work in -- every millisecond of prefetching is pure overhead on the critical path.

### 3.3 API Preconnect: Warming the Connection Pool

TCP + TLS handshakes cost 100-200ms, and they normally block inside the first API call. The preconnect module (`utils/apiPreconnect.ts`) eliminates this by firing a lightweight HEAD request during initialization:

```typescript
export function preconnectAnthropicApi(): void {
  if (fired) return
  fired = true

  // Skip if using a cloud provider, proxy, mTLS, or unix socket
  if (isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) || /* ... */) return
  if (process.env.HTTPS_PROXY || /* ... */) return

  const baseUrl =
    process.env.ANTHROPIC_BASE_URL || getOauthConfig().BASE_API_URL

  void fetch(baseUrl, {
    method: 'HEAD',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {})
}
```

The choice of `HEAD` is deliberate: no response body means the connection enters the keep-alive pool immediately after headers arrive. Bun's global connection pool means the real API request reuses this warmed connection. The function is carefully guarded: it skips when a proxy, mTLS, or Unix socket is configured because the SDK's custom dispatcher uses a different connection pool. It skips cloud providers (Bedrock, Vertex, Foundry) because they use different endpoints and authentication. And it fires after `applyExtraCACertsFromConfig()` so the TLS certificate store is finalized -- an earlier call site was removed because it ran before settings loaded, which would warm the wrong pool.

### 3.4 Early Input Capture: Never Drop a Keystroke

Users often type `claude` and immediately start typing their prompt. Without intervention, those early keystrokes would be lost during the ~200ms between process start and REPL initialization. The early input module (`utils/earlyInput.ts`) prevents this:

```typescript
export function startCapturingEarlyInput(): void {
  if (!process.stdin.isTTY || isCapturing ||
      process.argv.includes('-p') || process.argv.includes('--print')) {
    return
  }

  isCapturing = true
  earlyInputBuffer = ''

  try {
    process.stdin.setEncoding('utf8')
    process.stdin.setRawMode(true)
    process.stdin.ref()

    readableHandler = () => {
      let chunk = process.stdin.read()
      while (chunk !== null) {
        if (typeof chunk === 'string') processChunk(chunk)
        chunk = process.stdin.read()
      }
    }
    process.stdin.on('readable', readableHandler)
  } catch {
    isCapturing = false
  }
}
```

The module sets stdin to raw mode and buffers keystrokes, handling Ctrl+C (immediate exit with code 130), Ctrl+D (EOF), and backspace (grapheme-cluster-aware deletion) correctly. When the REPL becomes ready, it calls `consumeEarlyInput()` to retrieve the buffer and inject it into the input field. The user never notices the handoff.

### 3.5 Streaming Tool Execution: Overlap Model Output with Tool Work

Perhaps the most impactful runtime optimization is the `StreamingToolExecutor` (`services/tools/StreamingToolExecutor.ts`). When Claude decides to use tools, the response streams token by token. Without streaming execution, the system would wait for the entire response to finish, then execute all tools sequentially. With it, tools begin executing as soon as their `tool_use` blocks are fully received -- while the model is still generating output for subsequent tool calls:

```typescript
export class StreamingToolExecutor {
  private tools: TrackedTool[] = []

  addTool(block: ToolUseBlock, assistantMessage: AssistantMessage): void {
    // ... validation and setup ...
    this.tools.push({
      id: block.id, block, assistantMessage,
      status: 'queued',
      isConcurrencySafe,
      pendingProgress: [],
    })
    void this.processQueue()
  }

  private canExecuteTool(isConcurrencySafe: boolean): boolean {
    const executingTools = this.tools.filter(t => t.status === 'executing')
    return (
      executingTools.length === 0 ||
      (isConcurrencySafe && executingTools.every(t => t.isConcurrencySafe))
    )
  }
}
```

The concurrency model is carefully designed. Tools declare whether they are "concurrency-safe" -- meaning they can run in parallel with other concurrency-safe tools without interference. File reads are safe; file writes are not. When a non-concurrent tool is encountered, it waits for all in-flight tools to complete. Results are buffered and emitted in the original order, preserving the model's intended sequence regardless of execution timing.

The integration with `query.ts` shows how this works in practice. During streaming, as each `tool_use` block arrives:

```typescript
if (streamingToolExecutor && !toolUseContext.abortController.signal.aborted) {
  for (const toolBlock of msgToolUseBlocks) {
    streamingToolExecutor.addTool(toolBlock, message)
  }
}

// Yield completed results immediately
for (const result of streamingToolExecutor.getCompletedResults()) {
  if (result.message) {
    yield result.message
    // ... normalize and collect for next turn
  }
}
```

The practical effect: if Claude calls three file reads in parallel, all three subprocess spawns happen during streaming, not after. For a typical multi-tool turn, this saves seconds.

### 3.6 Tool Sorting for Prompt Cache Stability

Claude's API implements server-side prompt caching: when the same prefix of system prompt + tools + messages is sent in consecutive requests, the server can skip re-processing the cached portion. But this caching is prefix-sensitive -- if a single tool moves position in the list, the entire cache downstream of that point is invalidated.

The `assembleToolPool` function in `tools.ts` addresses this directly:

```typescript
export function assembleToolPool(
  permissionContext: ToolPermissionContext,
  mcpTools: Tools,
): Tools {
  const builtInTools = getTools(permissionContext)
  const allowedMcpTools = filterToolsByDenyRules(mcpTools, permissionContext)

  // Sort each partition for prompt-cache stability, keeping built-ins
  // as a contiguous prefix.
  const byName = (a: Tool, b: Tool) => a.name.localeCompare(b.name)
  return uniqBy(
    [...builtInTools].sort(byName).concat(allowedMcpTools.sort(byName)),
    'name',
  )
}
```

The sort is lexicographic by name and maintains two partitions: built-in tools first (sorted), then MCP tools (sorted). The comment explains why: "The server's claude_code_system_cache_policy places a global cache breakpoint after the last prefix-matched built-in tool; a flat sort would interleave MCP tools into built-ins and invalidate all downstream cache keys whenever an MCP tool sorts between existing built-ins." This is a textbook example of a performance optimization that is invisible to the user but saves real money on API costs.

### 3.7 Prompt Cache Break Detection

Complementing the stable-sort optimization is a sophisticated detection system (`services/api/promptCacheBreakDetection.ts`) that monitors for unexpected cache invalidation. The system works in two phases:

**Phase 1 (pre-call)**: `recordPromptState()` snapshots everything that could affect the server-side cache key -- system prompt hash, tool schema hash, cache control hash, per-tool hashes, model, fast mode, beta headers, effort value, and more:

```typescript
type PreviousState = {
  systemHash: number
  toolsHash: number
  cacheControlHash: number
  toolNames: string[]
  perToolHashes: Record<string, number>
  systemCharCount: number
  model: string
  fastMode: boolean
  globalCacheStrategy: string
  betas: string[]
  // ... and many more fields
}
```

**Phase 2 (post-call)**: `checkResponseForCacheBreak()` compares the API response's `cache_read_input_tokens` against the previous call's value. If it drops more than 5% AND more than 2,000 tokens, a cache break is detected. The pending changes from phase 1 are used to explain why:

```typescript
const tokenDrop = prevCacheRead - cacheReadTokens
if (cacheReadTokens >= prevCacheRead * 0.95 ||
    tokenDrop < MIN_CACHE_MISS_TOKENS) {
  state.pendingChanges = null
  return  // No break detected
}

// Build explanation from pending changes
if (changes.modelChanged) parts.push(`model changed (...)`)
if (changes.systemPromptChanged) parts.push(`system prompt changed`)
if (changes.toolSchemasChanged) parts.push(`tools changed (...)`)
```

The per-tool hash tracking is a recent refinement -- 77% of tool-schema cache breaks are caused by a single tool's description changing (typically AgentTool or SkillTool, which embed dynamic agent/command lists), and per-tool hashes let the system name which one.

When no client-side change explains the break, the system checks the time gap: breaks after 5 minutes suggest 5-minute TTL expiry; breaks after 1 hour suggest 1-hour TTL expiry; breaks under 5 minutes with no changes are labeled "likely server-side" -- the analysis found ~90% of unexplained breaks in this category are routing/eviction artifacts.

### 3.8 Auto-Compaction: Staying Within the Token Budget

The auto-compaction system (`services/compact/autoCompact.ts`) prevents context window overflow by summarizing the conversation when it grows too large. The threshold calculation reveals the engineering tradeoffs:

```typescript
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000
const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000

export function getEffectiveContextWindowSize(model: string): number {
  const reservedTokensForSummary = Math.min(
    getMaxOutputTokensForModel(model),
    MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  )
  let contextWindow = getContextWindowForModel(model, getSdkBetas())
  return contextWindow - reservedTokensForSummary
}

export function getAutoCompactThreshold(model: string): number {
  return getEffectiveContextWindowSize(model) - AUTOCOMPACT_BUFFER_TOKENS
}
```

For a 200K context window, the effective limit is 200,000 - 20,000 (reserved for compaction output) - 13,000 (buffer) = 167,000 tokens. The `tokenCountWithEstimation` function provides the current count by combining the last API response's actual usage with rough estimates for messages added since:

```typescript
export function tokenCountWithEstimation(messages: readonly Message[]): number {
  // Find the last message with actual API usage data
  // Walk back to include ALL interleaved tool results from parallel calls
  // Return actual_usage + rough_estimate_of_new_messages
}
```

A circuit breaker (`MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`) prevents runaway compaction attempts. BigQuery analysis revealed 1,279 sessions with 50+ consecutive failures, wasting ~250K API calls per day globally. The circuit breaker was a one-line fix with an outsized impact.

### 3.9 The Deferred Tool System: Loading Only What's Needed

When MCP servers contribute many tools (30, 50, or 100+), sending every tool's full schema in every API request inflates the prompt and wastes cache space. The deferred tool system solves this by sending only tool names (not schemas) for tools the model is unlikely to need, then loading full schemas on demand via `ToolSearchTool`:

```typescript
export function isDeferredTool(tool: Tool): boolean {
  // Explicit opt-out: _meta['anthropic/alwaysLoad']
  if (tool.alwaysLoad === true) return false
  // MCP tools are always deferred
  if (tool.isMcp === true) return true
  // Never defer ToolSearch itself
  // Built-in tools with shouldDefer flag
  return tool.shouldDefer === true
}
```

The `ToolSearchTool` itself uses memoized descriptions and pre-compiled regex patterns for efficient keyword search:

```typescript
function compileTermPatterns(terms: string[]): Map<string, RegExp> {
  const patterns = new Map<string, RegExp>()
  for (const term of terms) {
    if (!patterns.has(term)) {
      patterns.set(term, new RegExp(`\\b${escapeRegExp(term)}\\b`))
    }
  }
  return patterns
}
```

The cache is invalidated only when the set of deferred tools changes. For the common case (same MCP servers across turns), the memoized descriptions are reused with zero recomputation.

### 3.10 Feature-Gated Dead Code Elimination

The `feature()` function from `bun:bundle` is not a runtime feature flag -- it is a compile-time constant that enables dead code elimination:

```typescript
const SleepTool =
  feature('PROACTIVE') || feature('KAIROS')
    ? require('./tools/SleepTool/SleepTool.js').SleepTool
    : null

const SnipTool = feature('HISTORY_SNIP')
  ? require('./tools/SnipTool/SnipTool.js').SnipTool
  : null
```

When `feature('KAIROS')` is `false` at build time, the entire `require()` and its transitive module graph are eliminated from the bundle. The external build of Claude Code strips all Anthropic-internal tools, reducing bundle size and startup time. This is not tree-shaking (which operates on unused exports); it is conditional elimination that removes entire code paths including their side effects.

The pattern extends to runtime guards. In `shouldAutoCompact`, a `feature('CONTEXT_COLLAPSE')` gate wraps a check for the `marble_origami` query source -- an internal context-agent. In external builds, the string `marble_origami` never appears, and the entire branch is eliminated.

### 3.11 Terminal Rendering Performance

The terminal rendering system (Lesson 13 covered the architecture; here we focus on performance) uses several techniques to maintain 60fps:

**Packed Int32 arrays**: Each cell in the screen buffer is stored as two Int32 values instead of a JavaScript object, eliminating GC pressure for a 200x120 screen (24,000 would-be objects):

```typescript
// Screen uses a packed Int32Array instead of Cell objects
// Cell data: word0 = charId, word1 = styleId[31:17] | hyperlinkId[16:2] | width[1:0]
```

**String interning**: The `CharPool` uses an ASCII fast-path -- a direct `Int32Array` lookup for code points under 128, avoiding `Map.get()` for the common case:

```typescript
intern(char: string): number {
  if (char.length === 1) {
    const code = char.charCodeAt(0)
    if (code < 128) {
      const cached = this.ascii[code]!
      if (cached !== -1) return cached
      // ... intern and return
    }
  }
  return this.stringMap.get(char) ?? /* intern */
}
```

**Damage tracking**: Screens track a bounding box of modified cells (`damage`). The `diffEach` function only scans this region, skipping unchanged portions of the screen entirely. For a typical incremental update (new streaming token appended to output), the damage region might be 80x1 cells instead of 80x50.

**Style transition caching**: The `StylePool.transition()` method caches the ANSI escape sequence needed to transition between any two style IDs. After the first frame, common transitions (plain text to bold, code to plain) are served from cache with zero string allocation:

```typescript
transition(fromId: number, toId: number): string {
  if (fromId === toId) return ''
  const key = fromId * 0x100000 + toId
  let str = this.transitionCache.get(key)
  if (str === undefined) {
    str = ansiCodesToString(diffAnsiCodes(this.get(fromId), this.get(toId)))
    this.transitionCache.set(key, str)
  }
  return str
}
```

**FPS tracking**: The `FpsTracker` class records frame durations with zero overhead -- a flat number array, no objects, no timestamps beyond `performance.now()`:

```typescript
export class FpsTracker {
  private frameDurations: number[] = []
  private firstRenderTime: number | undefined
  private lastRenderTime: number | undefined

  record(durationMs: number): void {
    const now = performance.now()
    if (this.firstRenderTime === undefined) this.firstRenderTime = now
    this.lastRenderTime = now
    this.frameDurations.push(durationMs)
  }

  getMetrics(): FpsMetrics | undefined {
    // Average FPS from total frames / total time
    // Low 1% FPS from p99 frame duration
    const sorted = this.frameDurations.slice().sort((a, b) => b - a)
    const p99Index = Math.max(0, Math.ceil(sorted.length * 0.01) - 1)
    const p99FrameTimeMs = sorted[p99Index]!
    const low1PctFps = p99FrameTimeMs > 0 ? 1000 / p99FrameTimeMs : 0
    // ...
  }
}
```

The "low 1% FPS" metric (borrowed from gaming benchmarks) is particularly useful for detecting jank -- a single dropped frame is invisible in average FPS but shows up clearly in the p99.

### 3.12 Native Modules for Critical Paths

For performance-critical operations where JavaScript is too slow, Claude Code delegates to native binaries. The most prominent example is ripgrep (`utils/ripgrep.ts`):

```typescript
const getRipgrepConfig = memoize((): RipgrepConfig => {
  // Try system ripgrep if user wants it
  if (userWantsSystemRipgrep) {
    const { cmd: systemPath } = findExecutable('rg', [])
    if (systemPath !== 'rg') {
      return { mode: 'system', command: 'rg', args: [] }
    }
  }

  // In bundled mode, ripgrep is statically compiled into bun-internal
  if (isInBundledMode()) {
    return {
      mode: 'embedded',
      command: process.execPath,
      args: ['--no-config'],
      argv0: 'rg',
    }
  }

  // Fallback: vendor directory
  return { mode: 'builtin', command: rgPath, args: [] }
})
```

Three tiers of ripgrep resolution: system-installed (user preference), embedded in the Bun binary (zero-latency, no subprocess spawn), or vendored per-platform binary. The embedded mode uses the argv0 trick -- spawning the process itself with `argv[0]` set to `rg`, causing the Bun runtime to dispatch to its statically compiled ripgrep code. This eliminates subprocess spawn overhead entirely for the most common search operation.

The memoization is critical: `getRipgrepConfig` runs once and caches the result. Subsequent calls to `ripgrepCommand()` are a single function call returning cached values.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Sampling-Based Instrumentation

**Problem**: Detailed performance measurement is expensive but data is essential.
**Solution**: Decide once at startup whether to measure, then gate all checkpoints on a single boolean.
**Key Insight**: The `if (!SHOULD_PROFILE) return` pattern is almost free -- a single boolean check per checkpoint, zero cost for unsampled users. 100% sampling for internal users, 0.5% for external, adjustable without code changes.
**Example**: `startupProfiler.ts` -- module-level `SHOULD_PROFILE` flag controls all profiling.

### Pattern 2: Import-Time Side Effects for I/O Overlap

**Problem**: Module evaluation blocks the event loop; subprocess I/O could overlap with it.
**Solution**: Interleave `import` statements with fire-and-forget subprocess launches.
**Key Insight**: JavaScript's sequential module evaluation creates a natural "dead time" window. Placing `startMdmRawRead()` between imports turns 135ms of blocked CPU time into concurrent I/O time.
**Example**: `main.tsx` lines 1-20 -- MDM reads and keychain prefetches during import evaluation.

### Pattern 3: Two-Phase Initialization

**Problem**: Some setup is critical for first render; some is only needed at first API call.
**Solution**: Split initialization into a fast path (before render) and deferred path (after render).
**Key Insight**: The user's typing time is free compute time. Prefetching user context, git status, and tips after the REPL appears hides their cost entirely.
**Example**: `startDeferredPrefetches()` fires 10+ async operations after the REPL renders.

### Pattern 4: Connection Pool Warming

**Problem**: TCP+TLS handshake adds 100-200ms to the first API call.
**Solution**: Fire a lightweight HEAD request during init to warm the connection pool.
**Key Insight**: Bun's global keep-alive pool means a warmed connection is reused by the real request. HEAD has no response body, so the connection enters the pool immediately.
**Example**: `apiPreconnect.ts` -- fire-and-forget fetch with 10s abort timeout.

### Pattern 5: Streaming Work Overlap

**Problem**: Tools execute only after the model finishes generating, wasting the streaming window.
**Solution**: Execute tools as their blocks complete during streaming, not after.
**Key Insight**: Concurrency safety annotations let safe tools (reads) run in parallel while unsafe tools (writes) serialize. Results buffer in order regardless of execution timing.
**Example**: `StreamingToolExecutor` -- addTool/processQueue/getCompletedResults pipeline.

### Pattern 6: Deterministic Ordering for Cache Stability

**Problem**: Tool list reordering invalidates the server-side prompt cache, costing money and latency.
**Solution**: Sort tools lexicographically by name within partitioned groups (built-in, then MCP).
**Key Insight**: The server's cache is prefix-sensitive. A stable sort means the prefix is identical across requests, maximizing cache hit rates.
**Example**: `assembleToolPool()` -- `sort(byName)` on each partition, then `concat`.

### Pattern 7: Lazy Schema Construction

**Problem**: Zod schema objects are expensive to construct, and most tools are never invoked.
**Solution**: Wrap schema factories in a `lazySchema` helper that constructs on first access.
**Key Insight**: `(cached ??= factory())` -- eight characters that defer potentially expensive schema compilation from import time to first use.
**Example**: `lazySchema.ts` -- used by every tool's `inputSchema` and `outputSchema`.

```typescript
export function lazySchema<T>(factory: () => T): () => T {
  let cached: T | undefined
  return () => (cached ??= factory())
}
```

### Pattern 8: Memoized Expensive Computations

**Problem**: Git status, system context, and user context are expensive but rarely change.
**Solution**: Wrap async computations in lodash `memoize` with explicit cache-clearing on invalidation.
**Key Insight**: `context.ts` memoizes `getGitStatus`, `getSystemContext`, and `getUserContext`. The cache is cleared only when `setSystemPromptInjection` changes -- which happens rarely (debugging/testing).
**Example**: `context.ts` -- five git commands parallelized with `Promise.all`, result memoized.

### Pattern 9: Circuit Breakers for Runaway Operations

**Problem**: Failed auto-compactions retry indefinitely, wasting API calls.
**Solution**: Track consecutive failures and stop retrying after a threshold.
**Key Insight**: BigQuery analysis found sessions with 3,000+ consecutive compaction failures. A 3-failure circuit breaker eliminated ~250K wasted API calls per day.
**Example**: `autoCompact.ts` -- `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`.

### Pattern 10: Compile-Time Dead Code Elimination

**Problem**: Internal-only features add to bundle size and startup time for external users.
**Solution**: Use `feature()` from `bun:bundle` as a compile-time constant that enables tree shaking of entire module graphs.
**Key Insight**: Unlike runtime feature flags, `feature()` is resolved at build time. When false, the entire `require()` and its transitive dependencies are eliminated from the bundle.
**Example**: `tools.ts` -- 15+ conditional `require()` calls gated on `feature()`.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Classify Every Operation by Its Cost Category

Before optimizing anything, understand which category it falls into: free (overlappable), cheap (microseconds), moderate (milliseconds), expensive (tens of ms), or dominant (seconds). Optimizing a microsecond operation that runs once per session is worthless. Eliminating a 100ms operation that can overlap with user typing is transformative. The cost hierarchy should guide all optimization decisions.

### Principle 2: Measure at the Granularity You Need, Pay Only When You Must

The startup profiler's sampling architecture is the gold standard: 100% of internal users (who debug performance issues), 0.5% of external users (who provide statistical significance), and a per-user flag for deep investigation. The measurement code is always compiled in -- it is the sampling decision that eliminates cost, not code removal. This means any user can enable detailed profiling (`CLAUDE_CODE_PROFILE_STARTUP=1`) without recompiling.

### Principle 3: The User's Idle Time Is Your Compute Budget

Every moment the user is typing, reading, or thinking is an opportunity for background work. The key architectural decision is to fire prefetches immediately after the REPL renders, not when their results are needed. This requires memoized accessors so that consumers can call `getUserContext()` without knowing whether it is a cache hit or a fresh computation.

### Principle 4: Stability Matters More Than Optimality

The tool sorting is not optimal in any algorithmic sense -- it does not minimize prompt token count or maximize the most frequently used tools' cache coverage. But it is stable: the same tools in the same configuration always produce the same order. Stability means cache hits. Cache hits mean lower latency and lower cost. A stable suboptimal order beats an optimal unstable one.

### Principle 5: Make the Zero-Cost Path the Default Path

The startup profiler, the FPS tracker, the cache break detector -- all share a design where the common case (no profiling, no metrics collection, no cache break) costs essentially nothing. A boolean check, a null return, an empty array. The expensive path exists but is never entered unless triggered. This is the opposite of "measure everything always" -- it is "be prepared to measure everything, but actually measure only what is needed."

### Principle 6: Fail Bounded, Not Unbounded

The auto-compaction circuit breaker is a lesson in defensive design. An unbounded retry loop seems harmless -- "eventually it will succeed." But when the failure is systematic (the context is irrecoverably over the limit), "eventually" means "never," and the retries waste resources indefinitely. Three failures is the right threshold because it allows for transient errors (network hiccup, rate limit) while bounding systematic failures.

### Principle 7: Native Where It Matters, JavaScript Everywhere Else

The ripgrep integration shows the right way to use native code: for a single, well-defined, performance-critical operation (file search) that is called thousands of times per session. The three-tier resolution (embedded, vendored, system) maximizes availability while the memoized config lookup ensures the resolution runs exactly once. Do not reach for native code for initialization logic, string formatting, or configuration parsing -- JavaScript is fast enough there, and the maintenance cost of native code is high.

### Principle 8: Token Estimation, Not Token Counting

True token counting requires an API call or a local tokenizer. The `tokenCountWithEstimation` function avoids both by using the last API response's actual usage as a baseline and adding rough estimates for new messages (JSON serialization length / 4 as a conservative approximation). This is imprecise but fast -- and for the purpose of "should we compact?" a 10% error margin is acceptable. Precision is expensive; sufficiency is cheap.

---

## 6. NON-TECHNICAL TRANSLATION

### The Restaurant Kitchen Analogy

Imagine a high-end restaurant where every dish takes 10 minutes to cook (the API call). A naive kitchen would take your order, disappear for 10 minutes, and return with your food. You would feel ignored. A good kitchen operates differently.

**The host seats you and brings water before you ask** (early input capture, connection warming). While you study the menu, the kitchen is already preheating pans, portioning staple ingredients, and confirming tonight's specials with the supplier (deferred prefetches, MDM reads, keychain prefetches). The waiter takes your order and immediately fires your appetizer ticket to the kitchen -- but also starts your entree's slow-cooking component in parallel (streaming tool execution).

**The expediter keeps the pass organized** (tool sorting for cache stability). Dishes always go out in the same plate position, the same garnish side, the same sauce placement. Not because it matters to you tonight, but because consistency lets the team build muscle memory, reducing errors and speeding every subsequent plate (cache hits reduce API cost and latency).

**The floor manager watches service metrics** (startup profiler, FPS tracker, cache break detection). Average ticket time, slowest table, how many times the pass backed up. Not every table is timed -- that would be intrusive -- but one in two hundred tables has a discreet timer running, and management reviews the data weekly. If a new menu item consistently adds 30 seconds to ticket time, they know before customers start complaining.

**The kitchen does not make every dish on the menu** (deferred tools, dead code elimination). The full menu lists 200 items. But 80% of orders come from 20 items. The other 180 are available -- the ingredients are stocked, the recipes are written -- but the sous chefs are not actively prepping them until ordered. This keeps the prep station clean and the line moving.

**When a dish is taking too long, the kitchen summarizes the progress** (auto-compaction). Rather than letting the order queue grow until it collapses, the expediter periodically reviews the board, consolidates overlapping orders, and clears completed tickets. This keeps the board manageable and the kitchen responsive.

The result: you perceive a seamless dining experience. The food arrives steadily. The waiter anticipates your needs. You never wait with nothing on the table. The reality is a carefully orchestrated system where every moment of "dead time" (you reading the menu, you eating your appetizer, you talking to your companion) is exploited for background preparation. That is performance engineering.

---

## 7. CONNECTIONS

### Connections to Previous Lessons

**Lesson 2 (Startup and Initialization)** covered the init sequence; this lesson reveals the performance engineering behind it -- why MDM reads and keychain prefetches are import-time side effects rather than `init()` calls, and how the phased initialization (critical path vs. deferred) was designed.

**Lesson 5 (The Tool Abstraction)** introduced `Tool` as an interface; here we see how `isConcurrencySafe`, `shouldDefer`, and `alwaysLoad` are performance-oriented properties that shape how tools are executed and loaded.

**Lesson 9 (The Query Loop)** described the main interaction loop; this lesson examines its performance architecture -- streaming tool execution overlapping with API responses, output token capping with escalation, and reactive compaction as a fallback.

**Lesson 10 (Context Assembly)** covered how the prompt is built; this lesson shows the performance cost of that assembly (token estimation, tool sorting, cache-control hashing) and the systems that protect the result (prompt cache break detection).

**Lesson 11 (The API Client)** described the Anthropic SDK integration; here we see the connection-warming layer above it (preconnect) and the cache-preservation layer around it (prompt cache break detection).

**Lesson 13 (Terminal UI)** covered the rendering architecture; this lesson quantifies its performance -- packed Int32 arrays, string interning with ASCII fast paths, damage-tracked diffing, style transition caching, and FPS tracking.

**Lesson 16 (Session Management)** discussed conversation persistence; this lesson shows how auto-compaction and token estimation work together to keep sessions within bounds.

### Connections to Future Lessons

**Lesson 19 (Testing Strategies)** will reveal how these performance systems are tested -- VCR recording for token estimation, deterministic clocks for profiling, and synthetic workloads for FPS benchmarking.

**Lesson 20 (Architecture Retrospective)** will evaluate these performance decisions in context -- which optimizations delivered the most impact, which created technical debt, and how the team's measurement infrastructure guided their priorities.

---

## 8. DISCUSSION QUESTIONS

**Question 1: The Perception Paradox.** Claude Code spends significant engineering effort on startup performance (sub-200ms) even though the API call that follows takes 3-30 seconds. Why is startup latency disproportionately important relative to its absolute magnitude? What does this reveal about how users perceive responsiveness?

**Question 2: Sampling vs. Full Telemetry.** The startup profiler samples 0.5% of external users. What are the statistical implications of this sampling rate for detecting regressions? If a code change adds 50ms to startup for 10% of users (those on slow disks), how many days of data would you need to detect it with statistical significance? What would you change about the sampling strategy?

**Question 3: Cache Stability vs. Optimization.** The tool sorting prioritizes cache stability (deterministic order) over theoretical optimality (most-used tools first for shorter prefixes). Under what conditions would the optimal approach actually be better? Could you design a system that achieves both stability and optimality?

**Question 4: Streaming Concurrency Model.** The `StreamingToolExecutor` allows concurrent-safe tools to run in parallel but serializes unsafe tools. This is a simplified concurrency model compared to, say, a full dependency graph. What kinds of tool interactions would require a more sophisticated model? What would you lose in implementation complexity?

**Question 5: Dead Code Elimination as Architecture.** The `feature()` mechanism from `bun:bundle` is used not just for optimization but for architectural separation between internal and external builds. What are the risks of this approach? How would you test that internal-only code does not accidentally leak into external builds? How does this compare to alternative approaches like separate build targets or runtime capability detection?

---

## 9. HANDS-ON EXERCISE

### Part 1: Profile a Real Startup

Enable detailed startup profiling and analyze the results:

```bash
CLAUDE_CODE_PROFILE_STARTUP=1 claude --print "hello"
```

Find the profiling report in `~/.claude/logs/` (look for `startup-perf-*.log`). Answer:

1. What is the total startup time?
2. Which phase (import_time, init_time, settings_time) dominates?
3. What is the memory delta between `cli_entry` and `main_after_run`?
4. If you run the command five times, how consistent are the numbers? What causes variance?

### Part 2: Measure Cache Stability

Design an experiment to verify that tool sorting produces cache-stable prompts. Using the Claude Code source:

1. Write a script that calls `assembleToolPool()` with the same inputs 100 times and verifies the output order is identical each time.
2. Add one MCP tool to the mix. Verify that all built-in tools maintain their position.
3. Remove a built-in tool (simulate `isEnabled()` returning false). Verify that the remaining tools' relative order is unchanged.
4. Explain why property 3 matters for prompt cache hit rates.

### Part 3: Build a Minimal Streaming Executor

Implement a simplified version of `StreamingToolExecutor`:

```typescript
type Task = {
  id: string
  isConcurrencySafe: boolean
  execute: () => Promise<string>
}

class SimpleStreamingExecutor {
  // Implement:
  // - addTask(task: Task): void
  // - getCompletedResults(): Array<{id: string, result: string}>
  // - getRemainingResults(): AsyncGenerator<{id: string, result: string}>
  //
  // Rules:
  // - Concurrent-safe tasks run in parallel
  // - Non-concurrent tasks run alone
  // - Results are yielded in insertion order
}
```

Test with a mix of safe and unsafe tasks with varying completion times. Verify that:
- Safe tasks overlap (total time < sum of individual times)
- Unsafe tasks serialize
- Results always emerge in insertion order

### Part 4: Token Estimation Accuracy

Compare rough token estimation with actual API-reported counts:

1. Take 10 conversation messages of varying length (short text, long code blocks, tool results).
2. Compute `roughTokenCountEstimation` for each (JSON stringify length / 4).
3. Compare against actual `input_tokens` from an API response that includes those messages.
4. What is the average error percentage? In which direction does the estimate err (over or under)? Why might the system prefer to err in that direction for auto-compaction decisions?

---

## 10. KEY TAKEAWAYS

- **Startup performance is perception performance.** Users judge a tool's quality in the first 200ms. Import-time side effects, connection prewarming, and early input capture collectively make Claude Code feel instant even though the real work (API calls) takes seconds.

- **Overlap everything with the dominant bottleneck.** The API call is 3-30 seconds of dead time. Every prefetch, every subprocess launch, every background computation that can overlap with either module loading or user typing is free. The `startDeferredPrefetches()` pattern -- fire 10+ async operations after first render -- is the single most impactful design decision.

- **Cache stability is a first-class performance concern.** Deterministic tool ordering, prompt state hashing, and cache break detection are not micro-optimizations -- they directly affect API cost and latency. A cache miss means the server re-processes potentially hundreds of thousands of tokens.

- **Streaming tool execution turns sequential waits into parallel work.** The `StreamingToolExecutor` is the runtime counterpart to startup prefetching: it exploits the model's output streaming time to execute tools concurrently, saving seconds per multi-tool turn.

- **Measure with near-zero overhead.** The sampling-based profiler, flat-array FPS tracker, and lazy-evaluation cache break detector all follow the same principle: be prepared to measure everything, but make the common (non-measuring) path cost nothing. A boolean check is the price of admission.

- **Dead code elimination at build time is architecture, not just optimization.** The `feature()` mechanism cleanly separates internal and external builds at the module graph level, removing not just code but entire dependency trees. This is a build-system-level performance technique that most codebases miss.

- **Token estimation beats token counting for operational decisions.** For threshold-based decisions (should we compact? are we near the limit?), a fast approximation with 10% error is better than an exact count that requires an API call or tokenizer initialization. The `tokenCountWithEstimation` pattern -- actual usage as baseline plus rough estimates for new messages -- is the pragmatic choice.
