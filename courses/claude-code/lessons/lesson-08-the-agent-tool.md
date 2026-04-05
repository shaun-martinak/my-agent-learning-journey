# Lesson 8: The Agent Tool — Recursive AI and Sub-Agent Architecture

**Module II: The Tool System**
**Core Question:** How do you build an AI that can spawn other AIs to handle complex, parallelizable work?

---

## 1. OPENING HOOK

In 2024, the most common pattern in AI-assisted programming was the single-turn loop: a user sends a prompt, the model generates a response, tools execute, and the model responds again. This loop is powerful but fundamentally sequential. When a user asks "refactor the authentication module, update the tests, and fix the CI configuration," the AI must do each task one at a time, holding the entire conversation context in a single thread. As projects grew larger, this became a bottleneck. Not a latency bottleneck — a *cognitive* bottleneck. A single agent juggling five independent tasks pollutes its context window with the intermediate outputs of each, degrading its performance on all of them.

Claude Code's answer is the Agent tool: a mechanism that lets the primary AI spawn independent sub-agents, each with its own context window, tool access, model selection, and lifecycle. These sub-agents can run synchronously (blocking the parent until they complete), asynchronously (running in the background while the parent continues), or even remotely (in an entirely separate compute environment). They can be specialized — read-only explorers that search codebases, planning architects that design implementation strategies, verification specialists that try to break implementations — or general-purpose workers that inherit the parent's full capabilities.

This is not a simple "function call" abstraction. The Agent tool implements a complete sub-process architecture: worktree isolation for filesystem safety, prompt cache sharing across forked agents for cost efficiency, MCP server lifecycle management per agent, progress tracking with token accounting, inter-agent messaging via `SendMessage`, and a coordinator mode that transforms Claude Code from a single agent into a multi-agent orchestration system. The code that accomplishes this — spread across `AgentTool.tsx`, `runAgent.ts`, `forkSubagent.ts`, `spawnMultiAgent.ts`, and a constellation of task management files — is the most architecturally complex subsystem in the entire codebase.

---

## 2. CONCEPTUAL FOUNDATION

### The Problem of Cognitive Pollution

Every tool call in a single-agent loop adds content to the context window. Read a file? The file contents are now in context. Search with grep? Every match is in context. Run a build? The build output is in context. After ten tool calls, the agent is working through thousands of tokens of intermediate results that are irrelevant to the *next* decision it needs to make. This is cognitive pollution — the agent's attention is diluted by the detritus of completed subtasks.

Sub-agents solve this by providing *disposable context windows*. A sub-agent spawned to explore a codebase accumulates hundreds of file reads and grep results in its own context. When it finishes, only its *summary* — a concise report of what it found — returns to the parent. The parent's context remains clean, containing only the distilled findings.

### Three Execution Modes

Claude Code's agent architecture supports three fundamentally different execution modes, each with distinct isolation and lifecycle properties:

| Mode | Where It Runs | Lifecycle | Context Sharing | Filesystem Isolation |
|------|--------------|-----------|-----------------|---------------------|
| **Synchronous** | Same process, same thread | Blocks parent until complete | Separate context window | Shares working directory (or worktree) |
| **Asynchronous (Background)** | Same process, detached promise | Parent continues; notified on completion | Separate context window | Shares working directory (or worktree) |
| **Remote** | Separate CCR environment | Fully independent; status polling | No shared state | Completely isolated sandbox |

The choice between these modes is determined by a cascade of factors: explicit `run_in_background` parameters, agent definition flags (`background: true`), coordinator mode (forces all agents async), the fork subagent experiment (forces all agents async with inherited context), and environment-level overrides.

### The Agent Definition System

Agents in Claude Code are not hardcoded. They are *defined* — either as built-in TypeScript objects, as markdown files with frontmatter metadata in `.claude/agents/` directories, as JSON objects in settings files, or as plugin-provided definitions. Every agent definition specifies the same core properties: what the agent does (`whenToUse`), what tools it has access to (`tools` / `disallowedTools`), what model it should use, what permission mode it operates under, and what its system prompt says. This uniformity means that the Agent tool does not need to know whether it is spawning a built-in Explore agent or a user-defined "code-reviewer" agent — the execution path is identical.

### The Fork: Cache-Identical Context Inheritance

The most sophisticated execution path in the Agent tool is the *fork*. Unlike a fresh sub-agent that starts with an empty context and a self-contained prompt, a forked agent inherits the parent's *entire conversation history and system prompt*. The fork path goes to extraordinary lengths to ensure that the child's API request prefix is byte-identical to the parent's, so that Anthropic's prompt cache can be reused. This means a fork costs almost nothing in cache-creation tokens — the child is effectively a continuation of the parent's conversation, diverging only at the fork point where each child receives a unique directive.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 The Agent Tool Entry Point: Schema and Routing

The Agent tool's entry point is defined in `tools/AgentTool/AgentTool.tsx`. The input schema is built dynamically based on feature flags and environment configuration:

```typescript
// tools/AgentTool/AgentTool.tsx (lines 82-125)
const baseInputSchema = lazySchema(() => z.object({
  description: z.string().describe('A short (3-5 word) description of the task'),
  prompt: z.string().describe('The task for the agent to perform'),
  subagent_type: z.string().optional().describe(
    'The type of specialized agent to use for this task'
  ),
  model: z.enum(['sonnet', 'opus', 'haiku']).optional().describe(
    "Optional model override for this agent."
  ),
  run_in_background: z.boolean().optional().describe(
    'Set to true to run this agent in the background.'
  )
}));
```

The full schema extends this with multi-agent parameters (`name`, `team_name`, `mode`) and isolation options (`worktree`, `remote`, `cwd`). Notice the `lazySchema` wrapper — this defers Zod schema construction until first use, breaking circular dependency chains during module initialization (a pattern we discussed in Lesson 4).

The schema is also *conditionally stripped*. When background tasks are disabled, `run_in_background` is omitted from the schema entirely so the model never sees it:

```typescript
// tools/AgentTool/AgentTool.tsx (lines 122-125)
return isBackgroundTasksDisabled || isForkSubagentEnabled()
  ? schema.omit({ run_in_background: true })
  : schema;
```

This is a key principle: **hide what you cannot do**. If a feature is gated off, the model should not even know the parameter exists, preventing wasted tokens on options that will be rejected.

### 3.2 The Call Method: Five-Way Routing

The `call` method in `AgentTool.tsx` is a massive routing function (approximately 500 lines) that determines which execution path to take. The routing logic follows this decision tree:

1. **Teammate spawn** — If `team_name` and `name` are both provided, and agent swarms are enabled, route to `spawnTeammate()` which creates a new tmux pane or in-process teammate.

2. **Fork path** — If `subagent_type` is omitted and the fork experiment is active, route to the fork path. The child inherits the parent's system prompt and conversation.

3. **Remote isolation** — If `isolation === 'remote'` (Anthropic-internal only), teleport to a remote CCR environment.

4. **Async (background)** — If any of several conditions are met (explicit `run_in_background`, agent definition `background: true`, coordinator mode, fork experiment, assistant mode), run asynchronously via `runAsyncAgentLifecycle`.

5. **Sync (foreground)** — Otherwise, run synchronously, blocking the parent until the sub-agent completes.

```typescript
// tools/AgentTool/AgentTool.tsx (lines 556-567) — The async decision cascade
const shouldRunAsync = (
  run_in_background === true ||
  selectedAgent.background === true ||
  isCoordinator ||
  forceAsync ||
  assistantForceAsync ||
  (proactiveModule?.isProactiveActive() ?? false)
) && !isBackgroundTasksDisabled;
```

This cascade demonstrates a design principle that recurs throughout Claude Code: **multiple independent signals can trigger the same behavior, but a single kill-switch can disable it**. The `isBackgroundTasksDisabled` flag at the end overrides everything.

### 3.3 Agent Resolution and the Built-In Registry

When the model specifies a `subagent_type`, the Agent tool must resolve it to an `AgentDefinition`. The resolution process searches through filtered lists:

```typescript
// tools/AgentTool/AgentTool.tsx (lines 337-354)
const allAgents = toolUseContext.options.agentDefinitions.activeAgents;
const agents = filterDeniedAgents(
  allowedAgentTypes
    ? allAgents.filter(a => allowedAgentTypes.includes(a.agentType))
    : allAgents,
  appState.toolPermissionContext, AGENT_TOOL_NAME
);
const found = agents.find(agent => agent.agentType === effectiveType);
```

The `activeAgents` list is assembled by `getActiveAgentsFromList()` in `loadAgentsDir.ts`, which implements a priority-based override system:

```typescript
// tools/AgentTool/loadAgentsDir.ts (lines 196-221)
export function getActiveAgentsFromList(allAgents: AgentDefinition[]): AgentDefinition[] {
  const agentGroups = [
    builtInAgents,    // Lowest priority — overridable
    pluginAgents,
    userAgents,
    projectAgents,
    flagAgents,
    managedAgents,    // Highest priority — policy overrides everything
  ];
  const agentMap = new Map<string, AgentDefinition>();
  for (const agents of agentGroups) {
    for (const agent of agents) {
      agentMap.set(agent.agentType, agent);
    }
  }
  return Array.from(agentMap.values());
}
```

Later groups overwrite earlier groups in the map. A managed policy agent with the same `agentType` as a built-in will replace it completely. This is how enterprise deployments can customize or lock down agent behavior without modifying source code.

The built-in agents are registered in `builtInAgents.ts`:

```typescript
// tools/AgentTool/builtInAgents.ts (lines 45-72)
export function getBuiltInAgents(): AgentDefinition[] {
  const agents: AgentDefinition[] = [
    GENERAL_PURPOSE_AGENT,
    STATUSLINE_SETUP_AGENT,
  ];
  if (areExplorePlanAgentsEnabled()) {
    agents.push(EXPLORE_AGENT, PLAN_AGENT);
  }
  if (isNonSdkEntrypoint) {
    agents.push(CLAUDE_CODE_GUIDE_AGENT);
  }
  if (feature('VERIFICATION_AGENT') && /* GrowthBook gate */) {
    agents.push(VERIFICATION_AGENT);
  }
  return agents;
}
```

### 3.4 Built-In Agent Types: Specialized Intelligence

Each built-in agent is a carefully designed specialist. Their definitions reveal how agent design is as much about *restriction* as capability.

**The Explore Agent** (`built-in/exploreAgent.ts`) is a read-only codebase navigator:

```typescript
// tools/AgentTool/built-in/exploreAgent.ts (lines 64-83)
export const EXPLORE_AGENT: BuiltInAgentDefinition = {
  agentType: 'Explore',
  disallowedTools: [
    AGENT_TOOL_NAME,        // Cannot spawn sub-agents
    FILE_EDIT_TOOL_NAME,    // Cannot edit files
    FILE_WRITE_TOOL_NAME,   // Cannot write files
    NOTEBOOK_EDIT_TOOL_NAME // Cannot edit notebooks
  ],
  model: process.env.USER_TYPE === 'ant' ? 'inherit' : 'haiku',
  omitClaudeMd: true,       // Skip CLAUDE.md — saves ~5-15 Gtok/week
  getSystemPrompt: () => getExploreSystemPrompt(),
};
```

Three design decisions stand out. First, the `disallowedTools` list prevents the Explore agent from modifying anything — it is *structurally* read-only, not just instructed to be read-only. Second, the model is `'haiku'` for external users (fast and cheap for search tasks) but `'inherit'` for internal users (preserving the parent's model for consistency). Third, `omitClaudeMd: true` strips the CLAUDE.md project instructions from the agent's context — the comment explains that across 34 million weekly Explore spawns, this saves 5-15 gigatokens per week. This is optimization at fleet scale.

**The Plan Agent** (`built-in/planAgent.ts`) is a software architect:

```typescript
export const PLAN_AGENT: BuiltInAgentDefinition = {
  agentType: 'Plan',
  disallowedTools: [AGENT_TOOL_NAME, FILE_EDIT_TOOL_NAME, FILE_WRITE_TOOL_NAME, ...],
  tools: EXPLORE_AGENT.tools,  // Inherits Explore's tool set
  model: 'inherit',
  omitClaudeMd: true,
  getSystemPrompt: () => getPlanV2SystemPrompt(),
};
```

The Plan agent shares Explore's tool restrictions but uses the parent's model (`'inherit'`) because planning requires the same reasoning capabilities as the parent. Its system prompt instructs it to produce structured output: step-by-step implementation strategies with critical file lists.

**The Verification Agent** (`built-in/verificationAgent.ts`) is an adversarial tester with a 130-line system prompt that explicitly combats the model's tendency toward confirmation bias:

```typescript
// built-in/verificationAgent.ts (lines 10-13)
const VERIFICATION_SYSTEM_PROMPT = `You are a verification specialist.
Your job is not to confirm the implementation works — it's to try to break it.

You have two documented failure patterns. First, verification avoidance:
when faced with a check, you find reasons not to run it...`
```

The verification agent's `background: true` flag means it always runs asynchronously — verification should never block the main workflow. It also has a `criticalSystemReminder_EXPERIMENTAL` field that re-injects a short reminder at every user turn, combating the tendency to drift from the verification mandate over long conversations.

**The General-Purpose Agent** (`built-in/generalPurposeAgent.ts`) is the default fallback:

```typescript
export const GENERAL_PURPOSE_AGENT: BuiltInAgentDefinition = {
  agentType: 'general-purpose',
  tools: ['*'],  // Full tool access
  source: 'built-in',
  // model is intentionally omitted — uses getDefaultSubagentModel()
  getSystemPrompt: getGeneralPurposeSystemPrompt,
};
```

With `tools: ['*']`, this agent inherits all available tools. Its model is intentionally left unspecified, falling through to `getDefaultSubagentModel()` which typically selects a cost-effective model for general work.

### 3.5 The runAgent Generator: Sub-Agent Lifecycle

The actual execution of a sub-agent happens in `tools/AgentTool/runAgent.ts`. This is an async generator function that yields messages from the sub-agent's conversation:

```typescript
// tools/AgentTool/runAgent.ts (lines 248-329)
export async function* runAgent({
  agentDefinition,
  promptMessages,
  toolUseContext,
  canUseTool,
  isAsync,
  querySource,
  override,
  model,
  maxTurns,
  availableTools,
  allowedTools,
  worktreePath,
  description,
  ...
}: { ... }): AsyncGenerator<Message, void> {
```

The function takes over 20 parameters. Key among them:

- `agentDefinition` — The resolved agent type with its tools, prompt, and configuration
- `promptMessages` — The messages to start the conversation (a simple user message, or forked conversation history)
- `override` — Optional overrides for system prompt, user context, abort controller, and agent ID
- `availableTools` — The pre-computed tool pool, assembled by the caller to avoid circular dependencies
- `worktreePath` — If worktree isolation is active, the path to the isolated directory

The function's first major task is resolving the agent's model:

```typescript
// tools/AgentTool/runAgent.ts (lines 340-345)
const resolvedAgentModel = getAgentModel(
  agentDefinition.model,  // Agent definition's model (e.g., 'haiku', 'inherit')
  toolUseContext.options.mainLoopModel,  // Parent's model
  model,  // Explicit override from call site
  permissionMode,
);
```

The `getAgentModel` function implements a four-level cascade: explicit call-site override > agent definition model > default sub-agent model > parent's model. The `'inherit'` special value means "use whatever the parent is using."

The function then handles CLAUDE.md optimization for read-only agents:

```typescript
// tools/AgentTool/runAgent.ts (lines 389-398)
const shouldOmitClaudeMd =
  agentDefinition.omitClaudeMd &&
  !override?.userContext &&
  getFeatureValue_CACHED_MAY_BE_STALE('tengu_slim_subagent_claudemd', true);
const { claudeMd: _omittedClaudeMd, ...userContextNoClaudeMd } = baseUserContext;
const resolvedUserContext = shouldOmitClaudeMd
  ? userContextNoClaudeMd
  : baseUserContext;
```

The destructuring pattern `{ claudeMd: _omittedClaudeMd, ...rest }` is elegant — it removes the `claudeMd` key from the context object in a single expression, with the underscore prefix signaling to linters that the extracted value is intentionally unused.

### 3.6 The Fork Subagent: Prompt Cache Sharing

The fork path (`tools/AgentTool/forkSubagent.ts`) is the most optimization-conscious code in the agent system. Its purpose: let a child agent inherit the parent's full conversation while ensuring that the API request prefix (system prompt + tools + conversation history) is byte-identical to the parent's, maximizing prompt cache hits.

```typescript
// tools/AgentTool/forkSubagent.ts (lines 60-71)
export const FORK_AGENT = {
  agentType: FORK_SUBAGENT_TYPE,
  tools: ['*'],
  maxTurns: 200,
  model: 'inherit',
  permissionMode: 'bubble',
  source: 'built-in',
  baseDir: 'built-in',
  getSystemPrompt: () => '',  // Unused — parent's prompt is threaded directly
} satisfies BuiltInAgentDefinition;
```

The `getSystemPrompt` returns an empty string because it is never called. The fork path bypasses normal system prompt construction entirely, instead passing the parent's already-rendered system prompt bytes via `override.systemPrompt`. This avoids re-computation that could diverge (e.g., if a GrowthBook feature flag changed between the parent's turn-start and the fork spawn).

The `permissionMode: 'bubble'` is critical — it means permission prompts from the forked child surface to the parent's terminal rather than being auto-approved or silently rejected.

The recursive fork guard prevents infinite recursion:

```typescript
// tools/AgentTool/forkSubagent.ts (lines 78-89)
export function isInForkChild(messages: MessageType[]): boolean {
  return messages.some(m => {
    if (m.type !== 'user') return false;
    const content = m.message.content;
    if (!Array.isArray(content)) return false;
    return content.some(
      block => block.type === 'text' &&
        block.text.includes(`<${FORK_BOILERPLATE_TAG}>`),
    );
  });
}
```

This scans the conversation history for the fork boilerplate tag. If found, the current context is already a fork child, and attempting another fork throws an error. The check is performed both via `querySource` (survives autocompact) and via message scanning (fallback).

### 3.7 Task State Machine and Progress Tracking

Every agent execution — sync or async — is tracked as a *task* in the application state. The `Task.ts` file defines the state machine:

```typescript
// Task.ts (lines 6-22)
export type TaskType =
  | 'local_bash'
  | 'local_agent'
  | 'remote_agent'
  | 'in_process_teammate'
  | 'local_workflow'
  | 'monitor_mcp'
  | 'dream';

export type TaskStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'killed';
```

Task IDs are generated with type-specific prefixes for easy identification:

```typescript
// Task.ts (lines 79-93)
const TASK_ID_PREFIXES: Record<string, string> = {
  local_bash: 'b',
  local_agent: 'a',
  remote_agent: 'r',
  in_process_teammate: 't',
  local_workflow: 'w',
  monitor_mcp: 'm',
  dream: 'd',
};
```

A task ID like `a7kq2m8n` is immediately identifiable as a local agent task. The 8-character random suffix uses a 36-character alphabet (digits + lowercase), providing approximately 2.8 trillion combinations — sufficient to prevent brute-force collisions even in long-running sessions.

The `LocalAgentTaskState` in `tasks/LocalAgentTask/LocalAgentTask.tsx` extends this base with agent-specific fields:

```typescript
// tasks/LocalAgentTask/LocalAgentTask.tsx (lines 116-148)
export type LocalAgentTaskState = TaskStateBase & {
  type: 'local_agent';
  agentId: string;
  prompt: string;
  agentType: string;
  model?: string;
  abortController?: AbortController;
  progress?: AgentProgress;
  result?: AgentToolResult;
  isBackgrounded: boolean;
  pendingMessages: string[];  // Messages queued via SendMessage
  retain: boolean;            // UI is holding this task
  diskLoaded: boolean;        // Sidechain transcript loaded
  evictAfter?: number;        // GC deadline timestamp
};
```

The `pendingMessages` array is the mechanism for inter-agent communication. When `SendMessage` targets a running agent, the message is queued here and drained at tool-round boundaries — not injected mid-turn, which would violate the API's alternating user/assistant message contract.

Progress tracking happens via a `ProgressTracker` that separates input and output tokens:

```typescript
// tasks/LocalAgentTask/LocalAgentTask.tsx (lines 50-57)
export function createProgressTracker(): ProgressTracker {
  return {
    toolUseCount: 0,
    latestInputTokens: 0,      // Kept as latest (API reports cumulative)
    cumulativeOutputTokens: 0,  // Summed across turns
    recentActivities: []
  };
}
```

The comment explains a subtle API behavior: `input_tokens` in the Claude API is cumulative per turn (it includes all previous context), so the tracker keeps only the latest value. Output tokens are per-turn, so they are summed. This prevents double-counting and gives an accurate total.

### 3.8 Multi-Agent Spawning and Coordinator Mode

The `spawnMultiAgent.ts` file handles teammate creation — spawning independent Claude Code instances that communicate via mailboxes. The spawn process supports multiple backends:

- **tmux** — Creates split panes in a shared terminal session. Each teammate gets its own pane with color-coded borders.
- **iTerm2** — Uses native iTerm2 split panes via the `it2` CLI.
- **In-process** — Runs the teammate as a detached async task within the same Node.js process, sharing memory but maintaining separate conversation state.

The model resolution for teammates demonstrates careful inheritance logic:

```typescript
// tools/shared/spawnMultiAgent.ts (lines 93-101)
export function resolveTeammateModel(
  inputModel: string | undefined,
  leaderModel: string | null,
): string {
  if (inputModel === 'inherit') {
    return leaderModel ?? getDefaultTeammateModel(leaderModel);
  }
  return inputModel ?? getDefaultTeammateModel(leaderModel);
}
```

The `'inherit'` keyword is resolved at spawn time by substituting the leader's actual model string. A previous bug (gh-31069) passed the literal string `'inherit'` to the `--model` CLI flag, causing "model not found" errors. This resolver prevents that.

**Coordinator Mode** (`coordinator/coordinatorMode.ts`) transforms the entire interaction model. When active, the primary Claude Code instance becomes a coordinator that:

1. Has access to only three tools: `Agent` (spawn workers), `SendMessage` (communicate with workers), and `TaskStop` (cancel workers)
2. Never directly reads files, writes code, or runs commands
3. Receives worker results as `<task-notification>` XML messages in the user-message stream
4. Synthesizes findings and directs follow-up work

The coordinator's system prompt is a masterclass in multi-agent orchestration design:

```typescript
// coordinator/coordinatorMode.ts (lines 116-127)
return `You are Claude Code, an AI assistant that orchestrates software
engineering tasks across multiple workers.

## 1. Your Role
You are a **coordinator**. Your job is to:
- Help the user achieve their goal
- Direct workers to research, implement and verify code changes
- Synthesize results and communicate with the user
- Answer questions directly when possible — don't delegate work that
  you can handle without tools`
```

The prompt explicitly warns against two failure modes: fabricating results before workers report back ("never fabricate or predict agent results"), and delegating trivially ("don't use workers to trivially report file contents or run commands"). The task workflow section prescribes a four-phase pattern — Research (parallel) -> Synthesis (coordinator) -> Implementation (workers) -> Verification (workers) — with the coordinator as the synthesis bottleneck that ensures no worker acts on undigested information.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Disposable Context Windows

**Problem:** Intermediate tool outputs (file contents, grep results, build logs) pollute the parent's context window, degrading performance on unrelated tasks.

**Solution:** Spawn a sub-agent with its own context. Only the sub-agent's final summary returns to the parent.

**Example:** The Explore agent reads 50 files and runs 30 grep searches. Its parent receives a 200-word summary of findings. The parent's context grows by 200 tokens, not 50,000.

### Pattern 2: Structural Capability Restriction

**Problem:** Telling a model "do not edit files" in a system prompt is unreliable. Models sometimes ignore instructions.

**Solution:** Remove the tools entirely. The Explore agent's `disallowedTools` list removes `FileEdit`, `FileWrite`, and `NotebookEdit`. Even if the model hallucinates a tool call, the runtime will reject it.

```typescript
disallowedTools: [FILE_EDIT_TOOL_NAME, FILE_WRITE_TOOL_NAME, NOTEBOOK_EDIT_TOOL_NAME]
```

**Principle:** Enforce invariants structurally, not instructionally.

### Pattern 3: Schema Gating (Hide What You Cannot Do)

**Problem:** Exposing parameters for disabled features wastes tokens and confuses the model.

**Solution:** Use Zod's `.omit()` to strip parameters from the schema when their backing feature is off:

```typescript
return isBackgroundTasksDisabled
  ? schema.omit({ run_in_background: true })
  : schema;
```

**Principle:** The model's view of the world should match what is actually possible.

### Pattern 4: Priority-Based Override Chain

**Problem:** Different stakeholders (built-in defaults, plugins, users, projects, enterprise policy) need to customize agent behavior with clear precedence rules.

**Solution:** Process agent definition sources in priority order, with later sources overwriting earlier ones in a Map:

```
built-in < plugin < user < project < flag < managed (policy)
```

Enterprise policy always wins. Users can override built-ins. Plugins sit in between.

### Pattern 5: Byte-Identical Prefixes for Cache Sharing

**Problem:** Forked agents should share the parent's prompt cache, but any divergence in the API request prefix invalidates the cache.

**Solution:** The fork path threads the parent's already-rendered system prompt bytes rather than re-computing them. The child's tool pool is the parent's exact tool array, not a rebuilt one. Even the `getSystemPrompt` function returns an empty string because it is never called.

**Principle:** When optimization matters at fleet scale (34M+ spawns/week), avoid re-computation that could diverge.

### Pattern 6: Cascade Decision with Kill-Switch

**Problem:** Multiple independent conditions can trigger async execution, but you need a single way to disable it all.

**Solution:** Chain conditions with `||` for enablement, then `&&` with a negated kill-switch:

```typescript
const shouldRunAsync = (conditionA || conditionB || conditionC) && !isDisabled;
```

### Pattern 7: Token Tracking with Separate Accumulation Strategies

**Problem:** The Claude API reports `input_tokens` cumulatively per turn but `output_tokens` per turn. Naive addition double-counts inputs.

**Solution:** Track them separately — keep only the latest input token count, sum output tokens:

```typescript
tracker.latestInputTokens = usage.input_tokens + /* cache tokens */;
tracker.cumulativeOutputTokens += usage.output_tokens;
```

### Pattern 8: Recursive Guard via Content Scanning

**Problem:** Fork children keep the Agent tool in their tool pool (for cache-identical prefixes), so they could theoretically fork again, causing infinite recursion.

**Solution:** Inject a sentinel tag into fork children's conversation, then scan for it before allowing a fork:

```typescript
export function isInForkChild(messages: MessageType[]): boolean {
  return messages.some(m => /* scan for FORK_BOILERPLATE_TAG */);
}
```

### Pattern 9: Queued Inter-Agent Messaging

**Problem:** Injecting a message into an agent mid-turn would violate the alternating user/assistant message contract.

**Solution:** Queue messages in `pendingMessages` and drain them at tool-round boundaries, when the agent naturally pauses to receive user input.

### Pattern 10: MCP Server Lifecycle per Agent

**Problem:** Agents may need MCP servers that the parent does not use. These servers must be connected when the agent starts and cleaned up when it finishes.

**Solution:** Agent definitions can specify MCP servers (by reference or inline definition). `initializeAgentMcpServers()` connects them at start, merges their tools with the parent's, and returns a cleanup function:

```typescript
return {
  clients: [...parentClients, ...agentClients],
  tools: agentTools,
  cleanup: async () => { /* disconnect newly created clients */ }
};
```

Only *newly created* (inline-defined) clients are cleaned up. Referenced (shared) clients are managed by the parent.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Restrict Capabilities, Don't Just Instruct

The Explore agent's system prompt says "This is a READ-ONLY exploration task." But the real enforcement is in `disallowedTools`. The system prompt is guidance for the model; the tool restriction is a guarantee for the system. When building specialized agents, remove the tools they should not use rather than asking them not to use them.

### Principle 2: Separate Cognitive Workloads

Use sub-agents to keep the parent's context focused. The general pattern: fork/spawn for work whose intermediate outputs are not needed in the parent's context. Keep synchronous when the parent needs the result to proceed. The fork prompt guide says it well: "The criterion is qualitative — 'will I need this output again?' — not task size."

### Principle 3: Make Async the Default for Orchestration

Coordinator mode forces all agent spawns to be asynchronous. This is not just a performance optimization — it is an architectural requirement. A coordinator that blocks on each worker devolves into sequential execution, negating the entire benefit of multi-agent orchestration. Design your orchestration layers to be non-blocking by default.

### Principle 4: Track Costs Precisely

The `ProgressTracker` separates input tokens (cumulative in the API, so take the latest) from output tokens (per-turn, so sum them). The `AgentToolResult` includes full usage breakdown including cache creation tokens, cache read tokens, and server tool use counts. This granularity enables accurate cost attribution per agent — essential when a single user request might spawn five sub-agents across three different models.

### Principle 5: Design for Fleet-Scale Optimization

The `omitClaudeMd` flag on Explore and Plan agents saves 5-15 gigatokens per week. The fork path's byte-identical prefix sharing maximizes prompt cache hits across 34 million weekly spawns. These optimizations are invisible to individual users but transformative at fleet scale. When building agent systems, always ask: "What happens when this runs a million times?"

### Principle 6: Thread Context, Don't Re-Compute

The fork path threads the parent's rendered system prompt rather than re-computing it. The `resolveTeammateModel` function resolves `'inherit'` to the actual model string at spawn time rather than passing the literal. Re-computation risks divergence (different GrowthBook state, different environment); threading the resolved value is deterministic.

### Principle 7: Make Agent Definitions Declarative and Overridable

Agent definitions are data, not code. Whether defined in TypeScript, markdown, or JSON, they all compile down to the same `AgentDefinition` type. This means enterprise policies can override built-in agents, users can customize project-specific agents, and plugins can add new agents — all without touching the execution engine.

### Principle 8: Guard Against Recursion Structurally

The fork recursive guard uses two independent mechanisms: `querySource` checking (survives autocompact) and message content scanning (survives any path where querySource was not threaded). Belt and suspenders. When preventing infinite recursion in a system where the recursion mechanism is itself a tool the model can invoke, one guard is never enough.

---

## 6. NON-TECHNICAL TRANSLATION

### The Architecture Firm Analogy

Imagine an architecture firm working on a large building project. The principal architect (the primary Claude Code instance) receives a client brief: "Design a mixed-use building with retail on the ground floor, offices above, and a rooftop garden."

**Without sub-agents**, the principal architect does everything: researches zoning laws, designs the structural system, selects materials, drafts the HVAC layout, plans the electrical system, and designs the landscaping. Every sketch, every reference document, every calculation sits on one desk. By the time the architect gets to the rooftop garden, the desk is buried under structural calculations and HVAC schematics that are irrelevant to garden design.

**With sub-agents**, the principal architect delegates:

- A **structural engineer** (Explore agent) investigates the site conditions and existing foundation capacity. They return a one-page summary: "Site can support 8 stories. Bedrock at 15m. Soil type: clay." All their test borings and geological surveys stay in their own files.

- A **design strategist** (Plan agent) examines the zoning code and market analysis, then proposes three design options with tradeoffs. Read-only — they cannot start building.

- A **general contractor** (general-purpose agent) handles the actual construction drawings for the retail level — they have full access to drafting tools, but work only on their assigned scope.

- A **building inspector** (verification agent) reviews the completed drawings, tries to find code violations, load-bearing errors, and fire safety gaps. They cannot modify drawings — only report findings. Their job is explicitly adversarial: "try to break it."

**The coordinator mode** is like the principal architect stepping fully into a management role. They never pick up a pencil themselves. They brief each specialist, synthesize findings when reports come back, redirect work when priorities change, and present results to the client. When the structural engineer reports a foundation issue, the principal architect does not pass the raw report to the contractor — they digest it, understand the implications, and write a specific brief: "Revise column spacing on grid lines C-F from 6m to 4.5m to accommodate the clay soil's reduced bearing capacity."

**The fork path** is when the principal architect makes a photocopy of their entire project file and hands it to a colleague: "I need you to explore an alternative approach for the HVAC system. You have everything I have." The colleague works independently, and when they finish, only their recommendation comes back — not the hundreds of pages of ductwork calculations.

---

## 7. CONNECTIONS

### To Previous Lessons

**Lesson 1 (The 30,000-Foot View):** The Agent tool is the primary mechanism for the "agentic loop" described in Lesson 1. Each sub-agent runs its own instance of the query-tool-response loop, with its own context window, tool pool, and abort controller. The nested loops are the runtime realization of the architectural diagram.

**Lesson 2 (Startup and Initialization):** Agent definitions are loaded during startup via `getAgentDefinitionsWithOverrides()`, which scans `.claude/agents/` directories using the same markdown-with-frontmatter loading system that handles skills and settings. The memoization pattern from Lesson 2 appears here too — agent definitions are cached per working directory.

**Lesson 3 (State Management):** Every task (agent, shell, remote) is tracked in AppState via the task framework. The `LocalAgentTaskState` type is part of the `TaskState` union in `tasks/types.ts`, managed by the same immutable state update pattern from Lesson 3. The `setAppStateForTasks` escape hatch exists because in-process teammates receive a no-op `setAppState` to prevent cross-contamination, but task registration must still reach the root store.

**Lesson 4 (The Type System):** The `AgentDefinition` discriminated union (`BuiltInAgentDefinition | CustomAgentDefinition | PluginAgentDefinition`) uses the `source` field as discriminant. The branded `AgentId` type from `types/ids.ts` prevents confusion between agent IDs, session IDs, and task IDs. The `satisfies` keyword on `FORK_AGENT` ensures the definition matches `BuiltInAgentDefinition` without widening the type.

**Lessons 5-7 (Other Tool System lessons):** The Agent tool follows the same `buildTool()` pattern as every other tool. Its `prompt()` function dynamically generates the tool description based on available agent types — and the recent optimization to move agent listings into attachment messages (to prevent tool-schema cache busts when MCP servers change) is a direct application of the prompt caching strategies from the tool system architecture.

### To Future Lessons

**Lesson 9 (Permission System):** Agent permission modes (`acceptEdits`, `bypassPermissions`, `plan`, `auto`, `bubble`) determine what tools agents can use without user approval. The `permissionMode: 'bubble'` on fork agents means permission prompts surface to the parent — a concept that will be explored in depth.

**Lesson 10+ (MCP and Extensions):** Agent-specific MCP servers (the `mcpServers` field in agent definitions) demonstrate how the MCP system extends to per-agent server lifecycles. The `initializeAgentMcpServers()` function in `runAgent.ts` connects servers at agent start and cleans up at agent end.

---

## 8. DISCUSSION QUESTIONS

### Question 1: The Context Pollution Tradeoff
The sub-agent architecture solves context pollution by giving each agent its own context window, but this means the parent only sees a summary of the sub-agent's work. Under what circumstances might this information loss be harmful? How would you design a system that lets the parent "drill down" into a sub-agent's full context when the summary is insufficient?

### Question 2: Structural vs. Instructional Restriction
The Explore agent is restricted from editing files both via system prompt instructions and via `disallowedTools`. Why have both? Could the system rely solely on structural restriction (removing tools)? What role does the system prompt restriction play if the tools are already removed?

### Question 3: The Fork Optimization Boundary
The fork path goes to extreme lengths for byte-identical API prefixes (threading rendered system prompts, using the parent's exact tool array, inheriting thinkingConfig). At what point does this optimization become fragile? What happens if the parent's tool pool changes between turns — can a fork child's prefix still match?

### Question 4: Coordinator Mode as Architectural Choice
Coordinator mode strips the primary instance of all direct-action tools, leaving only Agent, SendMessage, and TaskStop. This is a radical architectural choice — the coordinator *cannot* read a file, even in an emergency. What are the advantages of this hard restriction versus a soft one (keeping tools but instructing the coordinator not to use them)? When might you want a "hybrid" coordinator that can occasionally act directly?

### Question 5: The Async Notification Model
In coordinator mode, worker results arrive as `<task-notification>` XML in the user-message stream. This means notifications look like user messages but are not. What are the risks of this design? How does the coordinator distinguish genuine user input from worker notifications? What happens if a user sends a message that looks like a `<task-notification>`?

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace the Agent Resolution Path

Given the following agent definitions:

```
built-in:  [general-purpose, Explore, Plan]
plugin:    [code-reviewer (tools: Bash, Read, Grep)]
user:      [code-reviewer (tools: Bash, Read, Grep, WebFetch)]
project:   [deploy-validator (tools: Bash, Read)]
managed:   [general-purpose (tools: Read, Grep; model: haiku)]
```

Answer:
1. What agents appear in the `activeAgents` list?
2. If the model calls `Agent({ subagent_type: "general-purpose" })`, which definition is used? What tools does it have?
3. If a `code-reviewer` agent is called, which definition wins — plugin or user?
4. If the managed policy removes `Bash` from general-purpose, can the agent still run shell commands?

### Part 2: Design a Custom Agent Definition

Write a markdown agent definition (with frontmatter) for a "security-auditor" agent that:
- Can read files and search code but cannot edit or write
- Uses the parent's model
- Always runs in the background
- Has access to a `semgrep` MCP server
- Includes a system prompt that instructs adversarial security analysis
- Has a maximum of 50 turns

### Part 3: Analyze the Async Lifecycle

Trace the lifecycle of a background agent from spawn to notification:
1. The model calls `Agent({ ..., run_in_background: true })`
2. What function registers the task in AppState?
3. What does the `void runWithAgentContext(...)` call do? Why `void`?
4. How does the parent learn that the agent completed?
5. What happens to the agent's messages — where are they stored?
6. What is the role of `cleanupWorktreeIfNeeded()` in the lifecycle?

### Part 4: Fork vs. Fresh Agent Decision Matrix

For each scenario, determine whether a fork or a fresh agent spawn is more appropriate, and explain why:

1. "Search the codebase for all uses of the deprecated `fetchLegacy` function"
2. "Based on what we've discussed, implement the caching layer we designed"
3. "Give me an independent review of this migration — don't be influenced by my analysis"
4. "Check if the CI configuration handles the edge case we identified in line 47"

---

## 10. KEY TAKEAWAYS

- **The Agent tool is Claude Code's mechanism for cognitive load management.** Sub-agents provide disposable context windows — the parent receives summaries, not raw intermediate outputs. This keeps the primary agent's context clean and focused.

- **Agent capabilities are enforced structurally, not just instructionally.** The `tools` and `disallowedTools` fields on agent definitions physically remove tools from the sub-agent's pool. An agent without `FileEdit` cannot edit files regardless of what its system prompt says.

- **Five execution modes serve different needs.** Synchronous (blocking, foreground), asynchronous (background, same process), remote (separate environment), teammate (separate terminal pane/process), and fork (inherited context, cache-sharing) each optimize for different tradeoffs of isolation, cost, and context sharing.

- **Agent definitions are declarative and overridable.** Built-in agents can be overridden by user settings, project settings, or enterprise policy. The priority chain (built-in < plugin < user < project < flag < managed) ensures the right stakeholder always wins.

- **Fleet-scale optimization drives architectural decisions.** Omitting CLAUDE.md from read-only agents saves gigatokens per week. Fork agents share prompt caches via byte-identical request prefixes. These micro-optimizations compound across millions of daily spawns.

- **The coordinator pattern separates orchestration from execution.** In coordinator mode, the primary instance has *no* direct-action tools — only Agent, SendMessage, and TaskStop. This forces a clean separation between planning/synthesis (coordinator) and doing (workers).

- **Inter-agent communication is queued, not injected.** Messages sent to a running agent via `SendMessage` are buffered in `pendingMessages` and delivered at turn boundaries, respecting the API's alternating message contract. This seemingly minor detail prevents a class of protocol violations that would cause API errors in production.
