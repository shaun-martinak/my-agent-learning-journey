# Lesson 5: The Tool Abstraction — Designing a Universal Capability Interface

**Module II: The Tool System**
**Core Question:** What makes a good tool interface for an AI agent, and how does Claude Code's design enable 70+ tools to coexist?

---

## 1. OPENING HOOK

Imagine you are building a house and you hire a contractor. You hand them a toolbox. Inside, there are 70 tools — hammers, drills, saws, levels, tape measures, specialized jigs. The contractor has never seen most of them before. For this system to work, every tool needs to answer the same set of questions before the contractor picks it up: *What does this do? Can I use it safely right now? Will it break anything? Do I need permission first? How do I know it worked?*

If even one tool fails to answer one of those questions — if the circular saw does not declare that it requires safety goggles, or if the jackhammer does not mention that it cannot be used while someone else is operating the drill — the consequences range from wasted effort to catastrophe.

This is the exact problem Claude Code faces. An LLM needs to choose from 70+ tools on every turn: file reads, file writes, shell commands, web searches, grep, glob, notebook edits, MCP integrations from third parties, and more. Some tools are safe to run in parallel; some are not. Some need user permission; some can run freely. Some produce output measured in bytes; others can produce megabytes. The tool abstraction is the contract that makes all of this work — a single TypeScript interface that every tool must implement, with fail-closed defaults that protect the system when a tool author forgets to specify something. Getting this interface right is arguably the most consequential design decision in the entire codebase.

---

## 2. CONCEPTUAL FOUNDATION

### The Problem: N Tools, One Brain

An LLM-based agent is fundamentally a loop: the model thinks, decides to use a tool, receives the result, and thinks again. The engine that runs this loop does not — and cannot — have specialized knowledge of each individual tool. It needs to treat tools uniformly: validate input, check permissions, execute, format the result, render in the UI. If every tool implemented these operations differently, the main loop would be a sprawling mass of `if (toolName === 'Bash') { ... } else if (toolName === 'Grep') { ... }` conditionals. Adding a new tool would mean modifying the engine. That path leads to a codebase that cannot scale.

### The Solution: A Universal Interface

The answer is a classic software engineering pattern — the *interface*. Define a contract that every tool must satisfy. The engine operates on the contract; the tools fulfill it. Claude Code's `Tool` type in `Tool.ts` is this contract. It is one of the largest and most carefully designed interfaces in the codebase: roughly 50 methods and properties that cover everything from input validation to UI rendering to security classification.

### Why So Many Methods?

A naive tool interface might have three methods: `name`, `schema`, and `call`. But in production, a tool must also handle: permission checking (can this tool run with this input?), concurrency safety (can it run alongside other tools?), input validation (is the path a real directory?), output serialization (how do we send the result back to the model?), UI rendering (what does the user see?), activity descriptions (what does the spinner say?), search indexing (can users search through tool results?), and more. Each method in the interface exists because omitting it would push that concern into the main loop — which is exactly the coupling the interface was designed to prevent.

### The Builder Pattern: Fail-Closed Defaults

The most important design insight is not the interface itself but the `buildTool()` function that constructs tools. When a tool author forgets to specify `isConcurrencySafe()`, the default is `false` — the tool is assumed unsafe for parallel execution. When they forget `isReadOnly()`, the default is `false` — the tool is assumed to write. When they forget `checkPermissions()`, the default allows the general permission system to handle it. This is the *fail-closed* principle: when information is missing, the system assumes the most conservative interpretation. The alternative — fail-open, where missing information is treated as "everything is fine" — would mean that every tool author's oversight becomes a potential security hole.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 The Anatomy of a Tool: The `Tool` Type

The complete `Tool` type is defined in `Tool.ts:362-695`. It is a generic type parameterized by three type variables:

```typescript
// Tool.ts:362-366
export type Tool<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = {
  // ...roughly 50 fields and methods
}
```

- `Input` is a Zod schema type for the tool's parameters (what the model sends).
- `Output` is the TypeScript type for the tool's return value (what `call()` produces).
- `P` is the type of progress events the tool emits while running.

These generics ensure that when you define a tool with a specific input schema, the compiler enforces that `call()` receives exactly that type and `renderToolResultMessage()` receives exactly the output type. No runtime type confusion across 70+ tools.

Let us walk through the most important fields, grouped by concern.

**Identity and metadata:**

```typescript
// Tool.ts:371-377, 456
readonly name: string
aliases?: string[]
searchHint?: string   // "find files by name pattern or wildcard"
```

`name` is the primary identifier. `aliases` exist for backward compatibility when tools are renamed — the model may still reference old names. `searchHint` is a short capability phrase used by the ToolSearch system for keyword matching (more on that in section 3.7).

**Schema:**

```typescript
// Tool.ts:394-400
readonly inputSchema: Input
readonly inputJSONSchema?: ToolInputJSONSchema
outputSchema?: z.ZodType<unknown>
```

Every tool defines its input as a Zod schema. This serves triple duty: it is the source of truth for the JSON Schema sent to the API (what the model sees), it provides runtime validation when the model's output is parsed, and it gives TypeScript compile-time type safety inside `call()`.

**The core execution method:**

```typescript
// Tool.ts:379-385
call(
  args: z.infer<Input>,
  context: ToolUseContext,
  canUseTool: CanUseToolFn,
  parentMessage: AssistantMessage,
  onProgress?: ToolCallProgress<P>,
): Promise<ToolResult<Output>>
```

`call()` is the heart of a tool. It receives validated input, a massive context object (section 3.5), a permission-checking callback, the message that triggered the call, and a progress callback. It returns a `ToolResult<Output>` that can include the data, new messages to inject into the conversation, and a context modifier.

**Safety declarations:**

```typescript
// Tool.ts:402-406
isConcurrencySafe(input: z.infer<Input>): boolean
isEnabled(): boolean
isReadOnly(input: z.infer<Input>): boolean
isDestructive?(input: z.infer<Input>): boolean
```

These are not decorations. `isConcurrencySafe` directly controls whether the `StreamingToolExecutor` will run this tool in parallel with others. `isReadOnly` affects permission checking. `isDestructive` flags irreversible operations. Note that both `isConcurrencySafe` and `isReadOnly` take the *input* as a parameter — the same tool can be safe or unsafe depending on what it is asked to do.

**Permission pipeline:**

```typescript
// Tool.ts:489-503, 506-516
validateInput?(input, context): Promise<ValidationResult>
checkPermissions(input, context): Promise<PermissionResult>
getPath?(input): string
preparePermissionMatcher?(input): Promise<(pattern: string) => boolean>
```

Permission checking is a multi-stage pipeline. First, `validateInput()` checks whether the input is structurally sound (does the path exist? is it a directory?). Then `checkPermissions()` runs the tool-specific permission logic. `getPath()` extracts the filesystem path for path-based permission rules. `preparePermissionMatcher()` compiles a closure used to match hook `if` conditions against the input. This is called once per invocation and returns a function that is called per hook pattern — an optimization that avoids redundant parsing.

**Rendering (6 methods):**

```typescript
// Tool.ts:605-667
renderToolUseMessage(input, options): React.ReactNode
renderToolResultMessage?(content, progressMessages, options): React.ReactNode
renderToolUseErrorMessage?(result, options): React.ReactNode
renderToolUseRejectedMessage?(input, options): React.ReactNode
renderToolUseProgressMessage?(progressMessages, options): React.ReactNode
renderGroupedToolUse?(toolUses, options): React.ReactNode | null
```

Each tool controls its own UI at every stage of its lifecycle: when the model invokes it, while it runs, when it succeeds, when it errors, and when the user rejects it. This is a deliberate design choice. The alternative — a central renderer with `switch` statements — would require modifying the renderer every time a tool is added. By pushing rendering into the tool, each tool is a self-contained unit.

### 3.2 `buildTool()`: The Builder Pattern with Fail-Closed Defaults

The critical bridge between the interface and its implementations is `buildTool()`, defined at `Tool.ts:757-792`:

```typescript
// Tool.ts:757-769
const TOOL_DEFAULTS = {
  isEnabled: () => true,
  isConcurrencySafe: (_input?: unknown) => false,    // FAIL-CLOSED
  isReadOnly: (_input?: unknown) => false,            // FAIL-CLOSED
  isDestructive: (_input?: unknown) => false,
  checkPermissions: (input, _ctx?) =>
    Promise.resolve({ behavior: 'allow', updatedInput: input }),
  toAutoClassifierInput: (_input?: unknown) => '',
  userFacingName: (_input?: unknown) => '',
}
```

```typescript
// Tool.ts:783-792
export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  return {
    ...TOOL_DEFAULTS,
    userFacingName: () => def.name,
    ...def,
  } as BuiltTool<D>
}
```

The runtime semantics are a simple object spread: defaults first, then the definition overrides whatever it provides. The *type-level* semantics are more intricate — `BuiltTool<D>` (`Tool.ts:735-741`) uses mapped types to determine, for each defaultable key, whether the definition provides it (use the definition's type) or omits it (use the default's type). This ensures that `buildTool()` returns a complete `Tool` even when the input `ToolDef` is partial.

The critical defaults are `isConcurrencySafe: () => false` and `isReadOnly: () => false`. A comment in the source explains the reasoning:

```
// Defaults (fail-closed where it matters):
// - isConcurrencySafe → false (assume not safe)
// - isReadOnly → false (assume writes)
```

If a tool author creates a new read-only search tool and forgets to set `isConcurrencySafe(true)`, the worst that happens is the tool runs serially when it could have run in parallel — a performance miss, not a correctness bug. If the default were `true` and a non-safe tool forgot to override it, the system could corrupt state by running the tool alongside others.

### 3.3 A Clean Tool Example: GlobTool

`GlobTool.ts` is the cleanest example of a well-formed tool. Let us walk through it as a template.

**Schema definition with `lazySchema`** (`GlobTool.ts:26-36`):

```typescript
const inputSchema = lazySchema(() =>
  z.strictObject({
    pattern: z.string().describe('The glob pattern to match files against'),
    path: z.string().optional().describe(
      'The directory to search in. If not specified, the current working directory will be used...',
    ),
  }),
)
```

`lazySchema()` defers schema construction until first access. The `.describe()` strings are not just documentation — they become part of the JSON Schema sent to the model. The model reads these descriptions to understand how to use the tool. Writing clear, specific descriptions is one of the most impactful things a tool author can do.

**Tool construction** (`GlobTool.ts:57-198`):

```typescript
export const GlobTool = buildTool({
  name: GLOB_TOOL_NAME,
  searchHint: 'find files by name pattern or wildcard',
  maxResultSizeChars: 100_000,
  // ...
} satisfies ToolDef<InputSchema, Output>)
```

The `satisfies ToolDef<InputSchema, Output>` at the end is crucial. It type-checks the entire object literal against the expected tool definition type *without widening it*. If any method has the wrong signature, or a required method is missing, the compiler catches it here — not when the tool is used.

**Safety declarations** (`GlobTool.ts:76-81`):

```typescript
isConcurrencySafe() { return true },
isReadOnly() { return true },
```

GlobTool only reads the filesystem. It cannot affect any other tool's state. So it is both concurrency-safe and read-only.

**Input validation** (`GlobTool.ts:94-133`):

```typescript
async validateInput({ path }): Promise<ValidationResult> {
  if (path) {
    const absolutePath = expandPath(path)
    // SECURITY: Skip filesystem operations for UNC paths
    // to prevent NTLM credential leaks.
    if (absolutePath.startsWith('\\\\') || absolutePath.startsWith('//')) {
      return { result: true }
    }
    let stats
    try {
      stats = await fs.stat(absolutePath)
    } catch (e: unknown) {
      if (isENOENT(e)) {
        const cwdSuggestion = await suggestPathUnderCwd(absolutePath)
        let message = `Directory does not exist: ${path}...`
        if (cwdSuggestion) {
          message += ` Did you mean ${cwdSuggestion}?`
        }
        return { result: false, message, errorCode: 1 }
      }
      throw e
    }
    if (!stats.isDirectory()) {
      return { result: false, message: `Path is not a directory: ${path}`, errorCode: 2 }
    }
  }
  return { result: true }
}
```

Several things to note here. The UNC path check is a real-world security measure — on Windows, accessing a `\\server\share` path can leak NTLM credentials to a remote server. The `suggestPathUnderCwd()` call provides a helpful error: if the model hallucinated a path, the tool suggests a similar one that actually exists. This reduces wasted turns.

**The `call()` implementation** (`GlobTool.ts:154-176`):

```typescript
async call(input, { abortController, getAppState, globLimits }) {
  const start = Date.now()
  const limit = globLimits?.maxResults ?? 100
  const { files, truncated } = await glob(
    input.pattern,
    GlobTool.getPath(input),
    { limit, offset: 0 },
    abortController.signal,
    appState.toolPermissionContext,
  )
  const filenames = files.map(toRelativePath)
  return {
    data: { filenames, durationMs: Date.now() - start, numFiles: filenames.length, truncated },
  }
}
```

The call destructures only the context fields it needs. It respects the `abortController` signal so it can be cancelled. It relativizes paths to save tokens. And it limits results to 100 by default — a guard against the model accidentally globbing `**/*` in a massive repository and blowing out the context window.

**Result serialization** (`GlobTool.ts:177-197`):

```typescript
mapToolResultToToolResultBlockParam(output, toolUseID) {
  if (output.filenames.length === 0) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: 'No files found',
    }
  }
  return {
    tool_use_id: toolUseID,
    type: 'tool_result',
    content: [
      ...output.filenames,
      ...(output.truncated
        ? ['(Results are truncated. Consider using a more specific path or pattern.)']
        : []),
    ].join('\n'),
  }
}
```

This is what the model actually receives. The serialization is separate from the internal `Output` type — the model sees a human-readable string, not a JSON blob. When results are truncated, the tool explicitly tells the model so it can refine its query.

### 3.4 A Complex Tool Example: GrepTool

`GrepTool.ts` shows how the same interface scales to a tool with rich input options. Its schema (`GrepTool.ts:33-90`) defines 12 parameters including `pattern`, `path`, `glob`, `output_mode`, `-A`, `-B`, `-C`, `context`, `-n`, `-i`, `type`, `head_limit`, `offset`, and `multiline`. Several use `semanticNumber()` and `semanticBoolean()` wrappers that coerce common model mistakes (like sending `"true"` instead of `true`, or `"5"` instead of `5`) into the correct types.

GrepTool also demonstrates an important concurrency pattern. Like GlobTool, it declares itself concurrency-safe and read-only:

```typescript
// GrepTool.ts:183-188
isConcurrencySafe() { return true },
isReadOnly() { return true },
```

This means the model can run multiple grep searches in parallel — a common pattern when exploring a codebase.

The `maxResultSizeChars` is set to `20_000` (`GrepTool.ts:164`), matching the tool result persistence threshold. When a grep result exceeds this size, the system saves the full result to a file on disk and sends the model a preview with a file path instead of the full content. This prevents a single grep from consuming the entire context window.

The `DEFAULT_HEAD_LIMIT` of 250 (`GrepTool.ts:108`) is another context-window guard. Without a limit, a broad regex could match thousands of lines and burn 6-24K tokens per call. The limit can be overridden by passing `head_limit=0` explicitly, but the default keeps exploratory searches safe.

### 3.5 The `ToolUseContext`: The Massive Context Object

Every tool's `call()` method receives a `ToolUseContext` — defined at `Tool.ts:158-300`. This is a large object containing everything a tool might need:

```typescript
// Tool.ts:158-300 (abridged)
export type ToolUseContext = {
  options: {
    commands: Command[]
    debug: boolean
    mainLoopModel: string
    tools: Tools
    verbose: boolean
    thinkingConfig: ThinkingConfig
    mcpClients: MCPServerConnection[]
    isNonInteractiveSession: boolean
    agentDefinitions: AgentDefinitionsResult
    maxBudgetUsd?: number
    customSystemPrompt?: string
    appendSystemPrompt?: string
    refreshTools?: () => Tools
  }
  abortController: AbortController
  readFileState: FileStateCache
  getAppState(): AppState
  setAppState(f: (prev: AppState) => AppState): void
  setInProgressToolUseIDs: (f: (prev: Set<string>) => Set<string>) => void
  setResponseLength: (f: (prev: number) => number) => void
  updateFileHistoryState: (updater: (prev: FileHistoryState) => FileHistoryState) => void
  updateAttributionState: (updater: (prev: AttributionState) => AttributionState) => void
  messages: Message[]
  fileReadingLimits?: { maxTokens?: number; maxSizeBytes?: number }
  globLimits?: { maxResults?: number }
  toolDecisions?: Map<string, { source: string; decision: 'accept' | 'reject'; timestamp: number }>
  contentReplacementState?: ContentReplacementState
  // ...and about 15 more fields
}
```

Why is this so large? Because each tool needs access to different slices of the system:
- File tools need `readFileState` and `fileReadingLimits`.
- Agent tools need `agentDefinitions` and `messages`.
- All tools need `abortController` to support cancellation.
- Write tools need `updateFileHistoryState` for undo tracking.
- Budget-aware tools need `maxBudgetUsd`.

The alternative design — passing each tool only the fields it needs — would require the engine to know which tool needs what, reintroducing the per-tool coupling the interface was designed to eliminate. Instead, the context is "take what you need" — a common pattern in dependency injection.

Note that `setAppState` uses an updater function `(prev: AppState) => AppState` rather than taking a new state directly. This mirrors React's `useState` pattern and is safe for concurrent access — multiple tools running in parallel can each read-modify-write without stomping on each other's changes.

### 3.6 Write Tools: Permissions and Path Normalization

`FileWriteTool.ts` shows how write tools differ from read tools. The key additions:

**Path normalization via `backfillObservableInput`** (`FileWriteTool.ts:125-131`):

```typescript
backfillObservableInput(input) {
  // hooks.mdx documents file_path as absolute; expand so hook allowlists
  // can't be bypassed via ~ or relative paths.
  if (typeof input.file_path === 'string') {
    input.file_path = expandPath(input.file_path)
  }
},
```

This is a security measure. Without path normalization, a hook that allows writes to `/home/user/project/*` could be bypassed by the model using `~/project/*` or `./project/*`. `backfillObservableInput` is called on *copies* of the input before observers (hooks, permissions, SDK stream) see it, ensuring consistent path representation.

**Write permission checking** (`FileWriteTool.ts:135-142`):

```typescript
async checkPermissions(input, context): Promise<PermissionDecision> {
  const appState = context.getAppState()
  return checkWritePermissionForTool(
    FileWriteTool,
    input,
    appState.toolPermissionContext,
  )
},
```

Where GlobTool and GrepTool call `checkReadPermissionForTool`, FileWriteTool calls `checkWritePermissionForTool`. The permission system distinguishes reads from writes — you might allow the model to read any file but only write to files in your project directory.

**The `strict` flag** (`FileWriteTool.ts:98`):

```typescript
strict: true,
```

When `strict` is set, the API more strictly adheres to the tool's parameter schema. This is important for write tools where incorrect parameter interpretation could cause data loss.

### 3.7 Deferred Tools and ToolSearch: Managing Prompt Size

With 70+ tools, sending every tool's full schema in the system prompt would consume thousands of tokens before any conversation begins. The ToolSearch system solves this by *deferring* most tools — sending only their names to the model and requiring it to "search" for the full schema before calling them.

`ToolSearchTool.ts` implements this search. The tool takes a query and returns matching tool definitions:

```typescript
// ToolSearchTool.ts:21-33
const inputSchema = lazySchema(() =>
  z.object({
    query: z.string().describe(
      'Query to find deferred tools. Use "select:<tool_name>" for direct selection, or keywords to search.',
    ),
    max_results: z.number().optional().default(5)
      .describe('Maximum number of results to return (default: 5)'),
  }),
)
```

The search algorithm (`ToolSearchTool.ts:186-302`) is a multi-strategy scorer:

1. **Exact name match** — if the query matches a tool name exactly, return it immediately (fast path).
2. **MCP prefix match** — if the query starts with `mcp__`, find all tools from that server.
3. **Keyword scoring** — split the query into terms, score each tool by matching terms against its parsed name parts, `searchHint`, and full description.

The scoring weights (`ToolSearchTool.ts:267-291`) reveal the priority hierarchy:

```typescript
// Exact part match in tool name: 10-12 points
// Substring match in tool name: 5-6 points
// searchHint match: 4 points
// Description match (word boundary): 2 points
```

Tool names are weighted 5x more than descriptions because names are short and curated while descriptions can produce false positives. The `searchHint` field sits in between — it is a curated capability phrase specifically designed for this search. For example, GlobTool has `searchHint: 'find files by name pattern or wildcard'` (`GlobTool.ts:59`), which helps the model find it when searching for "find files" even if the tool name does not contain those words.

The `+` prefix syntax for required terms (`ToolSearchTool.ts:220-229`) lets the model narrow searches: `"+slack send"` requires "slack" in the name while ranking by "send" relevance. This is useful for MCP integrations where server names disambiguate.

Tool descriptions are memoized (`ToolSearchTool.ts:66-86`) to avoid recomputing them on every search. The cache is invalidated when the set of deferred tools changes — for example, when a new MCP server connects mid-session.

### 3.8 The StreamingToolExecutor: Running Tools While the Model Streams

A key performance optimization in Claude Code is that tools can begin executing *before the model finishes generating its response*. The `StreamingToolExecutor` (`StreamingToolExecutor.ts:40-150`) manages this.

```typescript
// StreamingToolExecutor.ts:40-61
export class StreamingToolExecutor {
  private tools: TrackedTool[] = []
  private hasErrored = false
  private siblingAbortController: AbortController

  constructor(
    private readonly toolDefinitions: Tools,
    private readonly canUseTool: CanUseToolFn,
    toolUseContext: ToolUseContext,
  ) {
    this.toolUseContext = toolUseContext
    this.siblingAbortController = createChildAbortController(
      toolUseContext.abortController,
    )
  }
}
```

Each tool tracked by the executor has a status: `queued`, `executing`, `completed`, or `yielded`. The concurrency model is:

```typescript
// StreamingToolExecutor.ts:129-135
private canExecuteTool(isConcurrencySafe: boolean): boolean {
  const executingTools = this.tools.filter(t => t.status === 'executing')
  return (
    executingTools.length === 0 ||
    (isConcurrencySafe && executingTools.every(t => t.isConcurrencySafe))
  )
}
```

Translation: a tool can execute if nothing else is running, OR if both it and all currently executing tools are concurrency-safe. This is the rule that makes `isConcurrencySafe() => false` fail-closed — if any tool in the queue declares itself unsafe, it gets exclusive access.

When a tool is added (`StreamingToolExecutor.ts:76-124`), the executor parses its input and checks `isConcurrencySafe` *defensively*:

```typescript
// StreamingToolExecutor.ts:104-113
const parsedInput = toolDefinition.inputSchema.safeParse(block.input)
const isConcurrencySafe = parsedInput?.success
  ? (() => {
      try {
        return Boolean(toolDefinition.isConcurrencySafe(parsedInput.data))
      } catch {
        return false   // If isConcurrencySafe throws, assume unsafe
      }
    })()
  : false   // If input can't be parsed, assume unsafe
```

Two levels of fail-closed defense: if the input fails to parse, the tool is assumed unsafe. If `isConcurrencySafe()` itself throws an exception, the tool is assumed unsafe. This ensures that no bug in the tool implementation can accidentally enable unsafe concurrency.

The `siblingAbortController` (`StreamingToolExecutor.ts:47-48`) is a child of the main abort controller. When a Bash tool errors, the sibling controller fires so that other running tools are cancelled immediately — but the parent controller is *not* aborted, so the main query loop can continue with the error results.

### 3.9 Tool Registration: How `getAllBaseTools()` Assembles the Pool

`tools.ts:193-251` is the single source of truth for all available tools:

```typescript
// tools.ts:193-251 (abridged)
export function getAllBaseTools(): Tools {
  return [
    AgentTool,
    TaskOutputTool,
    BashTool,
    ...(hasEmbeddedSearchTools() ? [] : [GlobTool, GrepTool]),
    ExitPlanModeV2Tool,
    FileReadTool,
    FileEditTool,
    FileWriteTool,
    NotebookEditTool,
    WebFetchTool,
    TodoWriteTool,
    WebSearchTool,
    // ...many more
    ...(isToolSearchEnabledOptimistic() ? [ToolSearchTool] : []),
  ]
}
```

Several patterns are visible:

**Conditional inclusion** — Many tools are included only when a feature flag is active. The `feature()` function from `bun:bundle` is evaluated at *bundle time*, enabling dead code elimination. Feature-flagged tools like `SleepTool`, `MonitorTool`, and `CronTools` are completely absent from the production bundle unless their flag is set. This is why they use `require()` instead of `import` — dynamic `require` at bundle-time lets the bundler strip unreachable code.

**Environment-based inclusion** — `process.env.USER_TYPE === 'ant'` gates internal-only tools like `ConfigTool`, `TungstenTool`, and `REPLTool`.

**Lazy requires for circular dependencies** (`tools.ts:63-72`):

```typescript
const getTeamCreateTool = () =>
  require('./tools/TeamCreateTool/TeamCreateTool.js')
    .TeamCreateTool as typeof import('./tools/TeamCreateTool/TeamCreateTool.js').TeamCreateTool
```

Some tools have import chains that circle back to `tools.ts`. The lazy `require()` pattern breaks the cycle — the import happens at call time, not at module load time.

**The filtering pipeline** (`tools.ts:271-327`) applies permission deny rules and enabled checks:

```typescript
// tools.ts:325-326
const isEnabled = allowedTools.map(_ => _.isEnabled())
return allowedTools.filter((_, i) => isEnabled[i])
```

This is where a tool's `isEnabled()` method — one of the `buildTool` defaults — matters. A tool can disable itself at runtime based on environment, configuration, or feature flags.

### 3.10 Dynamic Descriptions: Tools That Explain Themselves

Several tools have descriptions that vary based on context. The `description` method signature (`Tool.ts:386-393`) receives the current input and options:

```typescript
description(
  input: z.infer<Input>,
  options: {
    isNonInteractiveSession: boolean
    toolPermissionContext: ToolPermissionContext
    tools: Tools
  },
): Promise<string>
```

This is distinct from `prompt()`, which generates the system-prompt-level description. `description()` is called per tool-use and can vary based on the specific input. The `tools` parameter lets a tool adjust its description based on what other tools are available — for example, GrepTool might mention Glob as an alternative if it is in the tool pool.

The `prompt()` method (`Tool.ts:518-523`) generates the text that appears in the system prompt:

```typescript
prompt(options: {
  getToolPermissionContext: () => Promise<ToolPermissionContext>
  tools: Tools
  agents: AgentDefinition[]
  allowedAgentTypes?: string[]
}): Promise<string>
```

For FileWriteTool, `prompt()` calls `getWriteToolDescription()` (`FileWriteTool.ts:108-109`), which likely generates permission-context-aware instructions. For GrepTool, `prompt()` calls `getDescription()` (`GrepTool.ts:241-243`), which may vary based on available features.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Fail-Closed Defaults
**Where:** `Tool.ts:757-769` (`TOOL_DEFAULTS`)
**Why:** When a tool author omits a safety declaration, the system must assume the worst case. `isConcurrencySafe` defaults to `false`; `isReadOnly` defaults to `false`.
**When to use:** Any interface where missing information has security or correctness implications. **When not to use:** When the conservative default would make the system unusable (e.g., `isEnabled` defaults to `true`, not `false`, because disabling every new tool by default would break development flow).

### Pattern 2: Builder Pattern with Type-Level Spread
**Where:** `Tool.ts:783-792` (`buildTool()`) and `Tool.ts:735-741` (`BuiltTool<D>`)
**Why:** Ensures every tool is a complete `Tool` object at both runtime and compile time, even when the definition is partial. The `BuiltTool<D>` mapped type mirrors the runtime spread at the type level.
**When to use:** When an interface has many methods and you want safe defaults without requiring all implementors to specify everything.

### Pattern 3: Lazy Schema Construction
**Where:** `GlobTool.ts:26-36`, `GrepTool.ts:33-90` (`lazySchema()`)
**Why:** Zod schema construction has non-trivial cost. Deferring it until first access avoids paying that cost for tools that are never used in a session.
**When to use:** Schema-heavy systems where not all schemas are needed on every run.

### Pattern 4: Semantic Coercion Wrappers
**Where:** `GrepTool.ts:58-86` (`semanticNumber()`, `semanticBoolean()`)
**Why:** LLMs frequently produce `"true"` instead of `true` or `"5"` instead of `5`. Rather than failing, these wrappers coerce common mistakes into correct types.
**When to use:** Any system where inputs come from an LLM rather than a programmer. **When not to use:** APIs consumed by human developers, where strict types catch real bugs.

### Pattern 5: Context Object (Fat Parameter)
**Where:** `Tool.ts:158-300` (`ToolUseContext`)
**Why:** Tools need access to different subsets of system state. Passing individual parameters would couple the engine to each tool's needs. The context object decouples them: the engine always passes the same object; each tool takes what it needs.
**When to use:** When you have many consumers with overlapping but non-identical dependency sets. **When not to use:** When you want to enforce minimal knowledge — the context object does not prevent tools from accessing things they should not.

### Pattern 6: Sibling Abort Controller
**Where:** `StreamingToolExecutor.ts:47-48, 59-61`
**Why:** When a parallel tool errors, sibling tools should be cancelled, but the parent query loop should continue (to process the error results). A child abort controller lets the executor cancel its subtree without affecting the parent.
**When to use:** Hierarchical cancellation where different levels need different abort semantics.

### Pattern 7: Two-Phase Permission Checking
**Where:** `Tool.ts:489-503` (`validateInput` then `checkPermissions`)
**Why:** Input validation ("does this path exist?") and permission checking ("is the user allowed to write here?") are separate concerns. Validation runs first — there is no point checking permissions for an invalid path.
**When to use:** Any security-sensitive operation where pre-conditions and authorization are distinct.

### Pattern 8: Deferred Loading with Search
**Where:** `ToolSearchTool.ts`, `Tool.ts:439-449` (`shouldDefer`, `alwaysLoad`)
**Why:** Sending 70+ full tool schemas in every prompt wastes tokens. Deferred tools send only their names; the model uses ToolSearch to load the full schema when needed.
**When to use:** Systems where the number of capabilities exceeds what fits in a prompt. **When not to use:** Systems where the latency of an extra search round-trip is unacceptable.

### Pattern 9: Output Budget with Persistence
**Where:** `Tool.ts:457-467` (`maxResultSizeChars`)
**Why:** A single grep or file read could produce megabytes of output. `maxResultSizeChars` triggers persistence to disk when exceeded — the model gets a preview and a file path instead of the full content.
**When to use:** Any tool whose output is unbounded. Set to `Infinity` for tools that self-bound (like FileReadTool, which has its own limits).

### Pattern 10: Grouped Rendering
**Where:** `Tool.ts:678-694` (`renderGroupedToolUse`)
**Why:** When the model runs five parallel grep calls, showing them individually creates noise. `renderGroupedToolUse` lets a tool render all its parallel instances as a single UI group.
**When to use:** Tools that are commonly invoked in parallel batches.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Fail Closed on Safety, Fail Open on Availability
**Evidence:** `isConcurrencySafe` defaults to `false`; `isEnabled` defaults to `true` (`Tool.ts:757-769`).
**Application:** When designing interfaces where missing information has different consequences, choose the default that minimizes damage. For safety properties, assume the worst. For availability properties, assume the best.

### Principle 2: Put Descriptions Where the Consumer Is
**Evidence:** Tool input schemas use `.describe()` strings that become part of the JSON Schema the model reads (`GlobTool.ts:28-34`). The description is co-located with the field definition, not in a separate prompt file.
**Application:** In LLM tool systems, the schema description IS the documentation. Write it for the LLM, not for human developers. Be specific, give examples, state constraints.

### Principle 3: Validate Before Authorizing
**Evidence:** `validateInput()` runs before `checkPermissions()` in the execution pipeline (`Tool.ts:489-503`).
**Application:** Always check whether an operation is even possible before checking whether it is allowed. This saves the user from being prompted for permission on an operation that would fail anyway.

### Principle 4: Self-Contained Modules Over Central Switches
**Evidence:** Each tool owns its own rendering (6 render methods), its own permission checking, its own validation, and its own serialization. There is no central `ToolRenderer.tsx` with a switch statement.
**Application:** When the number of implementations will grow over time (as tools do), push per-implementation logic into the implementation. The engine should be implementation-agnostic.

### Principle 5: Coerce LLM Inputs Generously
**Evidence:** `semanticNumber()` and `semanticBoolean()` wrappers in GrepTool (`GrepTool.ts:58-86`) accept strings where numbers or booleans are expected.
**Application:** LLMs are not precise serializers. Build input schemas that tolerate common model mistakes (wrong types, extra whitespace, "null" as a string) rather than rejecting them.

### Principle 6: Guard Context Window Budgets at the Tool Level
**Evidence:** `maxResultSizeChars` on every tool (`Tool.ts:457-467`), `DEFAULT_HEAD_LIMIT` in GrepTool (`GrepTool.ts:108`), glob result limit of 100 (`GlobTool.ts:157`).
**Application:** Every tool that produces output should have a default cap. Uncapped tool output is the leading cause of context window exhaustion in LLM agent loops.

### Principle 7: Use Abort Controllers Hierarchically
**Evidence:** `StreamingToolExecutor` creates a child abort controller (`StreamingToolExecutor.ts:59-61`) so it can cancel sibling tools without aborting the parent query.
**Application:** In concurrent execution systems, cancellation should be scoped. A failure in one subtree should not necessarily cancel the root.

---

## 6. NON-TECHNICAL TRANSLATION

### The Restaurant Kitchen Analogy

Imagine a large restaurant kitchen with 70 cooking stations, each run by a different chef. One station makes sushi. Another grills steaks. Another bakes bread. The head chef (the LLM) decides what to cook based on customer orders (user messages). The kitchen manager (the tool executor) coordinates everything.

For this kitchen to function, every station must follow a **standard operating protocol**:

1. **Menu card** (inputSchema): What ingredients does this station need? The sushi station needs fish type, rice amount, and wasabi preference. The grill station needs meat cut, temperature, and sauce choice. These are written on a card that the head chef reads to know what to order.

2. **Safety rating** (isConcurrencySafe): Can this station operate while others are cooking? The salad station can — it is just chopping vegetables. The flambe station cannot — it literally sets fire to things and needs the area clear.

3. **Food safety check** (validateInput): Before cooking, verify the ingredients are valid. If the head chef orders "grill the fish at 9000 degrees," the grill station rejects this before even turning on the burner.

4. **Manager approval** (checkPermissions): Some dishes require manager sign-off. The regular pasta station can cook freely. The station that uses the customer's own brought-in ingredients needs approval first — the manager wants to verify those ingredients are safe.

5. **Plating instructions** (renderToolResultMessage): How does the finished dish look when it goes to the customer? Each station plates its own food — the sushi station arranges sashimi on a wooden board; the grill station presents steak on a hot iron plate.

6. **Portion limits** (maxResultSizeChars): No station can plate a serving larger than the table can hold. If the pasta station makes enough for 20 people, it sends a sample portion to the table and tells the customer the rest is in the kitchen.

The **buildTool** function is the *default operating protocol handbook*. When a new station opens and its chef forgets to specify whether it is safe to operate alongside others, the handbook says "assume NO" — because the consequence of wrongly allowing parallel operation (a kitchen fire) is worse than the consequence of wrongly preventing it (slightly slower service).

The **ToolSearch** system is like the kitchen directory. Not all 70 stations are listed on the customer's menu — that would be overwhelming. Instead, the main stations are listed, and the head chef can ask "what stations handle Japanese food?" to discover the sushi, ramen, and tempura stations.

---

## 7. CONNECTIONS

### Links to Previous Lessons

**Lesson 1 (The 30,000-Foot View):** Lesson 1 introduced the agent loop: think, act, observe, repeat. This lesson reveals what "act" actually means — the tool interface is the contract that makes the "act" step pluggable. Without it, the agent loop would be hardcoded to a fixed set of capabilities.

**Lesson 2 (Startup and Initialization):** The tool pool is assembled during initialization. `getAllBaseTools()` runs at startup, feature flags are evaluated, conditional `require()` calls load optional tools. Understanding tools.ts requires understanding the initialization sequence from Lesson 2.

**Lesson 3 (State Management):** `ToolUseContext` contains `getAppState()` and `setAppState()` — the same immutable state management system covered in Lesson 3. Tools are the primary *consumers* of that state. The `contextModifier` field in `ToolResult` lets a tool update the context for subsequent tools in the same turn — a direct interaction with the state management architecture.

**Lesson 4 (The Type System):** `buildTool()` and `BuiltTool<D>` are among the most sophisticated type-level constructs in the codebase. The `satisfies ToolDef<InputSchema, Output>` pattern, the mapped type that mirrors runtime spread at the type level, and the generic constraints on `Tool<Input, Output, Progress>` all build on the type patterns from Lesson 4. Branded types from Lesson 4 also appear in `ToolUseContext` via `AgentId`, `UUID`, and `SessionId`.

### Links to Future Lessons

**Lesson 6 (Permission System):** This lesson touched on `checkPermissions()`, `validateInput()`, and `preparePermissionMatcher()`, but the full permission pipeline — how `ToolPermissionContext` is built, how deny/allow/ask rules are matched, how the user is prompted — is Lesson 6's domain.

**Lesson 7 (The Bash Tool):** BashTool is the most complex individual tool, with shell parsing, command classification, timeout handling, and sandbox integration. It deserves its own lesson as a case study of the tool interface under extreme complexity.

**Lesson 8 (MCP Integration):** MCP (Model Context Protocol) tools follow the same `Tool` interface but are constructed dynamically from external server definitions. Lesson 8 covers how MCP tools are adapted to the native tool interface, including `isMcp`, `mcpInfo`, `alwaysLoad`, and the `mcp__server__tool` naming convention.

**Lesson 9+ (The Agent Loop):** The `StreamingToolExecutor` is one component of the larger query execution pipeline. How the main loop decides which tools to call, how tool results are injected into the conversation, and how the model decides to stop calling tools — these are the agent loop's concerns.

---

## 8. DISCUSSION QUESTIONS

1. **The fail-closed default for `isConcurrencySafe` sacrifices performance (serial execution) for safety (no concurrent state corruption). Can you think of a domain where the opposite tradeoff — fail-open concurrency — would be appropriate? What properties of that domain make it safe?**

2. **The `ToolUseContext` is a large "god object" that every tool receives. What are the advantages and disadvantages of this approach compared to defining a specific context type per tool? How would you refactor it if the codebase grew to 200+ tools?**

3. **The `semanticNumber()` and `semanticBoolean()` wrappers coerce LLM mistakes into valid types. Should this tolerance extend to field names (e.g., accepting `file` as an alias for `file_path`)? What are the risks of being too accommodating?**

4. **ToolSearch defers tools to save prompt tokens, but adds a round-trip latency when the model needs a deferred tool. How would you design a system that predicts which tools the model will need based on the user's query and pre-loads them? What signals would you use?**

5. **The `StreamingToolExecutor` cancels sibling tools when one errors. In what scenarios might you want sibling tools to continue running despite an error? How would you modify the design to support both behaviors?**

---

## 9. HANDS-ON EXERCISE

### Exercise: Build a Tool from Scratch

You will implement a `WordCountTool` that counts words, lines, and characters in a file — a simplified version of the Unix `wc` command. This exercise tests your understanding of every major concept from this lesson.

#### Part 1: Define the Schema

Create the input and output schemas using Zod with `lazySchema`. Your input schema should accept:
- `file_path` (required string): The absolute path to the file.
- `mode` (optional enum: `"words"`, `"lines"`, `"chars"`, `"all"`): What to count. Default: `"all"`.

Your output schema should include:
- `words`, `lines`, `chars` (all numbers)
- `file_path` (string)
- `durationMs` (number)

Write `.describe()` strings for every field as if an LLM will read them.

#### Part 2: Implement the Tool

Use `buildTool()` and `satisfies ToolDef<InputSchema, Output>`. Implement:
- `isConcurrencySafe() => true` (explain why in a comment)
- `isReadOnly() => true` (explain why in a comment)
- `validateInput()` that checks the file exists and is not a directory
- `checkPermissions()` that delegates to `checkReadPermissionForTool`
- `call()` that reads the file and counts words/lines/chars
- `mapToolResultToToolResultBlockParam()` that formats output for the model
- `maxResultSizeChars` set appropriately (explain your choice)

#### Part 3: Handle Edge Cases

Add handling for:
- Binary files (return an error instead of counting garbage)
- Files that do not exist (provide `suggestPathUnderCwd` hint)
- UNC paths on Windows (skip to prevent NTLM credential leaks)
- Extremely large files (refuse to count files over 10MB to avoid memory issues)

#### Part 4: Register the Tool

Write the line that would add your tool to `getAllBaseTools()` in `tools.ts`. Would you gate it behind a feature flag? Would you make it a deferred tool? Justify your choices.

---

## 10. KEY TAKEAWAYS

- **The `Tool` type is a ~50-method interface that covers the entire lifecycle of a tool invocation**: from input schema to execution to UI rendering to search indexing. This comprehensiveness is what allows 70+ tools to coexist without the engine needing per-tool knowledge.

- **`buildTool()` supplies fail-closed defaults**: `isConcurrencySafe` defaults to `false`, `isReadOnly` defaults to `false`. This means that forgetting to specify safety properties causes conservative behavior, not unsafe behavior.

- **Every tool is a self-contained module**: it owns its schema, its validation, its permissions, its execution, its rendering, and its serialization. The engine is tool-agnostic.

- **The `ToolUseContext` is a dependency-injection pattern**: a single large context object that every tool receives, allowing each tool to access the system state it needs without coupling the engine to tool-specific requirements.

- **Tool registration in `getAllBaseTools()` uses conditional inclusion**: feature flags, environment variables, and lazy requires control which tools enter the pool, supporting dead code elimination, environment-specific builds, and circular dependency breaking.

- **The ToolSearch system manages prompt size**: deferred tools send only their names to the model; the model uses keyword search to load full schemas on demand, trading a round-trip for significant token savings.

- **The `StreamingToolExecutor` enables concurrent tool execution with safety guards**: concurrency-safe tools run in parallel; unsafe tools get exclusive access; errors in one tool cancel siblings via a hierarchical abort controller.
