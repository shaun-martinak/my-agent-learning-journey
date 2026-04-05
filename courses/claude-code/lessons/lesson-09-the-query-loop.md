# Lesson 9: The Query Loop — The Heartbeat of the System

**Module III: The Query Engine & LLM Orchestration**
**Core Question:** What happens in the core loop between "user says something" and "AI responds with actions"?

---

## 1. OPENING HOOK

Every interactive AI system has a heartbeat — a central rhythm that drives all behavior. In Claude Code, that heartbeat is the query loop: an `async generator` function called `query()` in `query.ts` that runs continuously from the moment the user sends a message until the AI's turn is complete. Each beat of this loop assembles context, calls the model, streams the response, executes tools, handles errors, and decides whether to continue or stop. It is the single most important function in the entire codebase.

What makes this loop remarkable is not just what it does, but how it does it. The query loop is not a simple request-response cycle. It is a state machine expressed as an infinite `while (true)` loop inside an async generator, where each iteration can end in one of eight different ways: normal completion, tool-triggered continuation, abort by the user, error recovery from prompt-too-long, recovery from max-output-tokens, reactive compaction, context collapse drain, or stop-hook blocking. Each of these exit paths reassembles the loop's `State` object differently, effectively encoding a finite-state automaton where the "transitions" are typed objects carrying metadata about *why* the loop continued.

The loop also manages an intricate concurrency model. While the model streams its response token-by-token, tools can begin executing *before the response finishes*. A `StreamingToolExecutor` tracks which tools are safe to run in parallel, which must wait for exclusive access, and how to handle cascading errors when one tool's failure should cancel its siblings. After the model finishes streaming and all tools complete, the loop gathers attachments, memory prefetches, skill discoveries, and queued commands — all of which feed into the *next* iteration's context. Understanding this loop is understanding how Claude Code thinks.

---

## 2. CONCEPTUAL FOUNDATION

### The Async Generator as a Streaming Protocol

The query loop's return type tells you almost everything about its design philosophy:

```typescript
// query.ts:219-228
export async function* query(
  params: QueryParams,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage,
  Terminal
>
```

This is an async generator that *yields* a union of event types and *returns* a `Terminal` value indicating why it stopped. The caller (typically `QueryEngine.submitMessage()` or the REPL's `ask()`) consumes these yields one at a time via `for await...of`, rendering each event to the UI or SDK stream as it arrives. This means the query loop is not a function that computes a result — it is a *streaming protocol* that incrementally produces events over time.

The `Terminal` return value (e.g., `{ reason: 'completed' }`, `{ reason: 'aborted_streaming' }`, `{ reason: 'max_turns' }`) is only observed by the outermost wrapper. The intermediate event stream is what the user actually sees.

### The State Machine Hidden in a While Loop

Traditional state machines are modeled with explicit state enums and transition tables. The query loop takes a different approach: it uses a mutable `State` object that is *reassembled* at each `continue` site. The `transition` field on State records why the loop continued, creating an implicit state machine where transitions are data, not control flow:

```typescript
// query.ts:201-217
type State = {
  messages: Message[]
  toolUseContext: ToolUseContext
  autoCompactTracking: AutoCompactTrackingState | undefined
  maxOutputTokensRecoveryCount: number
  hasAttemptedReactiveCompact: boolean
  maxOutputTokensOverride: number | undefined
  pendingToolUseSummary: Promise<ToolUseSummaryMessage | null> | undefined
  stopHookActive: boolean | undefined
  turnCount: number
  transition: Continue | undefined
}
```

Each field is a piece of the loop's "memory" that persists across iterations. The `transition` field is particularly important: it lets downstream code inspect *why* it is running. For example, the prompt-too-long recovery code checks whether the previous transition was `collapse_drain_retry` to avoid retrying the same recovery strategy twice.

### Separation of Concerns: query() vs queryLoop() vs QueryEngine

The codebase separates the query lifecycle into three layers. The inner `queryLoop()` function contains the actual `while (true)` loop and all recovery/continuation logic. The outer `query()` function wraps it, handling command lifecycle notifications after the loop completes. And `QueryEngine` is a class that wraps `query()` with session management, user input processing, transcript persistence, SDK message formatting, and usage tracking. This layering means the core loop logic is testable in isolation — `queryLoop()` takes a `QueryDeps` parameter that can be faked for tests — while `QueryEngine` handles the messy integration concerns of a real application.

### The Two-Phase Tool Execution Model

The query loop supports two distinct modes for executing tools, selectable via a feature gate. In the **legacy path**, tools execute sequentially after the model finishes streaming its entire response. In the **streaming path**, a `StreamingToolExecutor` begins executing tools *as soon as they appear in the stream*, overlapping tool execution with model generation. This can significantly reduce latency when the model generates multiple tool calls in a single response — the first tool might finish before the last tool call has even been streamed.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 Entry Points: query() and queryLoop()

The public `query()` function is a thin wrapper that delegates to `queryLoop()` and handles command lifecycle:

```typescript
// query.ts:219-239
export async function* query(
  params: QueryParams,
): AsyncGenerator<...> {
  const consumedCommandUuids: string[] = []
  const terminal = yield* queryLoop(params, consumedCommandUuids)
  // Only reached if queryLoop returned normally
  for (const uuid of consumedCommandUuids) {
    notifyCommandLifecycle(uuid, 'completed')
  }
  return terminal
}
```

The `yield*` delegation is critical: it means every event yielded by `queryLoop()` passes through transparently to `query()`'s caller. The `consumedCommandUuids` array is populated by `queryLoop()` when it drains queued commands as attachments — the lifecycle notification only fires if the loop completes successfully (not on throw or `.return()`).

### 3.2 The State Initialization

The `queryLoop()` function begins by destructuring its parameters and initializing the mutable `State`:

```typescript
// query.ts:241-296
async function* queryLoop(params, consumedCommandUuids) {
  const { systemPrompt, userContext, systemContext, canUseTool,
          fallbackModel, querySource, maxTurns, skipCacheWrite } = params
  const deps = params.deps ?? productionDeps()

  let state: State = {
    messages: params.messages,
    toolUseContext: params.toolUseContext,
    maxOutputTokensOverride: params.maxOutputTokensOverride,
    autoCompactTracking: undefined,
    stopHookActive: undefined,
    maxOutputTokensRecoveryCount: 0,
    hasAttemptedReactiveCompact: false,
    turnCount: 1,
    pendingToolUseSummary: undefined,
    transition: undefined,
  }
  const budgetTracker = feature('TOKEN_BUDGET')
    ? createBudgetTracker() : null
```

Two things stand out. First, the `deps` parameter defaults to `productionDeps()` — a factory that returns the real `queryModelWithStreaming`, `autoCompactIfNeeded`, `microcompactMessages`, and `randomUUID` functions. Tests can inject fakes:

```typescript
// query/deps.ts:21-40
export type QueryDeps = {
  callModel: typeof queryModelWithStreaming
  microcompact: typeof microcompactMessages
  autocompact: typeof autoCompactIfNeeded
  uuid: () => string
}
```

Second, the immutable query configuration is snapshotted once at entry via `buildQueryConfig()`:

```typescript
// query/config.ts:29-46
export function buildQueryConfig(): QueryConfig {
  return {
    sessionId: getSessionId(),
    gates: {
      streamingToolExecution: checkStatsigFeatureGate_CACHED_MAY_BE_STALE(
        'tengu_streaming_tool_execution2',
      ),
      emitToolUseSummaries: isEnvTruthy(
        process.env.CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES,
      ),
      isAnt: process.env.USER_TYPE === 'ant',
      fastModeEnabled: !isEnvTruthy(
        process.env.CLAUDE_CODE_DISABLE_FAST_MODE,
      ),
    },
  }
}
```

Snapshotting gates once prevents mid-turn behavior changes from causing inconsistencies — the loop behaves identically whether a Statsig flag flips during the 5-30 seconds of a model call or not.

### 3.3 The Main Loop: Context Assembly

Each iteration of `while (true)` begins with an extensive context assembly phase. The loop destructures `state`, then processes the message history through a pipeline of transformations:

```
messages → getMessagesAfterCompactBoundary()
         → applyToolResultBudget()
         → snipCompactIfNeeded()       [if HISTORY_SNIP]
         → microcompactMessages()
         → applyCollapsesIfNeeded()    [if CONTEXT_COLLAPSE]
         → autoCompactIfNeeded()
```

Each stage reduces the token count of the message history. They compose cleanly because they operate on different concerns:

1. **Compact boundary**: Extracts only messages after the most recent compaction summary.
2. **Tool result budget**: Truncates individual tool results that exceed a per-message size limit, replacing content with stored references.
3. **Snip compact**: Removes old messages that fall outside a "protected tail" window, yielding a boundary marker.
4. **Microcompact**: Removes redundant tool results (e.g., file reads of files that were subsequently edited), freeing cache tokens.
5. **Context collapse**: Projects a view where "collapsed" conversation segments are replaced by summaries, similar to autocompact but operating at finer granularity.
6. **Autocompact**: When the token count exceeds a threshold, generates a full summary of the conversation and replaces the message history.

After compaction (if it occurred), the system prompt is assembled and the `toolUseContext` is updated with the current message array:

```typescript
// query.ts:546-549
toolUseContext = {
  ...toolUseContext,
  messages: messagesForQuery,
}
```

### 3.4 The API Call: Streaming with Fallback

The model call happens inside a `while (attemptWithFallback)` loop that enables model fallback on demand:

```typescript
// query.ts:654-708
while (attemptWithFallback) {
  attemptWithFallback = false
  try {
    for await (const message of deps.callModel({
      messages: prependUserContext(messagesForQuery, userContext),
      systemPrompt: fullSystemPrompt,
      thinkingConfig: toolUseContext.options.thinkingConfig,
      tools: toolUseContext.options.tools,
      signal: toolUseContext.abortController.signal,
      options: {
        model: currentModel,
        fallbackModel,
        querySource,
        maxOutputTokensOverride,
        taskBudget: params.taskBudget && { ... },
        // ... many more options
      },
    })) {
      // Process each streamed message/event
    }
  } catch (innerError) {
    if (innerError instanceof FallbackTriggeredError && fallbackModel) {
      currentModel = fallbackModel
      attemptWithFallback = true
      // Clear accumulated state, create fresh StreamingToolExecutor
      assistantMessages.length = 0
      toolResults.length = 0
      toolUseBlocks.length = 0
      continue
    }
    throw innerError
  }
}
```

When a `FallbackTriggeredError` is caught (typically due to high demand for the primary model), the loop clears all accumulated assistant messages and tool results, switches to the fallback model, and retries the entire API call. The `StreamingToolExecutor` is also discarded and recreated to prevent orphan tool results from the failed attempt leaking into the retry.

### 3.5 Stream Processing: Withholding and Yielding

Inside the streaming `for await` loop, each message from the model is processed with a sophisticated withholding mechanism:

```typescript
// query.ts:799-825
let withheld = false
if (feature('CONTEXT_COLLAPSE')) {
  if (contextCollapse?.isWithheldPromptTooLong(message, ...)) {
    withheld = true
  }
}
if (reactiveCompact?.isWithheldPromptTooLong(message)) {
  withheld = true
}
if (mediaRecoveryEnabled &&
    reactiveCompact?.isWithheldMediaSizeError(message)) {
  withheld = true
}
if (isWithheldMaxOutputTokens(message)) {
  withheld = true
}
if (!withheld) {
  yield yieldMessage
}
```

The withholding pattern solves a subtle problem: some error messages from the API (prompt-too-long, max-output-tokens, media-size errors) are *recoverable*. If the loop yielded these errors immediately to SDK callers, those callers might terminate the session before the recovery logic has a chance to run. Instead, the error is withheld from the yield stream, pushed into `assistantMessages` for the recovery checks below, and only surfaced if recovery fails.

When an assistant message contains tool use blocks, the loop tracks them and optionally feeds them to the streaming tool executor:

```typescript
// query.ts:826-844
if (message.type === 'assistant') {
  assistantMessages.push(message)
  const msgToolUseBlocks = message.message.content.filter(
    content => content.type === 'tool_use',
  ) as ToolUseBlock[]
  if (msgToolUseBlocks.length > 0) {
    toolUseBlocks.push(...msgToolUseBlocks)
    needsFollowUp = true
  }
  if (streamingToolExecutor && !aborted) {
    for (const toolBlock of msgToolUseBlocks) {
      streamingToolExecutor.addTool(toolBlock, message)
    }
  }
}
```

### 3.6 Error Recovery: The Post-Stream Decision Tree

After the streaming loop completes, the query loop enters its most complex section: determining what to do next. This is structured as a cascading decision tree:

```
Stream complete
  ├── Aborted? → yield interruption, return 'aborted_streaming'
  ├── No tool use (needsFollowUp = false)?
  │     ├── Prompt-too-long (withheld)?
  │     │     ├── Try context collapse drain → continue (collapse_drain_retry)
  │     │     ├── Try reactive compact → continue (reactive_compact_retry)
  │     │     └── Surface error, return 'prompt_too_long'
  │     ├── Media error (withheld)?
  │     │     ├── Try reactive compact → continue (reactive_compact_retry)
  │     │     └── Surface error, return 'image_error'
  │     ├── Max-output-tokens (withheld)?
  │     │     ├── Try escalation (8k → 64k) → continue (max_output_tokens_escalate)
  │     │     ├── Inject recovery message → continue (max_output_tokens_recovery)
  │     │     └── Surface error
  │     ├── API error? → return 'completed'
  │     ├── Stop hooks → may block, may prevent continuation
  │     ├── Token budget check → may continue
  │     └── return 'completed'
  └── Has tool use (needsFollowUp = true)?
        → execute tools → gather attachments → continue (next_turn)
```

The max-output-tokens recovery is particularly interesting. When the model hits the output token limit mid-response, the loop first tries an escalation strategy — if the default was a conservative 8k cap, retry at 64k without any meta-message injection:

```typescript
// query.ts:1199-1221
if (capEnabled && maxOutputTokensOverride === undefined) {
  const next: State = {
    messages: messagesForQuery,
    // ... preserve existing state
    maxOutputTokensOverride: ESCALATED_MAX_TOKENS, // 64k
    transition: { reason: 'max_output_tokens_escalate' },
  }
  state = next
  continue
}
```

If escalation was already tried or unavailable, multi-turn recovery kicks in — the truncated response is kept in the message history, and a synthetic user message tells the model to resume:

```typescript
// query.ts:1224-1252
if (maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT) {
  const recoveryMessage = createUserMessage({
    content:
      `Output token limit hit. Resume directly — no apology, ` +
      `no recap of what you were doing. Pick up mid-thought ` +
      `if that is where the cut happened. Break remaining work ` +
      `into smaller pieces.`,
    isMeta: true,
  })
  const next: State = {
    messages: [...messagesForQuery, ...assistantMessages, recoveryMessage],
    maxOutputTokensRecoveryCount: maxOutputTokensRecoveryCount + 1,
    transition: { reason: 'max_output_tokens_recovery', attempt: ... },
    // ...
  }
  state = next
  continue
}
```

This recovery is capped at 3 attempts (`MAX_OUTPUT_TOKENS_RECOVERY_LIMIT`). The recovery message's wording is carefully designed: "no apology, no recap" prevents the model from wasting its next output budget on preamble.

### 3.7 The StreamingToolExecutor: Concurrent Tool Execution

The `StreamingToolExecutor` (`services/tools/StreamingToolExecutor.ts`) manages tool execution with a concurrency model based on tool safety classification:

```typescript
// StreamingToolExecutor.ts:40-62
export class StreamingToolExecutor {
  private tools: TrackedTool[] = []
  private hasErrored = false
  private siblingAbortController: AbortController
  private discarded = false
}
```

Each tool is tracked with a status lifecycle: `queued → executing → completed → yielded`. When a tool is added via `addTool()`, it checks whether the tool is "concurrency-safe" (read-only operations like file reads and grep):

```typescript
// StreamingToolExecutor.ts:104-124
const parsedInput = toolDefinition.inputSchema.safeParse(block.input)
const isConcurrencySafe = parsedInput?.success
  ? (() => {
      try {
        return Boolean(toolDefinition.isConcurrencySafe(parsedInput.data))
      } catch {
        return false
      }
    })()
  : false
this.tools.push({
  id: block.id, block, assistantMessage,
  status: 'queued', isConcurrencySafe,
  pendingProgress: [],
})
void this.processQueue()
```

The concurrency rule is simple: concurrent-safe tools can run in parallel with other concurrent-safe tools, but non-concurrent tools require exclusive access. If a Bash command errors, the `siblingAbortController` fires, canceling all in-flight sibling tools:

```typescript
// StreamingToolExecutor.ts:354-363
if (isErrorResult) {
  thisToolErrored = true
  if (tool.block.name === BASH_TOOL_NAME) {
    this.hasErrored = true
    this.erroredToolDescription = this.getToolDescription(tool)
    this.siblingAbortController.abort('sibling_error')
  }
}
```

Crucially, only Bash errors cascade — read/web-fetch failures are independent and do not cancel siblings. This reflects the reality that Bash commands often form implicit dependency chains (e.g., `mkdir` followed by file writes), while read operations are inherently independent.

The result ordering preserves the sequential illusion: `getCompletedResults()` yields results in tool-order, not completion-order. If tool B finishes before tool A, its results are buffered until A completes and yields:

```typescript
// StreamingToolExecutor.ts:412-440
*getCompletedResults(): Generator<MessageUpdate, void> {
  for (const tool of this.tools) {
    // Always yield pending progress immediately
    while (tool.pendingProgress.length > 0) {
      yield { message: tool.pendingProgress.shift()! }
    }
    if (tool.status === 'yielded') continue
    if (tool.status === 'completed' && tool.results) {
      tool.status = 'yielded'
      for (const message of tool.results) {
        yield { message, newContext: this.toolUseContext }
      }
    } else if (tool.status === 'executing' && !tool.isConcurrencySafe) {
      break  // Must wait for this non-concurrent tool
    }
  }
}
```

### 3.8 Tool Orchestration: The Legacy Path

The non-streaming path uses `runTools()` from `toolOrchestration.ts`, which partitions tool calls into batches:

```typescript
// toolOrchestration.ts:91-116
function partitionToolCalls(toolUseMessages, toolUseContext): Batch[] {
  return toolUseMessages.reduce((acc: Batch[], toolUse) => {
    const tool = findToolByName(toolUseContext.options.tools, toolUse.name)
    const isConcurrencySafe = /* ... validate and check */
    if (isConcurrencySafe && acc[acc.length - 1]?.isConcurrencySafe) {
      acc[acc.length - 1]!.blocks.push(toolUse)
    } else {
      acc.push({ isConcurrencySafe, blocks: [toolUse] })
    }
    return acc
  }, [])
}
```

This produces a sequence like: `[{safe: [Read, Grep, Read]}, {unsafe: [Bash]}, {safe: [Read]}]`. Safe batches run concurrently up to `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY` (default 10), while unsafe batches run one tool at a time:

```typescript
// toolOrchestration.ts:19-82
export async function* runTools(...) {
  let currentContext = toolUseContext
  for (const { isConcurrencySafe, blocks } of partitionToolCalls(...)) {
    if (isConcurrencySafe) {
      // Run batch concurrently, queue context modifiers
      for await (const update of runToolsConcurrently(...)) { ... }
      // Apply context modifiers in tool order
    } else {
      // Run serially
      for await (const update of runToolsSerially(...)) { ... }
    }
  }
}
```

Context modifiers (functions that update `ToolUseContext`) are queued during concurrent execution and applied in tool order after the batch completes. This prevents race conditions where two concurrent tools try to modify context simultaneously.

### 3.9 The Continue Site: Assembling the Next Iteration

After tools complete, the loop assembles the next iteration's state. This is the "continue site" — the point where messages, tool results, attachments, and context are merged:

```typescript
// query.ts:1715-1728
const next: State = {
  messages: [...messagesForQuery, ...assistantMessages, ...toolResults],
  toolUseContext: toolUseContextWithQueryTracking,
  autoCompactTracking: tracking,
  turnCount: nextTurnCount,
  maxOutputTokensRecoveryCount: 0,        // Reset per-turn
  hasAttemptedReactiveCompact: false,      // Reset per-turn
  pendingToolUseSummary: nextPendingToolUseSummary,
  maxOutputTokensOverride: undefined,      // Reset per-turn
  stopHookActive,
  transition: { reason: 'next_turn' },
}
state = next
```

Note what resets and what does not. `maxOutputTokensRecoveryCount` resets because each turn gets fresh recovery attempts. `hasAttemptedReactiveCompact` resets because new tool results may change the context size dynamics. But `autoCompactTracking` persists — it tracks compaction history across the entire query lifecycle. The `pendingToolUseSummary` is a `Promise<ToolUseSummaryMessage | null>` that was fired off asynchronously after tool execution. It will be awaited at the top of the *next* iteration, allowing the summary generation (which uses a fast model like Haiku) to run concurrently with context assembly.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Async Generator as Streaming Protocol
The query loop uses `async function*` to model a streaming protocol where events are yielded incrementally. This avoids buffering the entire response and gives callers control over backpressure (they can stop consuming to pause the loop).

### Pattern 2: State Object Reassembly
Instead of mutating individual fields at `continue` sites, the loop builds a fresh `State` object for each transition. This makes each transition's effect on state explicit and reviewable — you can diff two `State` constructions to see exactly what changed.

### Pattern 3: Withholding for Recoverable Errors
Error messages that might be recoverable are withheld from the yield stream. They are only surfaced if recovery fails. This prevents downstream consumers from prematurely terminating on errors that the loop can handle internally.

### Pattern 4: Dependency Injection via Defaults
The `QueryDeps` parameter defaults to production implementations but can be overridden for testing. This is simpler than dependency injection containers and more explicit than module-level mocking.

### Pattern 5: Cascading Recovery Strategies
Error recovery is organized as a cascade: try the cheapest strategy first (context collapse drain), then progressively more expensive ones (reactive compaction, truncation retry). Guards like `hasAttemptedReactiveCompact` prevent infinite loops.

### Pattern 6: Concurrency Safety Classification
Tools self-declare their concurrency safety via `isConcurrencySafe()`. The executor trusts this declaration and partitions execution accordingly. This puts the concurrency knowledge where it belongs — in the tool implementation, not the orchestrator.

### Pattern 7: Ordered Yielding from Unordered Completion
The `StreamingToolExecutor` runs tools concurrently but yields results in submission order. This preserves deterministic output ordering despite non-deterministic execution timing.

### Pattern 8: Prefetch and Deferred Consume
Memory prefetches and skill discovery are started at the *beginning* of each iteration and consumed at the *end*, after tools complete. This hides the latency of these async operations behind the model's generation time.

### Pattern 9: Tombstone Messages for Stream Correction
When a streaming fallback occurs, already-yielded assistant messages become invalid (their thinking blocks have bad signatures). The loop yields `tombstone` messages to instruct the UI to remove them, then starts fresh with the fallback model.

### Pattern 10: Sibling Abort Cascades
The `StreamingToolExecutor` uses a child `AbortController` to cascade Bash errors to sibling tools. This is a scoped abort — it does not abort the parent query loop, only the concurrent tool batch. Non-Bash errors do not cascade because read-only tools are independent.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Make State Transitions Explicit
Every `continue` in the query loop constructs a new `State` with a `transition` field explaining *why*. This makes debugging vastly easier — you can inspect `state.transition.reason` in logs or tests without parsing the control flow.

### Principle 2: Yield Early, Buffer Strategically
The loop yields events as soon as they are ready — except when strategic withholding enables recovery. The general rule: yield immediately unless you have a specific reason to buffer, and document that reason.

### Principle 3: Snapshot Configuration Once
Feature gates and configuration values are captured once at loop entry (`buildQueryConfig()`). This prevents mid-loop behavior changes from causing inconsistencies, especially important when a Statsig flag toggles during a 30-second model call.

### Principle 4: Use Guards to Prevent Recovery Spirals
Every recovery strategy has a guard: `hasAttemptedReactiveCompact`, `maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT`, `state.transition?.reason !== 'collapse_drain_retry'`. Without these, recoverable errors can trigger infinite loops where recovery injects tokens, causing more errors, triggering more recovery.

### Principle 5: Separate Concerns by Extraction
The query loop's complexity is managed by extracting sub-concerns into dedicated modules: `stopHooks.ts` for stop-hook evaluation, `tokenBudget.ts` for budget tracking, `config.ts` for configuration, `deps.ts` for dependency injection. The main `query.ts` remains the orchestrator.

### Principle 6: Let Tools Declare Their Own Constraints
Concurrency safety, interrupt behavior, and input validation are all declared by the tool implementations, not the orchestrator. The loop asks "are you safe to run concurrently?" rather than maintaining a whitelist.

### Principle 7: Fire-and-Forget with Deferred Await
Expensive-but-non-blocking work (tool use summary generation, memory prefetch, skill discovery prefetch) is started as a `Promise` that runs concurrently with the next phase of work. It is only `await`ed when its result is needed.

### Principle 8: Make Recovery Visible
Recovery messages have carefully crafted wording: "Resume directly — no apology, no recap." Stop-hook blocking errors are injected as user messages the model must respond to. Every recovery action leaves a trace in the message history that both the model and developers can inspect.

---

## 6. NON-TECHNICAL TRANSLATION

### The Emergency Room Analogy

Imagine the query loop as the triage system in a busy emergency room. A patient arrives (user sends a message). The triage nurse (context assembly) reviews the patient's full history, but the chart might be too thick — old records are summarized (compaction), redundant test results removed (microcompact), and rarely referenced sections filed away (context collapse).

The attending physician (the LLM) examines the chart and begins dictating orders in real time (streaming response). As each order comes through — "Run blood work, get a chest X-ray, start an IV" — the nurses do not wait for the doctor to finish. They read each order as it is dictated and start executing immediately (streaming tool execution). Blood work and X-rays can happen in parallel (concurrency-safe tools), but starting the IV requires waiting for the blood type results (non-concurrent tool).

If a nurse encounters a problem — the blood draw fails (tool error) — they immediately page the other nurses working on the same patient to stop (sibling abort cascade). But the X-ray technician in another room working on a different order is not interrupted — only related tasks cascade.

Sometimes the doctor's dictation is cut off mid-sentence (max-output-tokens). The system does not panic. It hands the partial orders back and says "continue where you left off" (recovery message). If the patient's chart is too thick for the hospital's record system (prompt-too-long), the system generates a concise summary and retries.

When all orders are complete, a supervisor reviews the outcomes (stop hooks). If the supervisor spots a problem — a required safety check was missed — the orders go back to the doctor with notes (stop-hook blocking). Only when everyone is satisfied does the patient move to the next stage.

The system also handles shift changes gracefully. If the primary doctor becomes unavailable (model overloaded), a backup doctor seamlessly takes over (fallback model), with partial work from the first doctor properly discarded (tombstone messages).

---

## 7. CONNECTIONS

### Backward Connections

- **Lesson 1 (30,000-Foot View):** The query loop is the "agentic loop" described in the high-level architecture. Every concept introduced there — tool execution, context management, streaming — manifests concretely in `query.ts`.

- **Lesson 2 (Startup & Initialization):** The `QueryEngine` constructor receives the tools, commands, MCP clients, and configuration that startup prepared. The system prompt assembly in `submitMessage()` calls `fetchSystemPromptParts()`, which aggregates the prompt components built during initialization.

- **Lesson 3 (State Management):** The `State` type in query.ts is the most critical piece of mutable state in the system. Unlike `AppState` which is React-managed, `State` is loop-local and survives only during a single user turn. The `toolUseContext` bridges both worlds — it carries `getAppState`/`setAppState` references into the loop.

- **Lesson 4 (The Type System):** The `Message` union type, `StreamEvent`, `AssistantMessage`, and `ToolUseBlock` types are all consumed and produced by the query loop. The discriminated union pattern (`message.type === 'assistant'`) appears at every decision point.

- **Lesson 5 (The Tool Abstraction):** The `isConcurrencySafe()` method, `inputSchema.safeParse()`, and `interruptBehavior()` — all defined in the Tool abstraction — are called by the `StreamingToolExecutor` to make execution decisions. The tool abstraction is the *contract* that the query loop relies on.

- **Lesson 6 (File & Shell Tools):** Bash tool errors receive special treatment in the streaming executor — they cascade to siblings because shell commands often form dependency chains. Read-only tools (FileRead, Glob, Grep) are the prototypical concurrency-safe tools.

- **Lesson 7 (The Permission System):** The `canUseTool` function passed to the query loop is the permission system's entry point. `QueryEngine.submitMessage()` wraps it to track permission denials for SDK reporting. The `toolUseContext.abortController` is also tied to permission dialogs — rejecting a permission abort can bubble up through the tool abort controller to the query loop.

- **Lesson 8 (The Agent Tool):** Sub-agents call `query()` themselves via `runAgent()` / `forkSubagent()`. The `agentId` field on `toolUseContext` identifies sub-agent contexts, and the query loop uses it to skip certain behaviors (tool use summaries, task summaries, stop hooks) for sub-agents.

### Forward Connections

- **Lesson 10 (The API Layer):** The `deps.callModel` function is `queryModelWithStreaming` — the subject of the next lesson. Understanding how the query loop *consumes* the model stream prepares you for understanding how that stream is *produced*.

- **Lesson 11 (Context Management & Compaction):** The compaction pipeline (snip, microcompact, collapse, autocompact) is invoked by the query loop but implemented in dedicated modules. The loop merely orchestrates the order and handles the results.

- **Lesson 12 (Observability & Analytics):** Every `logEvent()` and `queryCheckpoint()` call in query.ts feeds into the telemetry system. The `queryTracking` object (chainId + depth) provides the correlation key that links all events from a single user turn.

---

## 8. DISCUSSION QUESTIONS

### Question 1: State Machine Tradeoffs
The query loop encodes its state machine as a `while (true)` loop with `State` reassembly, rather than using explicit state enums and transition tables. What are the advantages and disadvantages of this approach? Under what conditions would the explicit state machine be preferable?

### Question 2: The Withholding Pattern
Withholding recoverable errors from the yield stream prevents premature termination by SDK callers. But it also means the caller's view of the conversation is temporarily inconsistent with reality. What happens if the process crashes between withholding an error and recovering from it? How could you make this more robust?

### Question 3: Concurrency Safety as Self-Declaration
Tools declare their own concurrency safety. What prevents a buggy tool from claiming `isConcurrencySafe = true` while actually modifying shared state? How would you design a verification system for this claim?

### Question 4: Recovery Message Engineering
The max-output-tokens recovery injects: "Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened." Why are these specific instructions important? What would happen without them? How would you test that the model actually follows them?

### Question 5: Token Budget vs. Max Turns
The query loop has two different mechanisms to limit how long it runs: `maxTurns` (hard turn count limit) and the token budget system (soft budget with diminishing returns detection). Why have both? When would you use one versus the other? What happens when they conflict?

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace a Complete Turn

Using the source code and the diagrams in this lesson, trace the complete execution path for the following scenario: The user says "Read the file `package.json` and tell me the version."

Document each phase:
1. How does the message enter `QueryEngine.submitMessage()`?
2. What does the context assembly phase do (any compaction needed)?
3. What does the model respond with (assume a `tool_use` for FileRead)?
4. How does the `StreamingToolExecutor` handle this single read-only tool?
5. What happens when the tool result returns and the loop continues?
6. On the second iteration, the model responds with text only. Trace the stop path.

### Part 2: Simulate Error Recovery

Modify the `QueryDeps` to inject a `callModel` fake that:
- First call: yields an assistant message with `apiError: 'max_output_tokens'`
- Second call: yields a normal text response

Write a test that verifies:
- The withheld error is NOT yielded on the first call
- A recovery message is injected into the message history
- The second call succeeds and its response IS yielded
- The returned `Terminal` has `reason: 'completed'`

### Part 3: Build a Concurrency Diagram

Given this sequence of tool calls from the model: `[Grep("foo"), Grep("bar"), Bash("npm test"), FileRead("package.json")]`:

1. How does `partitionToolCalls()` partition these into batches?
2. Draw a timeline showing which tools execute concurrently and which are serialized.
3. What happens if `Bash("npm test")` errors? Which tools are affected?
4. What if `Grep("foo")` errors instead? Does anything cascade?

### Part 4: Design a New Recovery Strategy

The current prompt-too-long recovery cascade is: context collapse drain -> reactive compact -> give up. Design a third strategy that could be inserted between reactive compact and give up: **selective tool result eviction**, which removes the largest tool results from the message history. Specify:
- How would you identify which tool results to evict?
- How would you modify the `State` at the continue site?
- What guard would prevent infinite loops?
- How would you test this in isolation using `QueryDeps`?

---

## 10. KEY TAKEAWAYS

- **The query loop is an async generator** that yields events incrementally and returns a terminal reason. It is the single function where context assembly, model invocation, tool execution, error recovery, and stop-hook evaluation converge.

- **State is reassembled, not mutated** at each continue site. Each transition constructs a new `State` object with a `transition` field that records why the loop continued, creating an implicit but inspectable state machine.

- **Error recovery is cascaded and guarded.** Prompt-too-long tries context collapse, then reactive compaction. Max-output-tokens tries escalation, then multi-turn recovery up to 3 attempts. Every strategy has a guard preventing infinite loops.

- **Streaming tool execution overlaps with model generation.** The `StreamingToolExecutor` begins running tools as they appear in the stream, with concurrency-safe tools running in parallel and non-concurrent tools serialized. Bash errors cascade to siblings; other tool errors do not.

- **Withholding prevents premature termination.** Recoverable API errors are withheld from the yield stream until the recovery cascade is exhausted. This prevents SDK callers from killing a session that could have recovered.

- **Configuration is snapshotted, dependencies are injected.** `buildQueryConfig()` freezes feature gates for the duration of the turn. `QueryDeps` enables testing the loop without mocking module imports.

- **The three-layer architecture separates concerns:** `queryLoop()` owns the state machine and recovery logic, `query()` handles command lifecycle, and `QueryEngine` manages session state, transcript persistence, and SDK formatting.

---

*Next lesson: Lesson 10 — The API Layer: Model Invocation, Streaming, and Prompt Cache Management*
