# Claude Code Source: Complete Lesson Plan & Curriculum

## Course Title: "The Anatomy of an AI Programming Harness"
### Subtitle: A Deep Dive into Claude Code — Architecture, Patterns, and Best Practices for AI Agent Construction

**Target Audience:** Technical builders (primary), curious non-technical leaders (secondary)
**Format:** 20 lessons, each suitable for a 30-60 minute podcast episode + written companion materials
**Codebase Location:** `<claude-code-source>/`

---

## CURRICULUM OVERVIEW

The curriculum is organized into **5 modules** of **4 lessons each**, progressing from foundational concepts to advanced patterns:

| Module | Theme | Lessons |
|--------|-------|---------|
| **I** | Foundation & Entry | 1-4 |
| **II** | The Tool System | 5-8 |
| **III** | The Query Engine & LLM Orchestration | 9-12 |
| **IV** | User Experience & Interface | 13-16 |
| **V** | Advanced Patterns & Best Practices | 17-20 |

---

## MODULE I: FOUNDATION & ENTRY
*"How does an AI coding harness boot up and organize itself?"*

### Lesson 1: The 30,000-Foot View — What Is an AI Programming Harness?
**Core Question:** What problems does Claude Code solve, and how is it architected at the highest level?

**Topics:**
- The difference between an AI chatbot, an AI agent, and an AI harness
- Claude Code's role: bridging human intent with machine execution
- The major subsystems and their relationships (a map of the codebase)
- Why TypeScript + React for a CLI tool? The surprising choice of Ink-style terminal rendering
- The execution flow: User Input -> Context Assembly -> LLM Query -> Tool Execution -> Result Rendering

**Key Files:**
- `main.tsx` — The 800KB entry point (lines 1-100 for imports, architecture)
- `entrypoints/cli.tsx` — CLI bootstrapping and fast-path routing
- `setup.ts` — Pre-session initialization sequence

**Best Practices Derived:**
- Organize large systems into clearly separated subsystems with clean interfaces
- Use a single entry point that orchestrates initialization order
- Design for multiple execution contexts (CLI, SDK, remote, IDE) from day one

**Non-Technical Analogy:** Think of Claude Code like a hospital's operating system. The patient (your code) comes in, gets triaged (context assembly), the surgeon (LLM) decides what to do, the surgical instruments (tools) execute, and the monitors (UI) show you what's happening.

---

### Lesson 2: Startup & Initialization — The First 500 Milliseconds
**Core Question:** How does a complex AI application boot up quickly while loading enormous amounts of context?

**Topics:**
- The startup profiling system (`profileCheckpoint()` markers throughout)
- Parallel prefetching: launching git status, keychain reads, MDM checks simultaneously
- Lazy module loading via `bun:bundle` for dead-code elimination
- Feature flags and conditional compilation: internal vs. external builds
- Migration system: how configuration evolves across versions (12 migrations)
- The setup sequence: Node version check -> session ID -> messaging server -> hooks -> worktree

**Key Files:**
- `main.tsx` (lines 1-200) — Import strategy and early parallelization
- `setup.ts` — Full initialization sequence
- `migrations/` — Schema migration implementations
- `constants/` — Configuration constants and defaults

**Best Practices Derived:**
- Profile startup time obsessively; users feel every 100ms
- Parallelize I/O operations during boot (don't serialize what can overlap)
- Use feature flags for compile-time dead-code elimination, not just runtime toggles
- Build a migration system from day one; your config schema WILL change

---

### Lesson 3: State Management — The Nervous System of the Application
**Core Question:** How does a complex AI application track and coordinate state across dozens of subsystems?

**Topics:**
- The Store pattern: a minimal, event-driven state container (`store.ts`)
- AppState: the single source of truth for the entire application
- DeepImmutable enforcement: preventing accidental mutations
- React Context integration: `useAppState(selector)` with Object.is memoization
- Settings propagation: file watcher -> store -> components
- Permission state: modes (default, plan, bypass) and rule composition

**Key Files:**
- `state/store.ts` — Generic store factory (simple but powerful)
- `state/AppStateStore.ts` — The shape of global state
- `state/AppState.tsx` — React provider and subscription hooks
- `hooks/useAppState.ts` — Selector-based subscription

**Best Practices Derived:**
- Keep state management simple; you don't need Redux for most applications
- Use immutability enforcement at the type level, not just by convention
- Selector-based subscriptions prevent unnecessary re-renders
- Separate settings (persistent, user-facing) from state (ephemeral, internal)

**Non-Technical Analogy:** AppState is like the dashboard of an airplane cockpit. Every instrument reads from the same data bus, but each only shows the specific reading it needs. Changing the altitude (state) automatically updates the altimeter, the flight computer, and the autopilot — they don't need to talk to each other.

---

### Lesson 4: The Type System — Contracts That Prevent Chaos
**Core Question:** How does TypeScript's type system serve as the architectural backbone of a large AI application?

**Topics:**
- Discriminated unions for tools, commands, and tasks
- Branded types: `SessionId` and `AgentId` as distinct string types
- Zod schemas: runtime validation that mirrors compile-time types
- The `Tool<Input, Output, Progress>` generic: how three type parameters encode an entire tool contract
- DeepImmutable<T>: recursive readonly enforcement for permission contexts
- `satisfies` keyword: checking types without widening

**Key Files:**
- `Tool.ts` — The `Tool<I, O, P>` generic type (lines 362-695)
- `types/` — Core type definitions (command.ts, hooks.ts, ids.ts, permissions.ts)
- `schemas/` — Zod validation schemas
- `tasks/` — Task discriminated union with polymorphic behavior

**Best Practices Derived:**
- Use discriminated unions instead of class hierarchies for extensible systems
- Branded types prevent "string soup" — a SessionId is not just any string
- Zod bridges the compile-time/runtime gap: validate inputs from external sources
- Generic type parameters are documentation that the compiler enforces

---

## MODULE II: THE TOOL SYSTEM
*"How do you give an AI the ability to act in the world — safely?"*

### Lesson 5: The Tool Abstraction — Designing a Universal Capability Interface
**Core Question:** What makes a good tool interface for an AI agent, and how does Claude Code's design enable 70+ tools to coexist?

**Topics:**
- The anatomy of a Tool: name, schema, description, call, permissions, rendering
- `buildTool()`: the builder pattern with fail-closed defaults
- Why every tool method matters: from `inputSchema` to `maxResultSizeChars`
- Dynamic descriptions: tools that explain themselves differently based on context
- The `ToolUseContext`: the massive context object that every tool receives
- Concurrency safety: `isConcurrencySafe()` and why fail-closed defaults matter

**Key Files:**
- `Tool.ts` — Complete tool interface (all 792 lines)
- `tools.ts` — Tool registration and assembly
- `tools/GlobTool/GlobTool.ts` — Clean, simple tool example
- `tools/GrepTool/GrepTool.ts` — Search tool with rich permissions
- `tools/FileReadTool/FileReadTool.ts` — Read-only tool example

**Best Practices Derived:**
- Design tool interfaces that are self-describing (schema + description + prompt)
- Use builder patterns with safe defaults so new tools can't accidentally be unsafe
- Every tool should declare its side effects: read-only, destructive, concurrent-safe
- The AI needs to understand what a tool does; human-readable descriptions ARE the API

**Non-Technical Analogy:** Each tool is like a surgical instrument in a tray. It has a name tag, instructions for use, safety warnings, and an indicator of whether it's sterile (read-only) or can cut (write). The surgeon (LLM) picks the right instrument based on these labels.

---

### Lesson 6: File & Shell Tools — The Hands of the AI
**Core Question:** How do you give an AI safe, controlled access to the filesystem and shell?

**Topics:**
- BashTool: parsing commands, detecting read-only operations, streaming output
- The bash parser: AST-level analysis of shell commands for safety classification
- FileReadTool: caching, image support, PDF handling, size limits
- FileEditTool: the old_string/new_string paradigm and why it's better than diffs
- FileWriteTool: creation vs. overwrite safety
- GlobTool and GrepTool: search as a first-class operation
- Result persistence: what happens when tool output exceeds `maxResultSizeChars`

**Key Files:**
- `tools/BashTool/BashTool.tsx` — The most complex tool in the system
- `utils/bash/` — 23 files of bash parsing infrastructure
- `utils/shell/` — Shell provider abstraction
- `tools/FileEditTool/FileEditTool.ts` — Edit with conflict detection
- `tools/FileReadTool/FileReadTool.ts` — Multi-format file reading

**Best Practices Derived:**
- Parse shell commands at the AST level for safety; regex matching is insufficient
- Make search tools first-class citizens, not afterthoughts
- Stream long-running outputs; don't make the user wait for completion
- Old_string/new_string editing is more LLM-friendly than unified diffs

---

### Lesson 7: The Permission System — Trust, Safety, and Control
**Core Question:** How do you build a permission system that's secure enough for production but flexible enough for power users?

**Topics:**
- The three-tier permission model: always-allow, always-deny, always-ask
- Permission modes: default, plan, autoMode, bypassPermissions
- `checkPermissions()`: the per-tool permission hook
- `preparePermissionMatcher()`: pattern matching closures for rules like `"Bash(git *)"`
- The auto-classifier: `toAutoClassifierInput()` and security classification
- Permission UI: how the user is prompted and how decisions are remembered
- Deny rules that filter tools before the model even sees them

**Key Files:**
- `Tool.ts` (permission-related sections) — Permission types and interfaces
- `tools/BashTool/BashTool.tsx` (permission matcher) — Wildcard pattern matching
- `components/permissions/` — Permission UI components
- `utils/permissions/` — Permission utilities
- `services/tools/toolHooks.ts` — Pre/post execution hooks

**Best Practices Derived:**
- Fail-closed: deny by default, allow explicitly
- Three tiers (allow/deny/ask) give users the right granularity
- Pattern matching (e.g., `"Bash(git *)"`) is more maintainable than tool-level boolean flags
- Remove denied tools from the model's view entirely; don't rely on the model to self-censor
- Permission decisions must be auditable and reversible

**Non-Technical Analogy:** The permission system is like hospital access badges. Some areas (read-only tools) are open to everyone. Some (shell commands) require specific badge levels. Some (destructive operations) require a supervisor to physically unlock the door each time.

---

### Lesson 8: The Agent Tool — Recursive AI and Sub-Agent Architecture
**Core Question:** How do you build an AI that can spawn other AIs to handle complex, parallelizable work?

**Topics:**
- AgentTool: spawning sub-agents with their own context and tool access
- Isolation modes: worktree, remote, in-process
- Model selection per agent: overriding the default model
- The coordinator mode: multi-agent orchestration with restricted tool sets
- Task management: tracking sub-agent progress and output
- The streaming tool executor: concurrent execution with ordering guarantees
- Background tasks: `run_in_background` and notification on completion

**Key Files:**
- `tools/AgentTool/AgentTool.tsx` — 233KB of agent orchestration
- `coordinator/coordinatorMode.ts` — Multi-agent coordination (19K LOC)
- `tasks/` — Task type hierarchy and implementations
- `Task.ts` — Task state machine
- `services/tools/toolOrchestration.ts` — Concurrent execution batching
- `tools/shared/spawnMultiAgent.ts` — Multi-agent spawning utilities

**Best Practices Derived:**
- Sub-agents need restricted tool sets; full access creates chaos
- Isolation (worktrees) prevents sub-agents from stepping on each other
- Track sub-agent cost and token usage separately for accountability
- The parent agent should get a summary, not the full transcript

---

## MODULE III: THE QUERY ENGINE & LLM ORCHESTRATION
*"How do you build a reliable conversation loop between a human, an AI, and the real world?"*

### Lesson 9: The Query Loop — The Heartbeat of the System
**Core Question:** What happens in the core loop between "user says something" and "AI responds with actions"?

**Topics:**
- The `query()` async generator: yielding events incrementally
- The loop structure: context assembly -> model call -> tool execution -> continue/stop
- State management within the loop: mutable message history, compaction tracking
- Error recovery: prompt-too-long, max-output-tokens, rate limits
- Stop hooks: post-processing before returning to the user
- The streaming tool executor: running tools as the model streams its response
- How tool results feed back into the next iteration

**Key Files:**
- `query.ts` — 1,729 lines of query loop implementation
- `QueryEngine.ts` — 1,295 lines of session-level management
- `services/tools/toolOrchestration.ts` — Tool batching logic
- `services/tools/toolExecution.ts` — Execution pipeline

**Best Practices Derived:**
- Use async generators for streaming; they compose better than callbacks
- The query loop must be resilient to every API error; crashes are unacceptable
- Run tools while the model is still streaming; don't wait for the full response
- Track token budgets per-turn, not just per-session
- Always have a maximum retry count; infinite loops are the enemy

**Non-Technical Analogy:** The query loop is like a chef (LLM) in a kitchen. They read the order (user message), gather ingredients (context), cook (generate response), and occasionally ask a sous chef (tool) to do something. The loop continues until the dish is ready or the kitchen runs out of ingredients (token budget).

---

### Lesson 10: Context Assembly — Feeding the Right Information to the AI
**Core Question:** How do you assemble the perfect context window for an AI, and what happens when it overflows?

**Topics:**
- System context: git status, branch info, recent commits (memoized)
- User context: CLAUDE.md files, current date, project-specific instructions
- The system prompt: 54K of carefully crafted instructions (`constants/prompts.ts`)
- Tool descriptions as context: dynamic descriptions that change based on permissions
- The compaction pipeline: snip -> microcompact -> collapse -> autocompact
- Session memory: extracting long-term memories between turns
- Context collapse: hiding old tool results to save tokens
- How CLAUDE.md files are discovered and injected

**Key Files:**
- `context.ts` — System and user context builders
- `context/` — Context assembly subsystem
- `constants/prompts.ts` — System prompt sections (54K)
- `constants/systemPromptSections.ts` — Prompt component library
- `services/compact/` — Full compaction pipeline
- `memdir/` — Auto-memory system

**Best Practices Derived:**
- Memoize expensive context operations (git status, file reads)
- Build a compaction pipeline, not a single compaction step
- System prompts are a product, not an afterthought; iterate on them constantly
- Let users inject their own context (CLAUDE.md) — it's the most powerful customization
- Auto-memory should extract insights, not transcripts

---

### Lesson 11: The API Client — Talking to the Model
**Core Question:** How do you build a reliable, multi-provider API client for LLM inference?

**Topics:**
- The Anthropic SDK client factory: supporting multiple auth methods
- Multi-provider support: Direct API, AWS Bedrock, Azure Foundry, Vertex AI
- OAuth token refresh and session management
- Retry logic: configurable backoff for rate limits and transient errors
- Prompt cache detection and invalidation
- Cost tracking: per-token pricing, budget enforcement, user notifications
- Model selection: primary, fallback, per-agent overrides
- The streaming response format and event types

**Key Files:**
- `services/api/client.ts` — SDK client factory
- `services/api/withRetry.ts` — Retry logic
- `services/api/promptCacheBreakDetection.ts` — Cache management
- `cost-tracker.ts` — Usage and cost tracking
- `costHook.ts` — Cost event hooks

**Best Practices Derived:**
- Abstract the API client to support multiple providers transparently
- Build cost tracking from day one; LLM costs can surprise you
- Retry with exponential backoff, but set hard limits
- Prompt cache hits save 90% of input costs; protect the cache
- OAuth refresh must be invisible to the user

---

### Lesson 12: Skills & Commands — Extending the AI's Knowledge
**Core Question:** How do you build an extensible system where new capabilities can be added without modifying core code?

**Topics:**
- Commands: the 100+ slash commands and their three types (prompt, local, local-jsx)
- Skills: markdown-based capability definitions with frontmatter
- Bundled skills: compiled into the binary for zero-latency loading
- Skill discovery: searching `~/.claude/skills/`, `.claude/skills/`, and plugins
- The command registry: memoized, feature-gated, lazy-loaded
- Prompt commands: sending structured prompts to the model (e.g., `/commit`)
- Local commands: running code without the model (e.g., `/clear`)
- Local-JSX commands: rendering interactive UI (e.g., `/help`)
- Plugin system: marketplace-driven extensibility

**Key Files:**
- `commands.ts` — Central command registry (683 lines)
- `commands/` — 103+ command implementations
- `skills/bundledSkills.ts` — Skill registration system
- `skills/loadSkillsDir.ts` — Directory-based skill discovery
- `plugins/` — Plugin system
- `services/plugins/PluginInstallationManager.ts` — Plugin lifecycle

**Best Practices Derived:**
- Three command types (prompt/local/jsx) cover all interaction patterns
- Markdown-based skills are democratizing: anyone can write them
- Lazy-load command implementations; most commands are never used in a session
- A plugin system multiplies your development velocity by the size of your community

---

## MODULE IV: USER EXPERIENCE & INTERFACE
*"How do you make a powerful AI system feel intuitive and trustworthy?"*

### Lesson 13: Terminal UI — Building a Rich Interface in the Console
**Core Question:** How do you create a sophisticated, interactive UI inside a terminal?

**Topics:**
- The custom Ink-style renderer: React reconciliation for the terminal
- Screen management: buffer, cursor, ANSI escape codes
- Component library: buttons, dialogs, inputs, spinners, progress bars
- Text rendering: bidirectional text, ANSI-aware wrapping, width calculation
- Selection and clipboard: mouse-aware text selection
- Focus management: keyboard navigation between UI elements
- The output style system: configurable verbosity and formatting
- Hit testing: detecting clicks in terminal environments

**Key Files:**
- `ink/ink.tsx` — Core rendering engine (251K)
- `ink/screen.ts` — Screen state management
- `ink/render-node-to-output.ts` — Node to ANSI conversion
- `ink/dom.ts` — DOM tree abstraction
- `ink/parse-keypress.ts` — Keyboard input parsing
- `ink/selection.ts` — Text selection system
- `ink/components/` — 20 reusable terminal UI components

**Best Practices Derived:**
- React's component model works beautifully for terminal UIs
- Invest in text measurement and wrapping; terminals are surprisingly complex
- Focus management is critical for keyboard-only interfaces
- Build a component library early; you'll reuse it everywhere

**Non-Technical Analogy:** Building a terminal UI is like building a website, but your canvas is a grid of characters instead of pixels. You still need layout, styling, and interaction handling — just at a different level of abstraction.

---

### Lesson 14: Keyboard & Input — Vim Mode, Keybindings, and Voice
**Core Question:** How do you build an input system that serves both beginners and power users?

**Topics:**
- The keybinding system: 16 files of configurable keyboard shortcuts
- Default bindings vs. user customization (`~/.claude/keybindings.json`)
- Chord bindings: multi-key sequences for power users
- Vim mode: a full vim emulation with normal/insert/visual modes
- Motions, operators, and text objects: the vim grammar
- State machine transitions: how vim modes switch
- Voice input: the voice mode feature flag and integration
- Typeahead: command completion and suggestion

**Key Files:**
- `keybindings/` — 16 files of keybinding infrastructure
- `vim/` — 5 files implementing vim emulation (40K LOC)
- `voice/` — Voice mode configuration
- `hooks/useTextInput.ts` — Text input handling
- `hooks/useTypeahead.ts` — Command completion

**Best Practices Derived:**
- Make every keybinding configurable; power users WILL customize
- Vim emulation is a feature, not a gimmick; many developers live in vim
- State machines are the right abstraction for modal input systems
- Voice input is an accessibility feature as much as a convenience

---

### Lesson 15: Components & Rendering — The Visual Language of AI Actions
**Core Question:** How do you visually communicate what an AI is doing, thinking, and producing?

**Topics:**
- Message rendering: the conversation as a scrollable transcript
- Tool use visualization: showing what the AI is doing in real-time
- Diff rendering: before/after views for file edits
- Progress indicators: streaming bash output, agent progress, search results
- Permission dialogs: trust decisions presented clearly
- Markdown and code rendering: syntax highlighting in the terminal
- Grouped tool use: collapsing parallel operations
- Error display: making failures understandable

**Key Files:**
- `components/` — 146 component files
- `components/messages/` — Message type renderers
- `components/permissions/` — Permission UI
- `components/diff/` — Diff visualization
- `components/Markdown.tsx` — Terminal markdown renderer
- `components/HighlightedCode.tsx` — Syntax highlighting

**Best Practices Derived:**
- Show the AI's actions in real-time; transparency builds trust
- Diff views are more trustworthy than "I edited the file" messages
- Permission dialogs must be unambiguous: what will happen, and is it reversible?
- Collapse verbose output by default; expand on demand

---

### Lesson 16: Session Management — Persistence, Resume, and History
**Core Question:** How do you make AI conversations persistent, resumable, and searchable?

**Topics:**
- Session lifecycle: create, run, pause, resume, export
- Transcript persistence: recording every turn for replay
- Session resume: picking up where you left off with full context
- History search: finding past conversations
- Teleport: migrating sessions between machines
- The bridge system: connecting claude.ai to local environments
- Remote sessions: WebSocket protocol for remote execution
- Worktree isolation: giving each session its own git branch

**Key Files:**
- `history.ts` — Session history management
- `bridge/` — 33 files of remote execution infrastructure
- `remote/` — Remote session management
- `utils/teleport/` — Session migration
- `screens/` — Session selection and management UI

**Best Practices Derived:**
- Every session should be resumable; losing context is painful
- Record transcripts for debugging and accountability
- Remote execution requires a robust bridge protocol with heartbeats
- Worktree isolation prevents sessions from interfering with each other

---

## MODULE V: ADVANCED PATTERNS & BEST PRACTICES
*"What can we learn from this codebase about building production AI systems?"*

### Lesson 17: The MCP Protocol — Standardizing AI Tool Integration
**Core Question:** How does the Model Context Protocol enable an ecosystem of AI tool integrations?

**Topics:**
- MCP overview: the "USB-C of AI tools"
- Transport layers: stdio, SSE, HTTP, WebSocket
- MCP client implementation: tool discovery, execution, and error handling
- OAuth authentication for MCP servers
- Elicitation: interactive prompts from servers to users
- Content truncation: handling large MCP outputs
- MCP server configuration and lifecycle management
- How MCP tools integrate with the permission system
- Dynamic tool assembly: combining built-in and MCP tools

**Key Files:**
- `services/mcp/client.ts` — MCP client implementation
- `services/mcp/config.ts` — Server configuration
- `services/mcp/types.ts` — MCP type definitions
- `tools/MCPTool/` — Generic MCP tool wrapper
- `tools/ListMcpResourcesTool/` — Resource discovery
- `tools/ReadMcpResourceTool/` — Resource reading
- `components/mcp/` — MCP UI components

**Best Practices Derived:**
- Standardize tool interfaces early; ecosystem effects compound
- Support multiple transport layers; different servers have different needs
- OAuth for MCP servers enables enterprise-grade integrations
- Treat MCP tools identically to built-in tools in the permission system

---

### Lesson 18: Performance Engineering — Making AI Feel Fast
**Core Question:** How do you make a system that talks to a slow API feel responsive?

**Topics:**
- Startup profiling: measuring every millisecond of boot time
- Parallel prefetching: overlapping I/O operations
- Lazy loading: deferring module loading until needed
- Streaming: showing results as they arrive, not after completion
- Prompt cache optimization: sorting tools for cache stability
- Token budget management: compaction before you hit limits
- Memoization: caching expensive computations (git status, context)
- Feature-gated dead code elimination at compile time
- The deferred tool system: only loading tools the AI actually needs

**Key Files:**
- `main.tsx` (startup sequence) — Parallel initialization
- `query.ts` (streaming) — Incremental event yielding
- `tools.ts` (tool sorting) — Cache-stable ordering
- `services/compact/` — Compaction pipeline
- `tools/ToolSearchTool/` — Deferred tool loading

**Best Practices Derived:**
- Measure before optimizing; profiling checkpoints are essential
- Streaming transforms perceived latency from "slow" to "fast"
- Prompt cache hits save 90% of costs; protect them obsessively
- Defer everything you can; most features aren't used in most sessions
- Compile-time elimination > runtime feature flags for performance

**Non-Technical Analogy:** Performance engineering for AI is like running a restaurant. The chef (LLM) is slow, so you prep ingredients in advance (prefetching), serve courses as they're ready (streaming), reuse yesterday's stock (caching), and only pull out the blender when someone orders a smoothie (lazy loading).

---

### Lesson 19: The Compaction Pipeline — Managing Infinite Conversations
**Core Question:** How do you maintain a coherent conversation when the context window is finite?

**Topics:**
- The token budget problem: why context windows overflow
- Snip compaction: removing low-value middle content
- Microcompaction: lightweight in-memory reduction
- Context collapse: hiding old tool results behind summaries
- Autocompaction: automatic trigger based on token usage
- Session memory extraction: pulling long-term insights between turns
- Post-compact cleanup: maintaining file references after compaction
- The compaction boundary: markers for recovery
- Memory architecture: three layers (native, vault, auto-memory)

**Key Files:**
- `services/compact/compact.ts` — Main compaction logic
- `services/compact/microCompact.ts` — Lightweight compaction
- `services/compact/sessionMemoryCompact.ts` — Memory extraction
- `services/compact/autoCompact.ts` — Trigger logic
- `services/compact/postCompactCleanup.ts` — Cleanup
- `memdir/` — Auto-memory system (8 files, 95K LOC)

**Best Practices Derived:**
- Build a pipeline of compaction strategies, not one big hammer
- Extract memories BEFORE compacting; don't lose insights
- Compaction boundaries enable recovery; mark them clearly
- Auto-trigger compaction before the user hits limits
- Three-layer memory (short/medium/long term) mirrors human cognition

---

### Lesson 20: Synthesis — A Framework for Building AI Agent Systems
**Core Question:** What universal patterns emerge from studying Claude Code, and how do you apply them to your own AI systems?

**Topics:**

**The 10 Principles of AI Harness Construction:**

1. **Tool-First Design** — Define capabilities as tools with schemas, not as hardcoded behaviors. Tools are the API between the AI and the world.

2. **Permission-First Safety** — Fail closed. Deny by default. Remove denied tools from the AI's view. Three-tier rules (allow/deny/ask) give users the right granularity.

3. **Streaming Everything** — Never make the user wait for a complete response. Stream tokens, stream tool output, stream search results. Perceived speed IS speed.

4. **Context is King** — The quality of AI output is bounded by the quality of context. Invest heavily in context assembly, compaction, and user-injectable context (CLAUDE.md).

5. **Composable Agents** — Design for recursion. An agent that can spawn agents can tackle problems larger than any single context window.

6. **State Simplicity** — A minimal store with immutable updates and selector-based subscriptions scales better than complex state management frameworks.

7. **Extensibility at Every Layer** — Skills (markdown), plugins (marketplace), MCP servers (protocol), commands (code) — offer extension points at every skill level.

8. **Type-Driven Architecture** — Discriminated unions, branded types, and generic contracts prevent entire categories of bugs in large codebases.

9. **Graceful Degradation** — Every API call can fail. Every tool can timeout. Every context window can overflow. Build recovery into the loop, not around it.

10. **Transparency Builds Trust** — Show the AI's actions in real-time. Show diffs, not summaries. Show permission requests, not silent operations. Users trust what they can see.

**The AI Agent Construction Checklist:**
- [ ] Define your tool interface with schemas and descriptions
- [ ] Build a query loop with error recovery and token tracking
- [ ] Implement a permission system before deploying any write tools
- [ ] Create a context assembly pipeline with compaction
- [ ] Add streaming at every layer
- [ ] Build cost tracking from day one
- [ ] Design for extension via plugins, skills, or MCP
- [ ] Test with adversarial inputs; the AI WILL try unexpected things
- [ ] Profile startup and optimize for perceived speed
- [ ] Record transcripts for debugging and improvement

---

## LESSON GENERATION PROMPT TEMPLATE

Use the following prompt to generate detailed lesson materials for any lesson above. Replace the bracketed values with the specific lesson details.

---

```
You are a world-class computer science professor creating a detailed lesson for a course called "The Anatomy of an AI Programming Harness." Your audience is a mix of technical builders and curious non-technical leaders. You are analyzing the Claude Code source codebase.

## Lesson Details
- **Lesson Number & Title:** [LESSON_NUMBER]: [LESSON_TITLE]
- **Core Question:** [CORE_QUESTION]
- **Module:** [MODULE_NAME]

## Key Source Files to Analyze
Read and analyze these files from <claude-code-source>/:
[LIST_OF_KEY_FILES]

## Topics to Cover
[LIST_OF_TOPICS]

## Instructions

Create a comprehensive lesson that includes ALL of the following sections:

### 1. OPENING HOOK (2-3 paragraphs)
Start with a compelling question or scenario that makes both technical and non-technical readers care about this topic. Use a real-world analogy.

### 2. CONCEPTUAL FOUNDATION (3-5 paragraphs)
Explain the core concepts at a high level. What problem are we solving? Why does it matter? What are the key abstractions?

### 3. DEEP DIVE — CODE WALKTHROUGH (the bulk of the lesson)
Walk through the actual source code, explaining:
- The architecture and design decisions
- Key functions, types, and patterns
- How the pieces connect to each other
- Why things are done this way (not just what)

Include relevant code snippets with line references. Explain each snippet as if teaching a graduate seminar — thorough but accessible.

### 4. DESIGN PATTERNS CATALOG
List every design pattern you observe in the code, with:
- Pattern name
- Where it appears (file:line)
- Why it's used here
- When you should (and shouldn't) use it

### 5. BEST PRACTICES DERIVED
Extract 5-10 actionable best practices that any AI system builder can apply. Each should have:
- The principle (one sentence)
- The evidence (what we saw in the code)
- The application (how to use this in your own work)

### 6. NON-TECHNICAL TRANSLATION
Explain the entire lesson's core insight in plain language using an extended analogy. This section should be understandable by someone who has never written code.

### 7. CONNECTIONS
- How does this lesson connect to previous lessons?
- How does it set up future lessons?
- What other systems or codebases use similar patterns?

### 8. DISCUSSION QUESTIONS (5 questions)
Questions that would spark interesting discussion in a seminar or podcast, ranging from practical to philosophical.

### 9. HANDS-ON EXERCISE
A concrete exercise the reader could do to internalize the concepts. Could be:
- Reading specific files and answering questions
- Building a simplified version of the system
- Comparing with another open-source project

### 10. KEY TAKEAWAYS (bullet list)
5-7 bullets summarizing the most important points.

## Style Guidelines
- Be rigorous but accessible
- Use code examples generously, but always explain them
- Connect abstract patterns to concrete code
- Maintain a conversational, engaging tone suitable for podcast adaptation
- Don't shy away from complexity, but always provide an on-ramp
- Use the Socratic method: ask questions, then answer them
- Reference specific file paths and line numbers

ULTRATHINK through every section. Be thorough. This should be publishable material.
```

---

## QUICK REFERENCE: DIRECTORY MAP

```
claude-code-src/
├── main.tsx                    # Entry point (803K LOC)
├── Tool.ts                     # Tool interface definition
├── tools.ts                    # Tool registry
├── query.ts                    # Core query loop
├── QueryEngine.ts              # Session-level query management
├── context.ts                  # Context assembly
├── setup.ts                    # Initialization
├── commands.ts                 # Command registry
├── cost-tracker.ts             # Usage tracking
├── history.ts                  # Session history
│
├── tools/                      # 43 tool implementations
│   ├── BashTool/               # Shell execution
│   ├── FileReadTool/           # File reading
│   ├── FileEditTool/           # File editing
│   ├── FileWriteTool/          # File creation
│   ├── GrepTool/               # Content search
│   ├── GlobTool/               # File search
│   ├── AgentTool/              # Sub-agent spawning
│   ├── MCPTool/                # MCP integration
│   └── ...40 more
│
├── commands/                   # 103+ slash commands
├── components/                 # 146 React components
├── hooks/                      # 87+ React hooks
├── services/                   # Backend services
│   ├── api/                    # LLM API client
│   ├── mcp/                    # MCP protocol
│   ├── compact/                # Context compaction
│   ├── tools/                  # Tool orchestration
│   ├── plugins/                # Plugin system
│   └── analytics/              # Telemetry
│
├── state/                      # State management
├── context/                    # Context providers
├── constants/                  # Configuration
├── types/                      # Type definitions
├── utils/                      # 549 utility files
│   ├── bash/                   # Shell parsing
│   ├── shell/                  # Shell providers
│   ├── git/                    # Git integration
│   ├── settings/               # Settings mgmt
│   └── ...25 more subdirs
│
├── ink/                        # Terminal UI framework
├── bridge/                     # Remote execution bridge
├── remote/                     # Remote sessions
├── entrypoints/                # CLI/SDK entry points
├── skills/                     # Skill system
├── plugins/                    # Plugin system
├── tasks/                      # Task management
├── memdir/                     # Auto-memory
├── keybindings/                # Keyboard shortcuts
├── vim/                        # Vim emulation
├── voice/                      # Voice input
├── buddy/                      # Companion sprite
├── coordinator/                # Multi-agent coordination
├── migrations/                 # Config migrations
└── native-ts/                  # Native bindings
```

---

## RECOMMENDED LESSON ORDER FOR PODCAST SERIES

**Week 1-2: Foundation**
1. The 30,000-Foot View
2. Startup & Initialization

**Week 3-4: Architecture**
3. State Management
4. The Type System

**Week 5-6: Tools (Part 1)**
5. The Tool Abstraction
6. File & Shell Tools

**Week 7-8: Tools (Part 2)**
7. The Permission System
8. The Agent Tool

**Week 9-10: The Engine**
9. The Query Loop
10. Context Assembly

**Week 11-12: Integration**
11. The API Client
12. Skills & Commands

**Week 13-14: Interface**
13. Terminal UI
14. Keyboard & Input

**Week 15-16: Visual**
15. Components & Rendering
16. Session Management

**Week 17-18: Ecosystem**
17. The MCP Protocol
18. Performance Engineering

**Week 19-20: Mastery**
19. The Compaction Pipeline
20. Synthesis — Building Your Own AI Agent System
