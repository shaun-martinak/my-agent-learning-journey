# Lesson 4: The Type System — Contracts That Prevent Chaos

**Module I: Foundation & Entry**
**Core Question:** How does TypeScript's type system serve as the architectural backbone of a large AI application?

---

## 1. OPENING HOOK

In September 2022, a developer at a financial services company pushed a change that swapped two string parameters in a function call. Both were UUIDs. Both were strings. The compiler said nothing. The tests passed — they were mocked. The bug deployed to production and transferred $2.3 million between the wrong accounts.

The fix was one line. The investigation took three weeks. The root cause? Every ID in the system was typed as `string`.

Claude Code has dozens of identifiers flowing through its system: session IDs, agent IDs, tool use IDs, task IDs, message IDs. Any two of them could be accidentally swapped in a function call. A session ID passed where an agent ID is expected. A tool use ID stored in a task ID field. Every one of these mixups would compile, run, and produce wrong behavior that's excruciating to debug.

The solution is four lines of code:

```typescript
export type SessionId = string & { readonly __brand: 'SessionId' }
export type AgentId = string & { readonly __brand: 'AgentId' }
```

After this, passing a `SessionId` where an `AgentId` is expected is a **compile error**. Not a runtime error. Not a test failure. A red squiggle in your editor before you even save the file.

This lesson is about how TypeScript's type system — branded types, discriminated unions, generic constraints, `DeepImmutable`, Zod schemas, and the `satisfies` keyword — serves as Claude Code's first line of defense against an entire category of bugs. Types aren't documentation in this codebase. They're *architecture*.

---

## 2. CONCEPTUAL FOUNDATION

### Types as Architecture

Most developers think of types as annotations — labels you put on variables to help the IDE. In Claude Code, types serve a fundamentally different purpose: **they encode architectural decisions that the compiler enforces**.

Consider these three architectural rules:
1. "AppState must never be mutated in place" → enforced by `DeepImmutable<AppState>`
2. "Every tool must declare whether it's safe to run concurrently" → enforced by the `Tool<I, O, P>` generic requiring `isConcurrencySafe()`
3. "Session IDs and Agent IDs must never be confused" → enforced by branded types

Without the type system, these rules exist as comments, code review conventions, or institutional knowledge. With the type system, they exist as compiler errors. Comments can be ignored. Conventions can be forgotten. Compiler errors cannot be shipped.

### The Five Type Patterns

Claude Code employs five major type patterns, each solving a distinct class of problems:

| Pattern | Problem Solved | Example |
|---------|---------------|---------|
| **Branded Types** | "String soup" — different identifiers with the same runtime type | `SessionId`, `AgentId` |
| **Discriminated Unions** | Polymorphism without class hierarchies — "this value is one of N shapes" | `Command`, `PluginError`, `PermissionResult` |
| **Generic Contracts** | Tool interface that's type-safe for 70+ different implementations | `Tool<Input, Output, Progress>` |
| **`DeepImmutable`** | Preventing accidental mutation of shared state | `AppState`, `ToolPermissionContext` |
| **Zod Schemas** | Bridging compile-time types and runtime validation for untrusted input | Tool input schemas, settings validation |

Each pattern will get its own deep dive below. But first, understand the unifying principle: **the type system is Claude Code's cheapest testing infrastructure**. Every type constraint is a test that runs at compile time, requires zero maintenance, and can never be skipped.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 Branded Types: Defeating String Soup

The problem is universal: most systems have multiple kinds of identifiers, and they're all strings. User IDs, order IDs, session IDs — at the runtime level, they're indistinguishable. Pass the wrong one to a function, and you get a bug that compiles and runs but produces wrong results.

Claude Code's solution uses TypeScript's intersection types to create "branded" strings:

```typescript
// types/ids.ts — COMPLETE FILE
export type SessionId = string & { readonly __brand: 'SessionId' }
export type AgentId = string & { readonly __brand: 'AgentId' }

export function asSessionId(id: string): SessionId {
  return id as SessionId
}

export function asAgentId(id: string): AgentId {
  return id as AgentId
}

const AGENT_ID_PATTERN = /^a(?:.+-)?[0-9a-f]{16}$/

export function toAgentId(s: string): AgentId | null {
  return AGENT_ID_PATTERN.test(s) ? (s as AgentId) : null
}
```

How does this work? `SessionId` is `string & { readonly __brand: 'SessionId' }`. At runtime, the `__brand` property doesn't exist — it's a phantom type. The intersection just tells TypeScript that a `SessionId` is a string that *also* has a `__brand` property of type `'SessionId'`. Since no plain `string` has this property, TypeScript won't let you use a plain string where a `SessionId` is expected:

```typescript
function resumeSession(id: SessionId): void { ... }

const sessionId: SessionId = asSessionId('abc-123')
const agentId: AgentId = asAgentId('a-deadbeef01234567')

resumeSession(sessionId)  // ✅ Compiles
resumeSession(agentId)    // ❌ Error: AgentId is not assignable to SessionId
resumeSession('abc-123')  // ❌ Error: string is not assignable to SessionId
```

The `as` casts in `asSessionId` and `asAgentId` are the *only* places where the brand is applied. They're the "trust boundary" — the point where raw strings become branded types. Everything downstream is type-safe.

Notice `toAgentId` — the validating constructor:

```typescript
export function toAgentId(s: string): AgentId | null {
  return AGENT_ID_PATTERN.test(s) ? (s as AgentId) : null
}
```

This combines runtime validation (regex check) with compile-time branding. If the string doesn't match the agent ID format (`a` + optional label + 16 hex chars), you get `null`. If it does, you get a branded `AgentId`. The caller must handle both cases — the type system forces it.

**Cost of this pattern:** Zero runtime overhead. The `__brand` property never exists at runtime. It's purely a compile-time construct.

### 3.2 Discriminated Unions: Polymorphism Without Classes

Claude Code uses discriminated unions extensively — over a dozen major ones across the codebase. Let's examine three that illustrate different scales of the pattern.

**Small: `ValidationResult` (2 variants)**

```typescript
// Tool.ts, lines 95-101
export type ValidationResult =
  | { result: true }
  | { result: false; message: string; errorCode: number }
```

The discriminant is `result: boolean`. When you check `if (result.result === false)`, TypeScript narrows the type and knows that `message` and `errorCode` exist. When `result.result === true`, they don't — and accessing them is a compile error.

**Medium: `Command` (3 variants)**

```typescript
// types/command.ts
type Command = CommandBase & (PromptCommand | LocalCommand | LocalJSXCommand)

type PromptCommand = {
  type: 'prompt'
  progressMessage: string
  contentLength: number
  allowedTools?: string[]
  getPromptForCommand(args: string, context: ToolUseContext): Promise<ContentBlockParam[]>
}

type LocalCommand = {
  type: 'local'
  supportsNonInteractive: boolean
  load: () => Promise<LocalCommandModule>
}

type LocalJSXCommand = {
  type: 'local-jsx'
  load: () => Promise<LocalJSXCommandModule>
}
```

The discriminant is `type: 'prompt' | 'local' | 'local-jsx'`. This union intersected with `CommandBase` means every command has shared properties (name, description, aliases) plus variant-specific ones. A `PromptCommand` has `getPromptForCommand`; a `LocalCommand` has `load` returning a different module shape.

The key insight: **this replaces class hierarchies**. Instead of `abstract class Command` with three subclasses, you have a union type. No inheritance, no `super()` calls, no virtual methods. Just data shapes with a tag.

**Large: `PluginError` (21+ variants)**

```typescript
// types/plugin.ts (conceptual — 21 variants)
export type PluginError =
  | { type: 'path-not-found'; source: string; plugin: string; path: string }
  | { type: 'git-auth-failed'; source: string; url: string; method: 'ssh' | 'https' }
  | { type: 'git-timeout'; source: string; url: string; timeoutMs: number }
  | { type: 'network-error'; source: string; error: string }
  | { type: 'manifest-parse-error'; source: string; error: string }
  | { type: 'manifest-validation-error'; source: string; errors: ValidationError[] }
  | { type: 'mcp-config-invalid'; source: string; serverName: string; error: string }
  | { type: 'lsp-server-crashed'; source: string; serverName: string; error: string }
  | { type: 'marketplace-blocked-by-policy'; source: string; marketplace: string }
  // ... 12 more variants
  | { type: 'generic-error'; source: string; error: string }
```

Every variant has `type` (the discriminant) and `source` (shared context). Each variant adds fields specific to that error: `git-auth-failed` has `url` and `method`; `lsp-server-crashed` has `serverName` and `error`.

The exhaustive error handler shows the pattern's power:

```typescript
export function getPluginErrorMessage(error: PluginError): string {
  switch (error.type) {
    case 'path-not-found':
      return `Component path not found: ${error.path}`
    case 'git-auth-failed':
      return `Authentication failed for ${error.url} (${error.method})`
    case 'git-timeout':
      return `Clone timed out after ${error.timeoutMs}ms: ${error.url}`
    // ... 18 more cases
    case 'generic-error':
      return error.error
  }
}
```

If a new variant is added to `PluginError` but the switch isn't updated, TypeScript produces a compile error (with `noImplicitReturns`). The type system ensures error handling stays in sync with error definitions.

**Recursive: `PermissionDecisionReason`**

The most sophisticated union in the codebase is recursive:

```typescript
// types/permissions.ts (conceptual)
type PermissionDecisionReason =
  | { type: 'rule'; rule: PermissionRule }
  | { type: 'mode'; mode: PermissionMode }
  | { type: 'subcommandResults'; results: Map<string, PermissionResult> }  // ← recursive!
  | { type: 'hook'; hookName: string }
  | { type: 'classifier'; result: ClassifierResult }
  | { type: 'safetyCheck'; classifierApprovable: boolean }
  | { type: 'other'; reason: string }
```

The `subcommandResults` variant contains a `Map<string, PermissionResult>`, which itself contains `PermissionDecisionReason`. This recursion models the reality that a Bash command can contain subcommands (e.g., `git add && git commit`), each with its own permission decision. The type system captures this tree structure naturally.

### 3.3 The `Tool<Input, Output, Progress>` Generic: Three-Parameter Contract

The crown jewel of Claude Code's type system is the `Tool` generic. It uses three type parameters to encode the complete contract between a tool definition and the system that executes it:

```typescript
// Tool.ts, line 362
export type Tool<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = {
  name: string
  inputSchema: Input  // The Zod schema type

  call(
    args: z.infer<Input>,      // Runtime type extracted from schema
    context: ToolUseContext,
    canUseTool: CanUseToolFn,
    parentMessage: AssistantMessage,
    onProgress?: ToolCallProgress<P>,  // Progress type
  ): Promise<ToolResult<Output>>       // Output type

  description(input: z.infer<Input>, ...): Promise<string>
  userFacingName(input: Partial<z.infer<Input>> | undefined): string
  isConcurrencySafe(input: z.infer<Input>): boolean
  isReadOnly(input: z.infer<Input>): boolean
  checkPermissions(input: z.infer<Input>, context: ToolUseContext): Promise<PermissionResult>
  mapToolResultToToolResultBlockParam(content: Output, toolUseID: string): ToolResultBlockParam

  // ... 20+ more methods, all using z.infer<Input> and Output
}
```

**Parameter 1: `Input`** — A Zod schema type. Every method that touches tool input uses `z.infer<Input>` to extract the runtime type. This means the GrepTool's `call` method receives `{ pattern: string, path?: string, ... }` — fully typed, straight from the schema.

**Parameter 2: `Output`** — The return type. `call()` returns `Promise<ToolResult<Output>>`, and `mapToolResultToToolResultBlockParam` accepts `Output`. If the GlobTool returns `string[]`, every downstream handler knows it's `string[]`.

**Parameter 3: `P extends ToolProgressData`** — Progress events. The BashTool emits `BashProgress` (with `fullOutput`, `elapsedTimeSeconds`, `totalBytes`). The AgentTool emits `AgentToolProgress`. The type system ensures that progress handlers receive the correct event shape for each tool.

**The `buildTool` Pattern: Optional Methods with Safe Defaults**

Tool authors shouldn't need to implement every method. But tool consumers need every method to exist. The `ToolDef` + `buildTool` pattern bridges this gap:

```typescript
// Tool.ts, lines 721-726
type DefaultableToolKeys =
  | 'isEnabled' | 'isConcurrencySafe' | 'isReadOnly'
  | 'isDestructive' | 'checkPermissions' | 'toAutoClassifierInput'
  | 'userFacingName'

type ToolDef<I, O, P> =
  Omit<Tool<I, O, P>, DefaultableToolKeys> &        // Required methods
  Partial<Pick<Tool<I, O, P>, DefaultableToolKeys>>  // Optional methods
```

`ToolDef` makes 7 methods optional. `buildTool` fills them in with safe defaults:

```typescript
// Tool.ts, lines 757-792
const TOOL_DEFAULTS = {
  isEnabled: () => true,
  isConcurrencySafe: () => false,   // Fail-closed: assume NOT safe
  isReadOnly: () => false,           // Assume tool WRITES
  isDestructive: () => false,
  checkPermissions: (input) => Promise.resolve({ behavior: 'allow', updatedInput: input }),
  toAutoClassifierInput: () => '',   // Skip classifier by default
  userFacingName: () => '',          // Will be overridden to tool name
}

export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  return {
    ...TOOL_DEFAULTS,
    userFacingName: () => def.name,
    ...def,           // User's definition overrides defaults
  } as BuiltTool<D>
}
```

**The defaults are fail-closed.** If a tool author forgets `isConcurrencySafe`, it defaults to `false` — the tool will run exclusively, never in parallel. If they forget `isReadOnly`, it defaults to `false` — the tool is assumed to write. Safe assumptions. Never dangerous ones.

**The `satisfies` Keyword**

Every tool uses `satisfies` to ensure the object literal conforms to `ToolDef` while preserving exact types:

```typescript
// tools/GrepTool/GrepTool.ts
export const GrepTool = buildTool({
  name: 'Grep',
  searchHint: 'search file contents with regex',
  // ... 20+ method implementations
} satisfies ToolDef<InputSchema, Output>)
```

Why `satisfies` instead of `: ToolDef<...>`? Because `satisfies` checks the type *without widening*. The object literal's exact type flows into `buildTool`, preserving literal string types and exact method signatures. With `: ToolDef<...>`, the type would be widened to the union, losing precision.

### 3.4 `DeepImmutable`: Compile-Time Mutation Prevention

Lesson 3 showed how `DeepImmutable<AppState>` prevents mutations. But how is `DeepImmutable` actually defined?

The concept is a recursive mapped type that adds `readonly` to every property at every level of nesting:

```typescript
// Conceptual definition (the codebase uses a utility type)
type DeepImmutable<T> =
  T extends Map<infer K, infer V> ? ReadonlyMap<DeepImmutable<K>, DeepImmutable<V>> :
  T extends Set<infer V> ? ReadonlySet<DeepImmutable<V>> :
  T extends Array<infer V> ? ReadonlyArray<DeepImmutable<V>> :
  T extends object ? { readonly [K in keyof T]: DeepImmutable<T[K]> } :
  T  // Primitives are already immutable
```

This recursion handles:
- **Objects**: Every property becomes `readonly`, recursively
- **Arrays**: Become `ReadonlyArray` (no `push`, `pop`, `splice`)
- **Maps**: Become `ReadonlyMap` (no `set`, `delete`, `clear`)
- **Sets**: Become `ReadonlySet` (no `add`, `delete`, `clear`)
- **Primitives**: Unchanged (strings, numbers, booleans are already immutable)

The effect in practice:

```typescript
const state: DeepImmutable<AppState> = getState()

state.verbose = true                    // ❌ Error: readonly
state.settings.model = 'opus'           // ❌ Error: readonly (nested!)
state.mcp.tools.push(newTool)           // ❌ Error: ReadonlyArray
state.toolPermissionContext.mode = 'plan' // ❌ Error: readonly (deep nested!)

// The ONLY way to "change" state:
store.setState(prev => ({
  ...prev,                              // ✅ Creates a new object
  verbose: true,                        // ✅ Sets the new value
}))
```

The split type in `AppStateStore.ts` demonstrates a nuanced application:

```typescript
export type AppState = DeepImmutable<{
  settings: SettingsJson
  verbose: boolean
  toolPermissionContext: ToolPermissionContext
  // ... UI-facing fields
}> & {
  tasks: { [taskId: string]: TaskState }    // Contains functions (kill())
  mcp: { clients: MCPServerConnection[] }   // Mutable internal state
  agentNameRegistry: Map<string, AgentId>   // Mutable Map
}
```

The `&` (intersection) creates a type where:
- Everything in the first object is deeply immutable
- Everything in the second object is mutable

This boundary isn't arbitrary — it's the line between "data the UI reads" (immutable, safe for `Object.is` comparison) and "infrastructure the system manages" (mutable, accessed through controlled interfaces).

### 3.5 Zod Schemas: Runtime-Meets-Compile-Time Validation

The AI model generates JSON for tool inputs. That JSON is untrusted — the model might produce wrong types, extra fields, or missing required fields. Zod schemas validate at runtime what TypeScript validates at compile time.

**The `semanticNumber` Pattern**

The model occasionally quotes numbers: `"head_limit":"30"` instead of `"head_limit":30`. Plain `z.number()` rejects this. `z.coerce.number()` accepts *too much* (empty strings, null). The semantic wrapper accepts only valid numeric strings:

```typescript
// utils/semanticNumber.ts
export function semanticNumber<T extends z.ZodType>(
  inner: T = z.number() as unknown as T,
) {
  return z.preprocess((v: unknown) => {
    if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
    return v  // Non-numeric strings pass through → rejected by inner schema
  }, inner)
}
```

The regex `/^-?\d+(\.\d+)?$/` matches `"30"`, `"-5"`, `"3.14"` — and nothing else. No empty strings. No `"null"`. No `"undefined"`. Just decimal number literals.

Crucially, `z.preprocess` emits `{"type":"number"}` in the JSON Schema sent to the API. The model is told "this is a number" — the string tolerance is invisible client-side coercion. The model never learns it can send strings.

**The `lazySchema` Pattern**

```typescript
// utils/lazySchema.ts — COMPLETE FILE
export function lazySchema<T>(factory: () => T): () => T {
  let cached: T | undefined
  return () => (cached ??= factory())
}
```

Eight lines that solve two problems:

1. **Circular dependencies**: Schema A imports Schema B which imports Schema A. By wrapping in `lazySchema`, the schema isn't constructed during import — it's constructed on first access, by which time all modules are loaded.

2. **Startup performance**: Constructing a Zod schema has non-trivial cost. With 70+ tools, eagerly constructing all schemas at import time adds milliseconds to startup. `lazySchema` defers construction until the tool is actually used.

Usage in tools:

```typescript
// tools/GrepTool/GrepTool.ts
const inputSchema = lazySchema(() =>
  z.strictObject({
    pattern: z.string().describe('The regular expression pattern to search for'),
    path: z.string().optional().describe('File or directory to search in'),
    glob: z.string().optional().describe('Glob pattern to filter files'),
    output_mode: z.enum(['content', 'files_with_matches', 'count']).optional(),
    '-B': semanticNumber(z.number().optional()).describe('Lines before each match'),
    '-A': semanticNumber(z.number().optional()).describe('Lines after each match'),
    '-C': semanticNumber(z.number().optional()).describe('Context lines'),
    '-n': semanticBoolean(z.boolean().optional()).describe('Show line numbers'),
    '-i': semanticBoolean(z.boolean().optional()).describe('Case insensitive'),
    head_limit: semanticNumber(z.number().optional()).describe('Limit output lines'),
    offset: semanticNumber(z.number().optional()).describe('Skip first N entries'),
    multiline: semanticBoolean(z.boolean().optional()).describe('Enable multiline mode'),
    context: semanticNumber(z.number().optional()).describe('Context lines'),
  })
)

type InputSchema = ReturnType<typeof inputSchema>
```

Note `z.strictObject` — this rejects extra properties. If the model sends `{ pattern: "foo", typo_field: "bar" }`, it's an error. This prevents silent misinterpretation.

**The `z.infer` Bridge**

The most elegant part: `z.infer<InputSchema>` extracts the TypeScript type from the Zod schema:

```typescript
type InputSchema = ReturnType<typeof inputSchema>
// z.infer<InputSchema> = {
//   pattern: string
//   path?: string
//   glob?: string
//   output_mode?: 'content' | 'files_with_matches' | 'count'
//   '-B'?: number
//   '-A'?: number
//   head_limit?: number
//   // ...
// }
```

This is **one source of truth**. The schema defines:
1. What the model sees (JSON Schema via `.describe()`)
2. What the runtime validates (Zod parsing)
3. What TypeScript checks (via `z.infer`)

No duplication. No drift. Change the schema, and everything updates.

**Discriminated Unions in Zod**

Zod mirrors TypeScript's discriminated unions with `z.discriminatedUnion`:

```typescript
// schemas/hooks.ts
export const HookCommandSchema = lazySchema(() =>
  z.discriminatedUnion('type', [
    BashCommandHookSchema,    // { type: 'command', command: string, ... }
    PromptHookSchema,         // { type: 'prompt', prompt: string, ... }
    AgentHookSchema,          // { type: 'agent', prompt: string, ... }
    HttpHookSchema,           // { type: 'http', url: string, ... }
  ])
)

// Extract specific variants using TypeScript's Extract utility
export type HookCommand = z.infer<ReturnType<typeof HookCommandSchema>>
export type BashCommandHook = Extract<HookCommand, { type: 'command' }>
export type PromptHook = Extract<HookCommand, { type: 'prompt' }>
```

`z.discriminatedUnion('type', [...])` validates that:
1. The input has a `type` field
2. The `type` value matches one of the variants
3. The remaining fields match that variant's schema

The `Extract<HookCommand, { type: 'command' }>` utility type narrows the union to just the matching variant — giving you the exact shape for the bash command hook type.

### 3.6 The Permission System Types: A Case Study in Type Complexity

The permission system demonstrates how all five patterns work together:

```typescript
// types/permissions.ts (simplified)

// Branded-style string literal unions for modes
type ExternalPermissionMode = 'acceptEdits' | 'bypassPermissions' | 'default' | 'dontAsk' | 'plan'
type InternalPermissionMode = ExternalPermissionMode | 'auto' | 'bubble'
type PermissionMode = InternalPermissionMode

// Discriminated union for permission decisions (with generic input preservation)
type PermissionDecision<Input> =
  | { behavior: 'allow'; updatedInput?: Input; decisionReason?: PermissionDecisionReason }
  | { behavior: 'ask'; message: string; updatedInput?: Input; suggestions?: PermissionUpdate[] }
  | { behavior: 'deny'; message: string; decisionReason: PermissionDecisionReason }

// Discriminated union for permission updates
type PermissionUpdate =
  | { type: 'addRules'; rules: PermissionRuleValue[]; behavior: PermissionBehavior; destination: PermissionRuleSource }
  | { type: 'replaceRules'; ... }
  | { type: 'removeRules'; ... }
  | { type: 'setMode'; mode: ExternalPermissionMode; destination: PermissionRuleSource }
  | { type: 'addDirectories'; ... }
  | { type: 'removeDirectories'; ... }

// DeepImmutable wrapper for the permission context
type ToolPermissionContext = DeepImmutable<{
  mode: PermissionMode
  additionalWorkingDirectories: Map<string, AdditionalWorkingDirectory>
  alwaysAllowRules: ToolPermissionRulesBySource
  alwaysDenyRules: ToolPermissionRulesBySource
  alwaysAskRules: ToolPermissionRulesBySource
  isBypassPermissionsModeAvailable: boolean
}>
```

Notice:
- **String literal unions** for modes — not `string`, but specific allowed values
- **Generic type preservation**: `PermissionDecision<Input>` preserves the tool's input type through the permission system, so `updatedInput` is correctly typed
- **DeepImmutable**: The permission context is read-only at every level
- **Discriminated unions for updates**: Each update type has exactly the fields it needs
- **Zod integration**: `permissionUpdateSchema` validates these at runtime when received from hooks

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Phantom Brand Intersection
- **Where:** `types/ids.ts`
- **What:** `type X = string & { readonly __brand: 'X' }` creates nominally-typed strings
- **Why:** Prevents mixing identifiers that share the same runtime type
- **When to use:** Any system with 2+ identifier types that could be confused
- **When NOT to use:** Types that genuinely need to be interchangeable

### Pattern 2: Discriminated Union with Exhaustive Switch
- **Where:** `types/plugin.ts` (21 variants), `types/command.ts` (3 variants), `types/permissions.ts` (6+ variants)
- **What:** Union of object types sharing a literal `type` discriminant, consumed via switch statements
- **Why:** Models polymorphism without inheritance; compiler enforces handling of every variant
- **When to use:** Any "one of N shapes" data, especially errors, commands, events, messages
- **When NOT to use:** When behavior (methods) varies more than data (fields)

### Pattern 3: Three-Parameter Generic Contract
- **Where:** `Tool.ts` — `Tool<Input, Output, Progress>`
- **What:** Generic type with three parameters encoding input validation, output shape, and progress events
- **Why:** A single interface serves 70+ tool implementations with full type safety for each
- **When to use:** Plugin/extension interfaces where implementations vary in data shape but share structure
- **When NOT to use:** Simple interfaces with 1-2 variants (generics add complexity)

### Pattern 4: `ToolDef` + `buildTool` (Optional-to-Required Bridge)
- **Where:** `Tool.ts:721-792`
- **What:** Partial type for authors, complete type for consumers, bridged by a default-merging function
- **Why:** Tool authors write less code; tool consumers always have all methods
- **When to use:** Plugin interfaces with many methods where most have sensible defaults
- **When NOT to use:** Interfaces where every method truly requires custom implementation

### Pattern 5: Fail-Closed Defaults
- **Where:** `TOOL_DEFAULTS` in `Tool.ts:757`
- **What:** `isConcurrencySafe: false`, `isReadOnly: false` — defaults assume the worst
- **Why:** If a tool author forgets a safety declaration, the system is restrictive, not permissive
- **When to use:** Any security or safety-relevant default
- **When NOT to use:** Performance-relevant defaults where the conservative choice is too expensive

### Pattern 6: Lazy Schema Construction
- **Where:** `utils/lazySchema.ts`
- **What:** Memoized factory that defers Zod schema creation to first access
- **Why:** Breaks circular imports and improves startup performance
- **When to use:** Any schema or type definition that participates in circular dependencies or has non-trivial construction cost
- **When NOT to use:** Schemas needed at module evaluation time

### Pattern 7: Semantic Coercion Wrappers
- **Where:** `utils/semanticNumber.ts`, `utils/semanticBoolean.ts`
- **What:** Zod preprocessors that coerce valid string representations without accepting invalid inputs
- **Why:** Model-generated JSON sometimes quotes numbers/booleans; coercion must be precise, not permissive
- **When to use:** Any untrusted input where the producer might use strings for non-string types
- **When NOT to use:** Trusted input (internal APIs, database reads)

### Pattern 8: `z.infer` Single Source of Truth
- **Where:** Every tool input schema
- **What:** TypeScript type derived from Zod schema via `z.infer<Schema>`
- **Why:** One definition serves JSON Schema generation, runtime validation, and compile-time typing
- **When to use:** Any type that needs both runtime validation and compile-time checking
- **When NOT to use:** Types that only exist at compile time (branded types, utility types)

### Pattern 9: `satisfies` for Type Checking Without Widening
- **Where:** Every tool definition (`satisfies ToolDef<Input, Output>`)
- **What:** Type-check an object literal without assigning it to the wider type
- **Why:** Preserves literal types for `buildTool` while ensuring conformance to `ToolDef`
- **When to use:** Factory functions where exact literal types matter for the output
- **When NOT to use:** Variable declarations where widening is acceptable

### Pattern 10: Recursive Discriminated Union
- **Where:** `PermissionDecisionReason` in `types/permissions.ts`
- **What:** A discriminated union where one variant contains a reference back to the parent type
- **Why:** Models tree-structured decisions (command → subcommands → sub-subcommands)
- **When to use:** Tree or graph structures with heterogeneous node types
- **When NOT to use:** Simple flat collections (use arrays instead)

---

## 5. BEST PRACTICES DERIVED

### 1. Brand Your Identifiers
**The principle:** If two strings represent different concepts, give them different types.
**The evidence:** `SessionId` and `AgentId` are both strings at runtime but incompatible at compile time. Swapping them is a compiler error, not a production bug.
**The application:** Identify every ID type in your system. Create a branded type for each. Use validating constructors (`toAgentId`) at trust boundaries.

### 2. Use Discriminated Unions Instead of Class Hierarchies
**The principle:** For data that comes in N shapes, prefer union types over inheritance.
**The evidence:** `Command` (3 variants), `PluginError` (21 variants), `PermissionDecision` (3 variants) — all modeled as unions, consumed via exhaustive switches.
**The application:** When you reach for `abstract class`, ask: "Am I modeling varying data or varying behavior?" If data, use a union. If behavior, a class might be right — but even then, consider a union with separate handler functions.

### 3. Make Unsafe Operations Syntactically Visible
**The principle:** The `as` cast in `asSessionId` is the only place a brand is applied. It's a bright red flag in code review.
**The evidence:** All branded ID creation goes through explicitly-named functions. No implicit coercion.
**The application:** When you must bypass the type system, do it through a named function with "unsafe" or "as" in the name. Make it greppable. Make it reviewable.

### 4. Defaults Must Fail Closed
**The principle:** If a safety-relevant method isn't implemented, the default must be the restrictive choice.
**The evidence:** `isConcurrencySafe: false` (assume not safe), `isReadOnly: false` (assume writes). A forgotten method never opens a security hole.
**The application:** Audit every default in your plugin/extension interface. Ask: "If someone forgets this, is the result safe or dangerous?"

### 5. Bridge Compile-Time and Runtime with Zod
**The principle:** For untrusted input (model output, user config, API responses), use Zod schemas as the single source of truth for both runtime validation and TypeScript types.
**The evidence:** Tool input schemas define the JSON Schema (for the model), the runtime validator (for the parser), and the TypeScript type (via `z.infer`) — all in one place.
**The application:** Never define a type manually when you also need runtime validation. Define the Zod schema, derive the type with `z.infer`.

### 6. Coerce Precisely, Not Permissively
**The principle:** When accepting untrusted input, coerce only values you're certain about.
**The evidence:** `semanticNumber` accepts `"30"` → `30` but rejects `""` → `NaN`. `z.coerce.number()` would accept both.
**The application:** When writing input coercion, test with adversarial inputs: empty strings, null, undefined, "false", "NaN". If your coercion accepts them, it's too permissive.

### 7. Preserve Types Through Generic Pipelines
**The principle:** Use generic type parameters to preserve specific types as data flows through the system.
**The evidence:** `PermissionDecision<Input>` preserves the tool's input type, so `updatedInput` in an allow decision is correctly typed — not `unknown`.
**The application:** When a value enters a generic pipeline and comes out the other side, ensure the type parameter carries through. Avoid collapsing to `unknown` or `any` at intermediate steps.

---

## 6. NON-TECHNICAL TRANSLATION

### The Legal Contract Analogy

Think of TypeScript's type system as a legal framework for software.

**Branded types are like professional licenses.** A string is a string, like a person is a person. But a *licensed doctor* is different from a *licensed pilot* — even though they're both people. You can't substitute one for the other. `SessionId` is a licensed identifier — it has credentials that prove it's a session ID, not just any string. The licensing authority (`asSessionId`) is the only entity that can grant these credentials.

**Discriminated unions are like legal forms.** A tax filing can be a 1040 (individual), 1065 (partnership), or 1120 (corporation). Each form has different required fields, but they all have a "form type" box at the top. When the IRS processes a filing, they look at the form type first, then know exactly which fields to expect. The 21-variant `PluginError` is like a standardized error report form — the "type" box tells you which fields exist.

**`DeepImmutable` is like a notarized document.** Once notarized, a document can be read but not altered. Any change requires creating a new document and notarizing it fresh. `DeepImmutable<AppState>` is a notarized state — you can read anything in it, but to change even a single value, you must create an entirely new state object.

**Zod schemas are like customs declarations.** When data arrives from outside (the AI model), it must pass through validation — like goods passing through customs. The declaration (schema) specifies what's expected. `semanticNumber` is like a customs officer who recognizes that "30 boxes" on the form means 30, not that the number *is* the word "30."

**The `Tool<I, O, P>` generic is like a franchise agreement.** Every McDonald's franchise has the same contract template, but each fills in different details (location, owner, menu variations). The generic is the template; `Input`, `Output`, and `Progress` are the details. The contract guarantees that every franchise (tool) provides the same core services (methods), even though the specifics differ.

---

## 7. CONNECTIONS

### To Previous Lessons
- **Lesson 3** showed `DeepImmutable<AppState>` in action — this lesson explains how it works at the type level and why the `&` escape hatch exists
- **Lesson 1** introduced the `Tool` interface; now we see the full generic type with three parameters
- **Lesson 2** mentioned Zod for settings validation; this lesson shows the complete schema pattern

### To Future Lessons
- **Lesson 5 (The Tool Abstraction)** will explore how `buildTool` and `satisfies` work in practice across 70+ tool implementations
- **Lesson 7 (The Permission System)** will dive into the permission types we surveyed here — `PermissionDecision`, `ToolPermissionContext`, and the recursive `PermissionDecisionReason`
- **Lesson 12 (Skills & Commands)** will show the `Command` discriminated union in action with its three variants

### Similar Patterns in Other Systems
- **Rust's newtype pattern**: `struct SessionId(String)` — the same concept as branded types, but enforced at runtime (Rust has no `as` cast escape)
- **Haskell's phantom types**: The `__brand` field is a phantom type — it exists in the type system but not at runtime
- **Protocol Buffers' `oneof`**: Similar to discriminated unions, but language-agnostic and serialization-focused
- **io-ts**: An alternative to Zod that predates it, also bridging runtime and compile-time validation

---

## 8. DISCUSSION QUESTIONS

1. **Branded types vs. opaque types:** TypeScript's branded types use `as` casts, which can be abused. Rust's newtypes can't be bypassed. Is TypeScript's approach "good enough," or does the escape hatch undermine the pattern?

2. **21 error variants:** `PluginError` has 21 variants. At what point does a discriminated union become unwieldy? Would 50 variants still be maintainable? What's the alternative?

3. **Zod vs. TypeScript:** If we had a perfect type system that checked everything at compile time, would we still need Zod? What fundamentally requires runtime validation that no type system can provide?

4. **The `DeepImmutable` escape hatch:** `AppState` uses `DeepImmutable<{...}> & {...}` because some types contain functions. Should the team restructure those types to avoid the escape hatch, or is the split a reasonable engineering trade-off?

5. **Generic complexity:** `Tool<Input, Output, Progress>` has three type parameters. At what point do generics become too complex for a team to maintain? Would you add a fourth parameter? Remove one?

---

## 9. HANDS-ON EXERCISE

### Exercise: Build a Type-Safe Plugin System

**Time:** 60-90 minutes

**Part 1: Brand your IDs**
Create branded types for `PluginId`, `ToolId`, and `SessionId`. Write:
- Type definitions with phantom brands
- Validating constructors that check format
- A function that takes `PluginId` but not `ToolId` — verify the compiler rejects wrong types

**Part 2: Model a discriminated union**
Design a `PluginEvent` discriminated union with at least 5 variants:
- `installed`, `uninstalled`, `enabled`, `disabled`, `error`
- Each variant has different fields
- Write an exhaustive handler function
- Add a new variant and observe the compiler error

**Part 3: Write a Zod schema with semantic coercion**
Create a tool input schema that accepts:
- A `timeout` field that handles quoted numbers (`"30"` → `30`)
- A `recursive` field that handles quoted booleans (`"true"` → `true`)
- A `pattern` field that's a required string
- An `output_mode` field that's one of three literal values
- Use `z.strictObject` to reject extra fields

Extract the TypeScript type with `z.infer` and verify it matches your expectation.

**Part 4: Implement the Tool generic**
Define a simplified `Tool<Input, Output>` generic with:
- `inputSchema: Input` (Zod schema)
- `call(args: z.infer<Input>): Promise<Output>`
- `formatResult(output: Output): string`

Implement two tools (a "grep" tool and a "read file" tool) and verify that their types are independent — calling one tool's `formatResult` with another tool's output is a type error.

---

## 10. KEY TAKEAWAYS

- **Types are architecture**, not annotations. `DeepImmutable`, branded types, and generic contracts encode architectural rules that the compiler enforces.

- **Branded types defeat string soup** — `SessionId` and `AgentId` are both strings at runtime but incompatible at compile time. The `__brand` phantom property costs zero bytes.

- **Discriminated unions replace class hierarchies** for data polymorphism. The `type` discriminant enables exhaustive handling — add a variant, and every switch statement must be updated.

- **`Tool<Input, Output, Progress>`** uses three generic parameters to create a universal contract that's fully type-safe for each of 70+ implementations.

- **`buildTool` bridges optional and required** — tool authors implement what they need; `buildTool` fills in fail-closed defaults for the rest.

- **Zod schemas are the single source of truth** for model-facing JSON Schema, runtime validation, and compile-time TypeScript types — all derived from one definition via `z.infer`.

- **`semanticNumber` and `semanticBoolean`** coerce precisely — accepting `"30"` → `30` while rejecting `""` → `NaN`. Coercion must be defensive, not permissive.

- **`satisfies` preserves literal types** while checking conformance — essential for factory patterns like `buildTool` where exact types matter.

---

*Next lesson: **Lesson 5: The Tool Abstraction — Designing a Universal Capability Interface**, where we'll see these type patterns in action across 70+ tool implementations and explore how the tool interface enables an AI to interact with the real world.*
