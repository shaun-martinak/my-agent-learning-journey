# Lesson 20: Synthesis — A Framework for Building AI Agent Systems

**Module V: Advanced Patterns & Best Practices**
**Core Question:** What universal patterns emerge from studying Claude Code, and how do you apply them to your own AI systems?

---

## 1. OPENING HOOK

You have now read 800,000 lines of source code. You have traced a keystroke from the moment it enters a terminal, through a React reconciliation engine, into a state store, across a context assembly pipeline, over an API boundary to a large language model, back through a streaming decoder, into a tool executor that spawns a shell process, and finally onto the screen as a syntax-highlighted diff. You have seen discriminated unions prevent impossible states, a 34-line store manage an entire application, and a permission system that removes dangerous tools from the AI's awareness before it can even ask for them. The question that remains is the only question that ever mattered: what do you do with all of this?

Knowing the parts is not the same as understanding the machine. A medical student who memorizes every bone, muscle, and nerve ending has not yet learned to practice medicine. The leap from anatomy to practice requires synthesis: the ability to see how the parts interact, to recognize which patterns are load-bearing and which are incidental, and to extract principles that transfer to systems you have not yet imagined. That is what this lesson is for.

We will distill nineteen lessons into ten principles. These principles are not abstractions invented in a vacuum. Every one of them is grounded in specific architectural decisions we have examined in the Claude Code source. Every one of them has been tested at scale, under adversarial conditions, by millions of developers. And every one of them is applicable to the next AI agent system you build, whether it is a coding assistant, a customer service bot, a research agent, or something that does not yet have a name.

---

## 2. CONCEPTUAL FOUNDATION

There is a fundamental difference between a collection of patterns and an architecture. A collection of patterns is a bag of tricks. An architecture is a coherent philosophy expressed in code. The reason Claude Code works is not that it uses clever patterns (though it does). It works because every pattern serves the same small set of principles, and those principles reinforce each other. Streaming reinforces transparency. Transparency reinforces trust. Trust justifies the permission model. The permission model enables tool-first design. Tool-first design enables extensibility. Extensibility enables the ecosystem. The ecosystem justifies the investment in streaming. It is a flywheel, not a list.

The history of software engineering is littered with systems that got one thing brilliantly right and everything else wrong. A beautiful type system attached to an unusable interface. A blazing-fast engine with no safety model. A perfect permission system that makes the AI too slow to be useful. What makes Claude Code worthy of a twenty-lesson course is not any single innovation but the coherence of its choices. The 34-line store (`state/store.ts`) is not impressive because it is small; it is impressive because its simplicity creates headroom for complexity elsewhere. The streaming architecture is not impressive because it is fast; it is impressive because it transforms the user's psychological relationship with latency.

This coherence is what we are trying to extract. The ten principles that follow are not independent commandments. They are facets of a single insight: an AI agent system is a trust machine. It must earn the user's trust by being transparent, safe, fast, and correct. Every architectural decision either builds trust or erodes it. There is no neutral ground.

If you build nothing else after this course, build with that insight. The specific technologies will change. TypeScript will be superseded. React will be rewritten. The Anthropic API will evolve. But the need for an AI system to earn trust through transparency, safety, speed, and correctness will outlast every framework, every language, and every model.

The ten principles are ordered roughly from most foundational to most emergent. The first three (Tool-First Design, Permission-First Safety, Streaming Everything) are structural decisions you make before writing your first feature. The middle four (Context is King, Composable Agents, State Simplicity, Extensibility at Every Layer) are architectural patterns that emerge as you build. The final three (Type-Driven Architecture, Graceful Degradation, Transparency Builds Trust) are quality attributes that pervade every layer. Together, they form a complete framework for AI agent construction.

---

## 3. DEEP DIVE — THE 10 PRINCIPLES OF AI HARNESS CONSTRUCTION

### Principle 1: Tool-First Design

**The principle:** Define capabilities as tools with schemas, not as hardcoded behaviors. Tools are the API between the AI and the world.

**The evidence from Claude Code:**

The `Tool` type in `Tool.ts` (line 362) is arguably the single most important type definition in the entire codebase. It is a generic with three type parameters — `Input`, `Output`, and `Progress` — that encodes an entire contract:

```typescript
export type Tool<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = {
  call(args: z.infer<Input>, context: ToolUseContext, ...): Promise<ToolResult<Output>>
  description(input: z.infer<Input>, options: { ... }): Promise<string>
  readonly inputSchema: Input
  isConcurrencySafe(input: z.infer<Input>): boolean
  isReadOnly(input: z.infer<Input>): boolean
  checkPermissions(input: z.infer<Input>, ctx: ToolUseContext): Promise<PermissionResult>
  userFacingName(input: Partial<z.infer<Input>> | undefined): string
  // ... 20+ more methods
}
```

Every capability in the system — reading files, running shell commands, searching code, spawning sub-agents, connecting to MCP servers — passes through this single interface. The `buildTool()` function (line 783) ensures that every tool gets safe defaults via a simple spread:

```typescript
export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  return { ...TOOL_DEFAULTS, userFacingName: () => def.name, ...def } as BuiltTool<D>
}
```

The defaults are fail-closed: `isConcurrencySafe` defaults to `false`, `isReadOnly` defaults to `false`. A new tool that forgets to declare its safety properties is treated as unsafe. This is not an accident. This is the most important design decision in the entire tool system.

**Why it matters:** Tool-first design means the AI does not need special-case logic for "reading a file" vs. "running a shell command" vs. "querying an MCP server." They are all tools. They all have schemas. They all go through the same permission check, the same execution pipeline, the same progress reporting, the same result rendering. When you add a seventy-first tool, zero lines of the query loop change.

**Cross-references:** Lesson 5 (The Tool Abstraction) introduced the interface. Lesson 6 (File & Shell Tools) showed how diverse capabilities conform to it. Lesson 8 (The Agent Tool) showed that even agent spawning is "just a tool." Lesson 17 (MCP Protocol) showed how external tools plug into the same interface.

**Application guidance:** When building your own AI agent system, define your tool interface before you write your first tool. The interface should include: an input schema (for validation and for the AI to understand), a description (the AI reads this to decide when to use the tool), permission metadata (who can use it and when), and progress reporting (so the user sees what is happening). If your first instinct is to write `if (action === 'readFile')` in your query loop, stop. You are hardcoding behavior. Define a tool instead.

---

### Principle 2: Permission-First Safety

**The principle:** Fail closed. Deny by default. Remove denied tools from the AI's view entirely. Three-tier rules (allow/deny/ask) give users the right granularity.

**The evidence from Claude Code:**

The `TOOL_DEFAULTS` object in `Tool.ts` (line 757) tells the entire story of the safety philosophy:

```typescript
const TOOL_DEFAULTS = {
  isConcurrencySafe: (_input?: unknown) => false,
  isReadOnly: (_input?: unknown) => false,
  isDestructive: (_input?: unknown) => false,
  checkPermissions: (input, _ctx) =>
    Promise.resolve({ behavior: 'allow', updatedInput: input }),
}
```

Every boolean that affects safety defaults to the conservative answer. A tool is not concurrent-safe until proven otherwise. A tool is not read-only until proven otherwise. The `checkPermissions` default defers to the general permission system, which itself implements three tiers: always-allow (for read-only operations), always-deny (for forbidden commands), and ask (for everything else).

But the most powerful safety mechanism is not the permission check itself. It is the removal of denied tools from the model's view. When a tool is denied by policy, it is not included in the tool list sent to the model. The model cannot request a tool it does not know exists. This is defense in depth: even if the model somehow bypasses the permission check (it cannot, but defense in depth does not assume any single layer is perfect), it cannot invoke a tool that was never offered to it.

The bash parser (23 files in `utils/bash/`) performs AST-level analysis of shell commands to classify them as read-only or potentially destructive. This is not string matching. It is actual parsing. The difference matters when a user writes `echo "rm -rf /" | cat` (read-only, just printing a string) vs. `rm -rf /` (catastrophically destructive).

**Cross-references:** Lesson 7 (The Permission System) covered the three-tier model in depth. Lesson 6 (File & Shell Tools) covered the bash parser. Lesson 5 (The Tool Abstraction) showed how `buildTool()` enforces safe defaults.

**Application guidance:** Build your permission system before you deploy your first write tool. Not after. Not "when we have time." Before. Your permission system needs three things: (1) a default-deny posture for all new tools, (2) a way for users to configure allow/deny/ask rules at the right granularity, and (3) removal of denied tools from the model's context, not just runtime rejection. The third point is subtle but critical. A model that can see a denied tool will try to use it, get rejected, and try again. A model that cannot see the tool will choose a different approach. Prevention is better than rejection.

---

### Principle 3: Streaming Everything

**The principle:** Never make the user wait for a complete response. Stream tokens, tool output, and search results. Perceived speed IS speed.

**The evidence from Claude Code:**

The `query()` function in `query.ts` is an async generator. It does not return a response. It yields events:

```typescript
async function* query(...): AsyncGenerator<StreamEvent> {
  // yields RequestStartEvent, token events, tool events, completion events...
}
```

This single architectural decision — making the query loop a generator, not a function that returns a promise — cascades through the entire system. The terminal UI subscribes to this generator and renders tokens as they arrive. Tool execution streams its output through `onProgress` callbacks. Bash commands stream their stdout line by line. Even the permission dialog appears while the model is still generating, because the tool-use block is detected mid-stream.

The streaming tool executor takes this further: it begins executing tools while the model is still generating subsequent tool calls. If the model requests three tools in sequence, the first tool starts executing before the second tool's parameters have finished streaming. This is not premature optimization. It is the difference between a 3-second wait and a 1-second wait for a common three-tool pattern.

**Cross-references:** Lesson 9 (The Query Loop) covered the async generator architecture. Lesson 13 (Terminal UI) showed how the React reconciler renders streamed events. Lesson 15 (Components & Rendering) covered real-time tool visualization. Lesson 18 (Performance Engineering) covered prompt cache optimization and parallel prefetching.

**Application guidance:** If you are building an AI agent system and your query function signature is `async function query(...): Promise<Response>`, change it to `async function* query(...): AsyncGenerator<Event>`. This is not a refactor you can do later. The streaming-vs-batched decision is foundational. It affects your UI architecture, your tool execution pipeline, your error handling, and your user's perception of speed. Every layer of your system should be designed to emit partial results. A search tool should yield results as it finds them. A file read should yield chunks. A shell command should yield lines. If you wait for completion before showing anything, you have already lost.

---

### Principle 4: Context is King

**The principle:** The quality of AI output is bounded by the quality of context. Invest heavily in context assembly, compaction, and user-injectable context.

**The evidence from Claude Code:**

The `context.ts` file reveals a sophisticated context assembly pipeline. The `getGitStatus()` function (line 36) runs five git commands in parallel — branch, default branch, status, log, and user name — and assembles them into a structured context block. This is memoized so it only runs once per session.

But git status is just one layer. The full context stack includes:

1. **System context** — git status, branch info, OS, shell, working directory
2. **User context** — CLAUDE.md files from project, user, and enterprise directories
3. **System prompt** — 54K of carefully crafted instructions in `constants/prompts.ts`
4. **Tool descriptions** — dynamic descriptions that change based on permissions and enabled features
5. **Session memory** — extracted insights from previous conversation turns
6. **Attachments** — relevant memories, files, and images

The compaction pipeline (covered in Lesson 19) manages the inevitable overflow. It implements four stages: snip (remove low-value middle content), microcompact (lightweight in-memory reduction), context collapse (hide old tool results behind summaries), and autocompact (automatic trigger when token usage approaches the limit). Before any compaction occurs, the system extracts memories — long-term insights that survive the compaction boundary.

The most important context feature is the simplest: CLAUDE.md files. These are plain markdown files that users place in their project directory, their home directory, or an enterprise-wide location. They are injected verbatim into the system prompt. This single feature — letting users write natural language instructions that the AI follows — is more powerful than any configuration UI. It is context that the user controls.

**Cross-references:** Lesson 10 (Context Assembly) covered the full pipeline. Lesson 19 (The Compaction Pipeline) covered the four-stage compaction system. Lesson 12 (Skills & Commands) showed how skills inject specialized context.

**Application guidance:** Your context assembly pipeline is your most important feature. It determines the ceiling of your AI's output quality. Build it in layers: system context (what does the AI need to know about the environment?), user context (what has the user told you about their preferences and project?), and session context (what has happened so far in this conversation?). Build compaction from day one, not when you hit context limits. And always provide a CLAUDE.md equivalent — a way for users to inject their own context in natural language. The best context is the context the user writes themselves.

---

### Principle 5: Composable Agents

**The principle:** Design for recursion. An agent that can spawn agents can tackle problems larger than any single context window.

**The evidence from Claude Code:**

The AgentTool (covered in Lesson 8) is a tool that spawns a sub-agent with its own context, tool access, and token budget. The sub-agent runs the same query loop as the parent. It can use the same tools (minus some restrictions). It can even spawn its own sub-agents. This recursive structure means that a task requiring exploration of a large codebase can be decomposed: the parent agent identifies the areas to explore, spawns sub-agents for each area, and synthesizes their results.

The coordinator mode takes this further, implementing multi-agent orchestration where a coordinator agent manages multiple worker agents, each in their own git worktree, working in parallel on different aspects of a problem.

The key design insight is isolation. Each sub-agent gets its own worktree (so file edits do not conflict), its own token budget (so a runaway sub-agent cannot consume the parent's budget), and a restricted tool set (so sub-agents cannot perform operations that require top-level user approval). The parent receives a summary, not the full transcript. This is information hiding applied to agent architecture.

**Cross-references:** Lesson 8 (The Agent Tool) covered the full sub-agent architecture. Lesson 9 (The Query Loop) showed how the loop structure enables recursion. Lesson 16 (Session Management) covered worktree isolation.

**Application guidance:** If your AI agent cannot spawn sub-agents, it is limited to problems that fit in a single context window. Design your query loop to be reentrant from the start. Your tool interface should support a "spawn agent" tool that runs a new instance of your query loop with restricted parameters. Invest in isolation: sub-agents should not be able to corrupt the parent's state, exceed the parent's budget, or access tools the parent has not approved. The parent should receive a concise summary, not a raw transcript. And set recursion limits — an agent that spawns agents that spawn agents will exhaust your budget faster than you expect.

---

### Principle 6: State Simplicity

**The principle:** A minimal store with immutable updates and selector-based subscriptions scales better than complex state management frameworks.

**The evidence from Claude Code:**

The entire state management system is 34 lines of code in `state/store.ts`:

```typescript
export function createStore<T>(initialState: T, onChange?: OnChange<T>): Store<T> {
  let state = initialState
  const listeners = new Set<Listener>()
  return {
    getState: () => state,
    setState: (updater: (prev: T) => T) => {
      const prev = state
      const next = updater(prev)
      if (Object.is(next, prev)) return
      state = next
      onChange?.({ newState: next, oldState: prev })
      for (const listener of listeners) listener()
    },
    subscribe: (listener: Listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
```

Three methods. No middleware. No actions. No reducers. No sagas. No thunks. No devtools protocol. No time-travel debugging. Just `getState`, `setState` (which takes an updater function, enforcing immutable updates), and `subscribe`. The `Object.is` check prevents unnecessary notifications when the state has not actually changed. The `onChange` callback enables side effects like settings persistence.

This store manages the entire AppState — permission mode, settings, theme, notifications, tool state, session metadata, and more. The React integration uses `useAppState(selector)` with selector-based subscriptions so components only re-render when the specific slice of state they care about changes.

The deeper lesson is not "use a small store." The deeper lesson is that simplicity in your state layer creates headroom for complexity in the layers that need it — the query loop, the tool system, the context pipeline. State management is infrastructure. It should be invisible.

**Cross-references:** Lesson 3 (State Management) covered the store in depth. Lesson 13 (Terminal UI) showed how the React integration works. Lesson 4 (The Type System) covered `DeepImmutable<T>` enforcement.

**Application guidance:** Resist the temptation to use a complex state management library. Start with the simplest possible store: get, set (with an updater function), subscribe. Add `Object.is` identity checks to prevent unnecessary updates. Use selector-based subscriptions so consumers only react to the state they care about. Enforce immutability at the type level with `DeepImmutable<T>` or equivalent. You can always add complexity later. You can never remove it.

---

### Principle 7: Extensibility at Every Layer

**The principle:** Offer extension points at every skill level — markdown for non-developers, configuration for power users, protocols for integrators, code for contributors.

**The evidence from Claude Code:**

Claude Code provides four distinct extension mechanisms, each targeting a different audience:

1. **CLAUDE.md files** — Plain markdown. Anyone can write instructions that the AI follows. No code required. This is the extension mechanism for every user.

2. **Skills** — Markdown files with frontmatter metadata, placed in `~/.claude/skills/` or `.claude/skills/`. They define specialized capabilities with trigger conditions and instructions. More structured than CLAUDE.md, but still just text files.

3. **Commands** — Three types: prompt commands (send structured prompts), local commands (run code without the model), and local-JSX commands (render interactive UI). These require code but use a simple registration interface.

4. **MCP servers** — The Model Context Protocol allows external processes to expose tools via a standardized transport (stdio, HTTP, SSE, WebSocket). This is the extension mechanism for system integrators who want to connect Claude Code to their infrastructure.

5. **Plugins** — A marketplace-driven system where developers publish packages that extend Claude Code with new tools, commands, and skills.

This layered approach means that extending Claude Code does not require understanding Claude Code. A project lead writes a CLAUDE.md file. A team lead writes a skill. A developer writes a command. An integrator deploys an MCP server. A contributor submits a plugin. Each layer assumes a different level of technical sophistication and investment.

**Cross-references:** Lesson 10 (Context Assembly) covered CLAUDE.md injection. Lesson 12 (Skills & Commands) covered the skill and command systems. Lesson 17 (MCP Protocol) covered MCP integration.

**Application guidance:** Design your extension hierarchy early. You need at minimum three tiers: (1) a natural-language mechanism (like CLAUDE.md) that anyone can use, (2) a configuration mechanism (like skills or settings) for power users, and (3) a code mechanism (like commands or plugins) for developers. Each tier should be independently useful. A user should never need to write code to customize their experience. A developer should never need to fork the project to add a capability.

---

### Principle 8: Type-Driven Architecture

**The principle:** Discriminated unions, branded types, and generic contracts prevent entire categories of bugs in large codebases.

**The evidence from Claude Code:**

The `Tool<Input, Output, Progress>` generic is a three-parameter contract that encodes the entire tool lifecycle in the type system. The `Input` parameter is a Zod schema, which means it serves double duty: compile-time type checking AND runtime validation. A tool's `call` method receives `z.infer<Input>`, guaranteeing that the input has been validated before the tool sees it.

Branded types like `SessionId` and `AgentId` prevent "string soup" — the class of bugs where you accidentally pass a session ID where an agent ID was expected. They are both strings at runtime, but the type system treats them as distinct types:

```typescript
type SessionId = string & { readonly __brand: 'SessionId' }
type AgentId = string & { readonly __brand: 'AgentId' }
```

Discriminated unions are used throughout for messages, commands, tasks, and tool results. A `Message` is not a generic bag of properties with optional fields. It is a union of `UserMessage | AssistantMessage | SystemMessage | ...`, where each variant has a `type` discriminator that narrows the type:

```typescript
if (message.type === 'assistant') {
  // TypeScript knows this is AssistantMessage, with all its specific fields
}
```

The `DeepImmutable<T>` type recursively marks all properties as `readonly`, preventing accidental mutation of shared state. This is not a convention ("please don't mutate this"). It is a compiler-enforced constraint.

**Cross-references:** Lesson 4 (The Type System) covered all these patterns in depth. Lesson 5 (The Tool Abstraction) showed how generics encode the tool contract. Lesson 3 (State Management) showed `DeepImmutable` in the store.

**Application guidance:** If you are building in TypeScript (or any language with a sufficiently powerful type system), use it aggressively. Define branded types for every distinct ID in your system. Use discriminated unions instead of class hierarchies for extensible enumerations. Use Zod (or equivalent) to bridge compile-time and runtime validation. Enforce immutability in the type system, not by convention. Every bug the type system catches is a bug your users never see.

---

### Principle 9: Graceful Degradation

**The principle:** Every API call can fail. Every tool can timeout. Every context window can overflow. Build recovery into the loop, not around it.

**The evidence from Claude Code:**

The query loop in `query.ts` handles at least six distinct failure modes:

1. **Prompt too long** — detected via `isPromptTooLongMessage()`, triggers compaction and retry
2. **Max output tokens** — the model hit its generation limit, the loop continues with a new turn
3. **Rate limits** — exponential backoff with configurable retry counts (in `services/api/withRetry.ts`)
4. **Tool timeouts** — each tool can define its own timeout; exceeded tools return an error result, not an exception
5. **Fallback model triggers** — `FallbackTriggeredError` switches to a fallback model when the primary is unavailable
6. **Image validation errors** — `ImageSizeError` and `ImageResizeError` are caught and reported gracefully

The critical design pattern is that these failures are handled inside the loop, not outside it. The query loop does not throw. It recovers. If the context window overflows, it compacts and retries. If the model hits output limits, it extends the conversation. If the API rate-limits, it waits and retries. If a tool fails, it reports the failure to the model, which decides what to do next. The model is part of the recovery strategy.

The compaction pipeline is itself a degradation strategy: when the context window is too full for ideal operation, the system gracefully reduces fidelity (summarizing old tool results, extracting key memories) rather than failing catastrophically.

**Cross-references:** Lesson 9 (The Query Loop) covered error recovery in detail. Lesson 11 (The API Client) covered retry logic and fallback models. Lesson 19 (The Compaction Pipeline) covered context overflow recovery.

**Application guidance:** For every external call in your system, answer three questions: What happens when it fails? What happens when it is slow? What happens when it returns unexpected data? Build the answers into your loop, not into a top-level try/catch. Your AI should be part of the recovery strategy: when a tool fails, tell the model what happened and let it choose an alternative approach. Build a compaction pipeline that triggers before the user hits limits, not after. And always have a fallback model — primary model outages are not rare events.

---

### Principle 10: Transparency Builds Trust

**The principle:** Show the AI's actions in real-time. Show diffs, not summaries. Show permission requests, not silent operations. Users trust what they can see.

**The evidence from Claude Code:**

Every tool execution in Claude Code is visible. When the AI reads a file, the user sees which file and how many lines. When the AI edits a file, the user sees a syntax-highlighted diff of the exact changes. When the AI runs a shell command, the user sees the command and its streaming output. When the AI searches the codebase, the user sees the search pattern and the matching files.

Permission requests are explicit and unambiguous: "Claude wants to run `npm install`. Allow?" The user sees exactly what will happen before it happens. There is no "Claude performed 7 actions" summary. There are 7 individually visible, individually approvable actions.

The diff rendering system (covered in Lesson 15) is particularly important. When the AI edits a file, it does not say "I updated the file." It shows a before/after diff with syntax highlighting, line numbers, and context. The user can verify the change without opening the file. This is not a cosmetic feature. It is a trust feature. Users who can see what the AI did are users who trust the AI to do more.

The streaming architecture reinforces this: because tokens arrive in real-time, the user watches the AI "think." They see the reasoning before the action. They see the tool selection before the execution. They see the result before the summary. At no point is the AI operating behind a curtain.

**Cross-references:** Lesson 15 (Components & Rendering) covered diff visualization. Lesson 13 (Terminal UI) covered real-time rendering. Lesson 7 (The Permission System) covered permission dialogs.

**Application guidance:** Default to showing everything. When the AI uses a tool, show the tool name, the input, and the output. When the AI edits a file, show the diff. When the AI needs permission, show exactly what it wants to do and why. You can always add a "collapse" feature for verbose output, but start from full transparency. The moment a user wonders "what did the AI just do?" is the moment you have lost their trust. And trust, once lost, is the hardest thing in software to rebuild.

---

## 4. THE AI AGENT CONSTRUCTION CHECKLIST

This is a practical, ordered checklist for building your own AI agent system. The order matters: each step builds on the previous ones.

### Phase 1: Foundation (Week 1-2)

- [ ] **Define your tool interface** — Create a `Tool` type with: input schema (Zod or equivalent), description (for the AI), permission metadata, progress callback, and result type. Include `buildTool()` with fail-closed defaults.
- [ ] **Build the query loop as an async generator** — `async function* query()` that yields streaming events. Handle at minimum: prompt-too-long, rate limits, and tool execution errors inside the loop.
- [ ] **Implement a minimal state store** — Get, set (with updater function), subscribe. Use `Object.is` for change detection. Enforce immutability at the type level. Do not use Redux.
- [ ] **Create your first three tools** — A read tool (file or data access), a search tool (grep/glob equivalent), and a write tool (file edit or API call). These exercise all the important paths: read-only permissions, search result streaming, and write permission approval.

### Phase 2: Safety (Week 3-4)

- [ ] **Implement the permission system** — Three tiers: always-allow, always-deny, ask-the-user. Denied tools are removed from the model's tool list. Default-deny for all new tools.
- [ ] **Add cost tracking** — Track input tokens, output tokens, and cost per turn and per session. Set budget limits. Notify the user when approaching limits. This is not optional; LLM costs can surprise you.
- [ ] **Build your context assembly pipeline** — System context (environment info), user context (injectable instructions like CLAUDE.md), and session context (conversation history). Memoize expensive operations.
- [ ] **Add basic compaction** — When the context window is 70% full, trigger a summarization pass. Extract key facts before discarding old messages.

### Phase 3: Experience (Week 5-6)

- [ ] **Stream everything** — Tokens stream to the UI as they arrive. Tool output streams line by line. Search results stream as they are found. Permission prompts appear mid-stream.
- [ ] **Show, don't tell** — Render diffs for file edits. Show commands before execution. Display search results with context. Never summarize when you can show the actual data.
- [ ] **Build error recovery** — Every API call has a retry with exponential backoff. Every tool has a timeout. Every failure is reported to the model so it can choose an alternative approach. The system never crashes; it degrades.
- [ ] **Record transcripts** — Log every turn (user message, AI response, tool calls, tool results) to a persistent store. This is essential for debugging, auditing, and improvement.

### Phase 4: Scale (Week 7-8)

- [ ] **Add sub-agent support** — A tool that spawns a new instance of your query loop with restricted tool access and its own token budget. Isolate sub-agents from each other.
- [ ] **Build the extension layer** — At minimum: a CLAUDE.md equivalent (natural language instructions injected into context) and a plugin/skill mechanism for adding tools without modifying core code.
- [ ] **Add session management** — Create, resume, and search past sessions. Support session export. Transcripts should be replayable.
- [ ] **Profile and optimize** — Measure startup time. Parallelize I/O during boot. Lazy-load tools that are rarely used. Sort tools for prompt cache stability.

### Phase 5: Polish (Week 9-10)

- [ ] **Test with adversarial inputs** — The AI will try unexpected tool combinations, generate invalid arguments, and attempt to bypass permissions. Your system must handle all of these gracefully.
- [ ] **Add telemetry** — Measure tool success rates, average latency, compaction frequency, permission approval rates. Use this data to improve the system.
- [ ] **Write your system prompt** — This is a product, not boilerplate. Iterate on it. A/B test it. The system prompt is the single highest-leverage artifact in your entire system.
- [ ] **Ship and iterate** — The best AI agent system is the one people are using. Ship early, instrument heavily, and iterate based on real usage data.

---

## 5. DESIGN PATTERNS SUMMARY

The following patterns were observed across the nineteen lessons of this course. They are organized by category and cross-referenced to the lessons where they appear.

### Structural Patterns

| # | Pattern | Where It Appears | Lesson |
|---|---------|------------------|--------|
| 1 | **Builder with Safe Defaults** | `buildTool()` in Tool.ts — fail-closed defaults for every tool property | 5 |
| 2 | **Async Generator Pipeline** | `query()` yields streaming events; consumers compose generators | 9 |
| 3 | **Discriminated Union** | Messages, commands, tasks, permissions — type-safe variant handling | 4 |
| 4 | **Branded Types** | `SessionId`, `AgentId` — compile-time distinction of string subtypes | 4 |
| 5 | **Minimal Store** | 34-line `createStore<T>()` with get/set/subscribe | 3 |

### Behavioral Patterns

| # | Pattern | Where It Appears | Lesson |
|---|---------|------------------|--------|
| 6 | **Selector-Based Subscription** | `useAppState(selector)` — components only re-render for their slice | 3 |
| 7 | **Progressive Compaction** | Snip, microcompact, collapse, autocompact — four-stage pipeline | 19 |
| 8 | **Parallel Prefetching** | Five git commands, keychain reads, MDM checks — all at startup | 2 |
| 9 | **Memoized Context Assembly** | `memoize(getGitStatus)` — expensive context computed once per session | 10 |
| 10 | **Fail-Closed Permission Default** | New tools default to not-concurrent-safe, not-read-only, ask-permission | 7 |

### Integration Patterns

| # | Pattern | Where It Appears | Lesson |
|---|---------|------------------|--------|
| 11 | **Tool Removal over Tool Rejection** | Denied tools excluded from model's tool list, not just runtime-blocked | 7 |
| 12 | **Schema-as-Documentation** | Zod schemas serve as both runtime validation and AI-readable descriptions | 5, 4 |
| 13 | **Multi-Transport Protocol** | MCP supports stdio, HTTP, SSE, WebSocket — same interface, different wires | 17 |
| 14 | **Recursive Agent Spawning** | AgentTool runs a new query loop with restricted tools and isolated state | 8 |
| 15 | **Layered Extension Points** | CLAUDE.md (text) -> Skills (markdown) -> Commands (code) -> MCP (protocol) -> Plugins (packages) | 12, 17 |

### Resilience Patterns

| # | Pattern | Where It Appears | Lesson |
|---|---------|------------------|--------|
| 16 | **In-Loop Error Recovery** | Prompt-too-long, rate limits, tool failures — all handled inside the query loop | 9 |
| 17 | **Exponential Backoff with Ceiling** | API retry logic with configurable max retries and backoff factor | 11 |
| 18 | **Fallback Model Cascade** | Primary model unavailable triggers automatic switch to fallback | 11 |
| 19 | **Pre-Compaction Memory Extraction** | Insights extracted before old messages are discarded | 19 |
| 20 | **AST-Level Command Analysis** | Bash commands parsed as syntax trees, not matched as strings, for safety | 6 |

---

## 6. NON-TECHNICAL TRANSLATION

Imagine you are building a hospital.

The hospital has doctors (the AI models), surgical instruments (the tools), an operating protocol (the permission system), patient charts (the context), and a real-time monitoring system (the streaming UI). Here is how the ten principles map to this hospital:

**Tool-First Design** is the decision to standardize all surgical instruments. Every instrument — from a scalpel to an MRI machine — has the same label format: what it does, who can use it, whether it is invasive, and what the risks are. A new instrument added to the hospital follows the same labeling standard. The surgeon does not need special training for each new instrument; the label tells them everything they need to know.

**Permission-First Safety** is the access badge system. Some areas (the library, the cafeteria) are open to everyone. Some areas (the pharmacy) require a specific badge level. Some areas (the operating room) require a supervisor to physically open the door each time. And some areas (the biohazard vault) are not even marked on the map that visitors receive. You cannot accidentally wander into a restricted area if you do not know it exists.

**Streaming Everything** is the real-time monitoring system. During surgery, the patient's vitals are displayed on a screen that updates continuously. The surgical team does not wait until the end of the operation to check the heart rate. They see it beat by beat. If something goes wrong, they see it immediately, not in the post-operative report.

**Context is King** is the patient chart system. Before any procedure, the surgeon reviews the patient's complete history: allergies, previous surgeries, current medications, family history. A surgeon who operates without reading the chart will miss critical information. The quality of the surgery is bounded by the quality of the chart.

**Composable Agents** is the specialist referral system. A general practitioner who encounters a complex case does not try to handle everything alone. They refer the patient to a cardiologist, a neurologist, and an endocrinologist, each of whom examines one aspect of the case. The GP synthesizes their reports into a treatment plan. The specialists work in parallel, each with their own instruments and expertise, but the GP coordinates the overall care.

**State Simplicity** is the hospital's central patient database. It is not a complex system with dozens of interconnected modules. It is a simple, reliable record: patient name, room number, attending physician, current status. Every department reads from the same database. When the status changes, everyone sees the update. The simplicity of the database is what makes it reliable.

**Extensibility at Every Layer** is the hospital's ability to grow. A new nurse writes notes in the patient chart (CLAUDE.md). A department head creates a new protocol (skill). An administrator adds a new wing (command). A medical device company connects new equipment via standard connectors (MCP). A research institution contributes new procedures (plugin). Each extension does not require rebuilding the hospital.

**Type-Driven Architecture** is the hospital's identification system. A patient wristband is not interchangeable with a visitor badge, even though both are plastic bands with printed text. A medication order requires a specific form with specific fields; you cannot write a prescription on a napkin. These constraints prevent mix-ups that could be fatal.

**Graceful Degradation** is the hospital's emergency protocols. When the power fails, the backup generators activate. When the primary surgeon is unavailable, the on-call surgeon takes over. When the electronic records go down, the paper backup is used. The hospital never stops operating. It degrades gracefully, maintaining the most critical functions even when systems fail.

**Transparency Builds Trust** is the informed consent process. Before any procedure, the surgeon explains exactly what will happen, what the risks are, and what the alternatives are. The patient sees the plan before it is executed. They can ask questions. They can say no. They can see the surgical team's credentials. Trust is not assumed; it is earned through transparency.

This is what Claude Code is: a hospital for your code, designed by people who understood that the hardest problem in AI is not intelligence but trust.

---

## 7. CONNECTIONS — THE WEB OF DEPENDENCIES

Every lesson in this course connects to every other. The following map shows the primary connections, organized as a dependency graph.

### Foundation Layer (Lessons 1-4)
- **Lesson 1** (30,000-Foot View) provides the map that every subsequent lesson fills in
- **Lesson 2** (Startup) connects to Lesson 18 (Performance) — boot optimization is performance engineering applied to initialization
- **Lesson 3** (State Management) connects to every lesson that reads or writes state, particularly Lesson 9 (Query Loop), Lesson 13 (Terminal UI), and Lesson 7 (Permissions)
- **Lesson 4** (Type System) connects to every lesson — the type system is the skeleton on which every subsystem hangs

### Tool Layer (Lessons 5-8)
- **Lesson 5** (Tool Abstraction) is the single most connected lesson; it defines the interface that Lessons 6, 7, 8, 12, and 17 all implement or extend
- **Lesson 6** (File & Shell Tools) connects to Lesson 7 (Permissions) through the bash AST parser
- **Lesson 7** (Permissions) connects to Lesson 10 (Context) — denied tools are removed from context — and Lesson 15 (Rendering) — permission dialogs are a UI concern
- **Lesson 8** (Agent Tool) connects to Lesson 9 (Query Loop) — sub-agents run the same loop — and Lesson 16 (Sessions) — agents use worktree isolation

### Engine Layer (Lessons 9-12)
- **Lesson 9** (Query Loop) is the heartbeat; it connects to Lessons 5, 10, 11, 19 as it orchestrates tools, context, API calls, and compaction
- **Lesson 10** (Context Assembly) connects to Lesson 19 (Compaction) — context overflow triggers compaction — and Lesson 12 (Skills) — skills are a form of context injection
- **Lesson 11** (API Client) connects to Lesson 18 (Performance) through prompt cache optimization and Lesson 9 through retry logic
- **Lesson 12** (Skills & Commands) connects to Lesson 10 (Context), Lesson 17 (MCP), and Lesson 7 (Permissions) — extension points must integrate with all three

### Interface Layer (Lessons 13-16)
- **Lesson 13** (Terminal UI) connects to Lesson 3 (State) through the React-store integration and Lesson 15 (Rendering) through the component system
- **Lesson 14** (Keyboard & Input) connects to Lesson 13 through the input pipeline
- **Lesson 15** (Rendering) connects to Lessons 5 and 6 (tool output rendering) and Lesson 7 (permission dialog rendering)
- **Lesson 16** (Sessions) connects to Lesson 8 (Agent Tool) through worktree isolation and Lesson 10 (Context) through session resume

### Advanced Layer (Lessons 17-20)
- **Lesson 17** (MCP) extends Lesson 5 (Tool Abstraction) to external processes and connects to Lesson 7 (Permissions) for trust
- **Lesson 18** (Performance) is the optimization of decisions made in Lessons 2, 9, 10, and 11
- **Lesson 19** (Compaction) is the overflow strategy for Lesson 10 (Context), triggered by Lesson 9 (Query Loop)
- **Lesson 20** (this lesson) synthesizes all nineteen into transferable principles

### The Core Insight

The dependency graph reveals a star topology with three hubs:

1. **Tool.ts** (Lesson 5) — defines the interface that half the codebase implements
2. **query.ts** (Lesson 9) — orchestrates the execution that every feature participates in
3. **store.ts** (Lesson 3) — provides the state that every component reads

These three files total roughly 2,600 lines of code. They are the load-bearing structure of an 800,000-line application. Everything else is implementation detail. If you understand these three files, you understand the architecture. Everything else is a matter of degree.

---

## 8. DISCUSSION QUESTIONS

**1. The Trust Threshold:** At what point does an AI agent earn enough trust to operate without human approval for each action? Claude Code's permission system allows users to progressively grant more autonomy (from ask-for-everything to auto-approve patterns to full bypass mode). Is there a principled way to determine when each level of autonomy is appropriate, or is it always a matter of individual risk tolerance?

**2. The Context Ceiling:** If the quality of AI output is bounded by the quality of context (Principle 4), and context windows are growing rapidly (from 4K to 200K to 1M tokens in three years), does the compaction pipeline become less important over time? Or does it become more important, because larger windows create a "needle in a haystack" problem where relevant context is buried in irrelevant context?

**3. Tool-First vs. Prompt-First:** Claude Code's architecture is tool-first: the AI's capabilities are defined by the tools it can use. An alternative approach is prompt-first: the AI's capabilities are defined by the instructions in its system prompt, with tool use as a secondary mechanism. Systems like ChatGPT's Code Interpreter take more of a prompt-first approach. What are the tradeoffs? When is each approach more appropriate?

**4. The Extensibility Paradox:** Claude Code offers five layers of extensibility (CLAUDE.md, skills, commands, MCP, plugins). More extension points mean more ways for the community to contribute, but also more surface area for bugs, security vulnerabilities, and user confusion. How do you decide how many extension points are enough? Is there a principle that determines the right number?

**5. The Future of the Harness:** If AI models become capable enough to write and modify their own tools at runtime (defining new tool schemas, implementing the tool logic, and registering the tool with the system), does the harness pattern survive? Or does the AI eventually become its own harness? What would the architecture look like for a self-modifying AI agent system, and what new safety challenges would it create?

---

## 9. HANDS-ON EXERCISE — DESIGN YOUR OWN AI HARNESS

This is the capstone project for the course. You will design (and optionally implement) a minimal AI agent system that embodies the ten principles.

### The Project: Build "MiniClaude"

Design a minimal AI agent system that can:
1. Accept natural language instructions from a user
2. Read and search files in a project directory
3. Edit files based on the user's request
4. Run shell commands with user approval
5. Maintain a conversation with context management

### Requirements

Your design must incorporate all ten principles. For each, specify how your system addresses it:

| Principle | Your Design Decision |
|-----------|---------------------|
| Tool-First Design | Define your `Tool` interface. What methods does it have? What are the type parameters? |
| Permission-First Safety | Define your permission model. What are the tiers? How are denied tools handled? |
| Streaming Everything | What is your streaming strategy? Async generators? Server-sent events? WebSockets? |
| Context is King | What context do you assemble? How do you handle overflow? What can users inject? |
| Composable Agents | Can your agents spawn sub-agents? What isolation do they have? |
| State Simplicity | What is your state shape? How large is your store implementation? |
| Extensibility | What are your extension points? How many layers? |
| Type-Driven Architecture | What types prevent bugs? Branded types? Discriminated unions? Schema validation? |
| Graceful Degradation | What failures do you handle? How does the loop recover? |
| Transparency | What does the user see during execution? Can they verify every action? |

### Deliverables

1. **Architecture Document** (2-3 pages) — A diagram and description of your system's major components and their interactions.

2. **Tool Interface Definition** — The actual TypeScript (or equivalent) type definition for your `Tool` type, with comments explaining each method.

3. **Query Loop Pseudocode** — The core loop in pseudocode or real code, showing how you handle streaming, tool execution, error recovery, and compaction triggers.

4. **Permission Model Specification** — A document describing your permission tiers, default policies, and how denied tools are handled.

5. **(Bonus) Working Prototype** — A minimal implementation that can read files, search code, and edit files with user approval. Use Claude or another LLM as the model. Aim for under 500 lines of core code (not counting the UI).

### Evaluation Criteria

- Does the design coherently apply all ten principles?
- Are the tradeoffs explicit and justified?
- Is the tool interface self-describing enough that a new tool could be added without modifying the core loop?
- Is the permission model fail-closed by default?
- Does the system degrade gracefully when the model API is unavailable?
- Can a non-developer extend the system's behavior (e.g., via a CLAUDE.md equivalent)?

---

## 10. KEY TAKEAWAYS

1. **An AI agent system is a trust machine.** Every architectural decision either builds or erodes user trust. Transparency, safety, speed, and correctness are not features; they are the product.

2. **Tool-first design is the single most important architectural decision.** When every capability is a tool with a schema, a description, and permission metadata, you get a composable, extensible, and safe system. When capabilities are hardcoded in the query loop, you get a monolith that cannot grow.

3. **Fail-closed defaults save you from your future self.** When `buildTool()` defaults `isConcurrencySafe` to `false` and `isReadOnly` to `false`, every new tool starts safe. The developer must explicitly opt in to dangerous capabilities. This is the difference between a system that is secure by default and one that is secure by luck.

4. **A 34-line store can manage an 800,000-line application.** State management complexity is a choice, not a necessity. The simpler your state layer, the more headroom you have for complexity where it actually matters: in the query loop, the tool system, and the context pipeline.

5. **Context quality bounds output quality.** No amount of model intelligence compensates for missing context. Invest in context assembly (gathering the right information), context injection (letting users provide their own), and context compaction (gracefully handling overflow). These three capabilities determine the ceiling of your system's usefulness.

6. **Streaming transforms perceived latency from "slow" to "fast."** The same 3-second API response feels instantaneous when tokens arrive one by one and feels painfully slow when the screen is blank for 3 seconds. This is not a UI trick; it is a fundamental property of human perception. Design your architecture around streaming from day one.

7. **Extension points at multiple skill levels multiply your ecosystem.** CLAUDE.md (anyone), skills (power users), commands (developers), MCP servers (integrators), plugins (the community) — five layers, five audiences, exponential capability growth. The best features of your system will be written by people you have never met.

8. **Recovery belongs inside the loop, not around it.** When the API fails, the query loop retries. When the context overflows, the query loop compacts. When a tool times out, the query loop reports the failure to the model. The loop never throws. It adapts. This is the difference between a system that works in the lab and one that works in production.

9. **The AI is part of the recovery strategy.** When a tool fails, do not just retry it. Tell the model what happened and let it choose an alternative approach. The model's ability to reason about failures is one of its most valuable capabilities. Use it.

10. **Build the smallest system that could possibly work, then extend it.** Claude Code's core is three files: `Tool.ts` (the interface), `query.ts` (the loop), and `store.ts` (the state). Everything else — 800,000 lines of it — is an extension of these three ideas. Start with the core. Get it right. Then grow.

---

*This concludes "The Anatomy of an AI Programming Harness." The source code we have studied is a snapshot of a system that continues to evolve. The patterns we have extracted are durable. The principles we have synthesized are transferable. The rest is up to you.*

*Build something that earns trust.*
