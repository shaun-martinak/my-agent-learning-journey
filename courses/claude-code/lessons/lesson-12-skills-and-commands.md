# Lesson 12: Skills & Commands — Extending the AI's Knowledge

**Module III: The Query Engine & LLM Orchestration**
**Core Question:** How do you build an extensible system where new capabilities can be added without modifying core code?

---

## 1. OPENING HOOK

Every successful developer tool eventually confronts the same existential question: how do users add new capabilities without forking the codebase? Vim has its plugin scripts. VS Code has its extension marketplace. Emacs has `load-path`. The answer to this question determines whether a tool remains a fixed artifact or becomes a living ecosystem. For an AI programming harness like Claude Code, the stakes are even higher, because extensibility operates on two planes simultaneously: the *user* needs to invoke new commands, and the *model* needs to discover and use new capabilities. A `/clear` command that resets the conversation is fundamentally different from a `/commit` skill that injects a structured prompt into the LLM's context window. Both are "slash commands" from the user's perspective, but their execution paths diverge completely.

Claude Code's answer is a layered extensibility architecture comprising three interlocking systems: **commands** (hardcoded TypeScript modules that implement the 60+ built-in slash commands), **skills** (markdown files with YAML frontmatter that teach the model new behaviors), and **plugins** (marketplace-distributed packages that bundle skills, hooks, and MCP servers into installable units). These three layers share a unified type system — every command, whether it is a compiled TypeScript module or a markdown file discovered on disk, resolves to the same `Command` union type — but they differ in where they live, how they load, what they can do, and who can create them.

What makes this architecture remarkable is its refusal to privilege any single extension mechanism. A bundled skill compiled into the binary has the same type signature as a markdown file a user created five minutes ago in `~/.claude/skills/`. A plugin from a marketplace goes through the same `SkillTool` execution path as a project-local SKILL.md. The command registry does not care about provenance; it cares about interface conformance. This lesson dissects how that uniformity is achieved — and the subtle engineering required to make it performant, secure, and discoverable.

---

## 2. CONCEPTUAL FOUNDATION

### The Two Audiences for Extensibility

Traditional developer tools have one audience for their extension system: the human user. When you install a VS Code extension, you are the one who clicks the button, configures the settings, and invokes the commands. But in an AI programming harness, there is a second audience: the language model itself. The model needs to know what skills are available, what each skill does, and when to invoke them. This dual-audience requirement shapes every design decision in the command and skill architecture. Commands that the model should never invoke (like `/clear` or `/help`) must be structurally distinguished from skills that the model *should* invoke (like `/commit` or `/review-pr`). The type system enforces this distinction.

### The Three Command Types

Claude Code defines exactly three types of commands, captured by the `Command` union type:

1. **PromptCommand** (`type: 'prompt'`): A command whose execution consists of injecting structured content into the model's context window. The `/commit` command, for example, generates a prompt containing `git status`, `git diff HEAD`, and instructions for writing a commit message. The model then processes this prompt and decides what tool calls to make. Prompt commands are the bridge between user intent and model behavior — they are the primary mechanism by which skills teach the model new capabilities.

2. **LocalCommand** (`type: 'local'`): A command that runs TypeScript code without involving the model at all. The `/clear` command resets the conversation history. The `/compact` command summarizes and truncates the context window. These commands execute a `call()` function and return a `LocalCommandResult` — either text, a compaction result, or a skip signal. They never touch the LLM API.

3. **LocalJSXCommand** (`type: 'local-jsx'`): A command that renders an interactive terminal UI using Ink (React for the terminal). The `/help` command renders a scrollable help screen. The `/config` command presents a settings editor. These commands return a `React.ReactNode` and receive an `onDone` callback that signals when the user dismisses the UI. They are the most complex command type because they must manage both rendering lifecycle and user interaction.

### The Discovery Hierarchy

Skills can originate from five distinct sources, loaded in a specific priority order:

1. **Bundled skills**: Compiled directly into the CLI binary via `registerBundledSkill()`. Zero filesystem I/O. Available to all users, always.
2. **Built-in plugin skills**: Shipped with the CLI but toggleable by users via the `/plugin` UI. A middle ground between bundled (always on) and marketplace (user-installed).
3. **Managed skills**: Policy-enforced skills from a managed settings path. Intended for enterprise deployments where administrators control what skills are available.
4. **User skills**: Markdown files in `~/.claude/skills/`. Personal customizations that follow the user across projects.
5. **Project skills**: Markdown files in `.claude/skills/` within the project directory. Shared with the team via version control.
6. **Plugin skills**: Distributed through marketplaces and installed via the plugin system.
7. **Dynamic skills**: Discovered at runtime when the model touches files in subdirectories that contain `.claude/skills/` directories.

This hierarchy ensures that managed policy can override user preferences, user preferences can override project defaults, and all of them can be augmented by plugins and runtime discovery.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 The Command Type System: Three Shapes, One Union

The foundation of the entire extensibility system is the type definitions in `types/command.ts`. The `Command` type is a discriminated union over three shapes, all sharing a `CommandBase`:

```typescript
// types/command.ts (lines 175-206)
export type CommandBase = {
  availability?: CommandAvailability[]
  description: string
  hasUserSpecifiedDescription?: boolean
  isEnabled?: () => boolean
  isHidden?: boolean
  name: string
  aliases?: string[]
  whenToUse?: string
  version?: string
  disableModelInvocation?: boolean
  userInvocable?: boolean
  loadedFrom?: 'commands_DEPRECATED' | 'skills' | 'plugin'
              | 'managed' | 'bundled' | 'mcp'
  kind?: 'workflow'
  immediate?: boolean
  isSensitive?: boolean
  userFacingName?: () => string
}

export type Command = CommandBase &
  (PromptCommand | LocalCommand | LocalJSXCommand)
```

The `CommandBase` carries metadata that is common across all command types: name, description, aliases, visibility flags, and provenance tracking (`loadedFrom`, `source`). Notice the `disableModelInvocation` flag — this is the structural boundary between commands the model can use (skills) and commands reserved for the human user (local commands). The `whenToUse` field is particularly interesting: it provides natural-language guidance to the model about when a skill is appropriate, and it appears in the skill listing that the model sees in its system prompt.

The three specialized types each define their execution interface:

```typescript
// types/command.ts — PromptCommand (lines 25-57)
export type PromptCommand = {
  type: 'prompt'
  progressMessage: string
  contentLength: number
  allowedTools?: string[]
  model?: string
  source: SettingSource | 'builtin' | 'mcp' | 'plugin' | 'bundled'
  hooks?: HooksSettings
  skillRoot?: string
  context?: 'inline' | 'fork'
  agent?: string
  effort?: EffortValue
  paths?: string[]
  getPromptForCommand(
    args: string,
    context: ToolUseContext,
  ): Promise<ContentBlockParam[]>
}

// types/command.ts — LocalCommand (lines 74-78)
type LocalCommand = {
  type: 'local'
  supportsNonInteractive: boolean
  load: () => Promise<LocalCommandModule>
}

// types/command.ts — LocalJSXCommand (lines 144-152)
type LocalJSXCommand = {
  type: 'local-jsx'
  load: () => Promise<LocalJSXCommandModule>
}
```

The key insight is that `PromptCommand` carries its execution logic in `getPromptForCommand()` — a function that produces content blocks to inject into the conversation. `LocalCommand` and `LocalJSXCommand` both use a `load()` function that returns a module with a `call()` method. This lazy-loading pattern means that the implementation code for a command is never imported until the command is actually invoked. The `/clear` command's metadata (name, description, aliases) loads at startup; its actual clearing logic loads only when someone types `/clear`.

### 3.2 The Command Registry: Memoized, Feature-Gated, Layered

The command registry in `commands.ts` is where all command sources converge. It begins with 90+ static imports — one for each built-in command module:

```typescript
// commands.ts (lines 1-16, abbreviated)
import addDir from './commands/add-dir/index.js'
import clear from './commands/clear/index.js'
import commit from './commands/commit.js'
import compact from './commands/compact/index.js'
import help from './commands/help/index.js'
// ... 80+ more imports
```

But not all commands are unconditionally available. Feature-gated commands use `require()` guarded by `feature()` checks from Bun's dead-code elimination system:

```typescript
// commands.ts (lines 62-107)
const proactive =
  feature('PROACTIVE') || feature('KAIROS')
    ? require('./commands/proactive.js').default
    : null
const voiceCommand = feature('VOICE_MODE')
  ? require('./commands/voice/index.js').default
  : null
const forkCmd = feature('FORK_SUBAGENT')
  ? require('./commands/fork/index.js').default
    : null
```

This is a critical performance optimization. Bun's bundler evaluates `feature()` at build time and eliminates the entire `require()` branch for disabled features. A build without `VOICE_MODE` will not even include the voice command's code in the binary. The pattern uses `require()` (CommonJS) rather than `import()` (ESM dynamic import) because Bun's dead-code eliminator can only statically analyze conditional `require()` calls.

The `COMMANDS` function itself is memoized — it creates the array once and returns the same reference on subsequent calls:

```typescript
// commands.ts (lines 258-346, abbreviated)
const COMMANDS = memoize((): Command[] => [
  addDir,
  advisor,
  agents,
  branch,
  clear,
  compact,
  help,
  // ... 60+ commands
  ...(proactive ? [proactive] : []),
  ...(voiceCommand ? [voiceCommand] : []),
  ...(forkCmd ? [forkCmd] : []),
  ...(process.env.USER_TYPE === 'ant' && !process.env.IS_DEMO
    ? INTERNAL_ONLY_COMMANDS
    : []),
])
```

The spread-with-conditional pattern (`...(x ? [x] : [])`) is used throughout to conditionally include feature-gated commands. Internal-only commands (commit, issue, share, etc.) are segregated into `INTERNAL_ONLY_COMMANDS` and only included for Anthropic employees.

### 3.3 The Loading Pipeline: From Disk to Registry

The `getCommands()` function is the single entry point that callers use to get the full command list. It orchestrates loading from all sources:

```typescript
// commands.ts (lines 449-469)
const loadAllCommands = memoize(async (cwd: string): Promise<Command[]> => {
  const [
    { skillDirCommands, pluginSkills, bundledSkills, builtinPluginSkills },
    pluginCommands,
    workflowCommands,
  ] = await Promise.all([
    getSkills(cwd),
    getPluginCommands(),
    getWorkflowCommands ? getWorkflowCommands(cwd) : Promise.resolve([]),
  ])

  return [
    ...bundledSkills,
    ...builtinPluginSkills,
    ...skillDirCommands,
    ...workflowCommands,
    ...pluginCommands,
    ...pluginSkills,
    ...COMMANDS(),
  ]
})
```

Three things are happening here. First, `Promise.all` runs all loading in parallel — skill directory scanning, plugin loading, and workflow discovery are independent I/O operations. Second, the ordering is deliberate: bundled skills come first, then user/project skills, then plugins, then built-in commands. This ordering matters for name resolution: if a bundled skill and a user skill have the same name, the bundled one wins because `findCommand()` returns the first match. Third, the result is memoized by `cwd` — the expensive disk I/O happens only once per working directory.

But memoization creates a problem: what happens when skills change during a session? The answer is the cache invalidation system:

```typescript
// commands.ts (lines 534-539)
export function clearCommandsCache(): void {
  clearCommandMemoizationCaches()
  clearPluginCommandCache()
  clearPluginSkillsCache()
  clearSkillCaches()
}
```

This function is called by `/reload-plugins`, by the dynamic skill discovery system, and by the plugin installation manager. It clears every layer of memoization, forcing the next `getCommands()` call to re-scan the filesystem.

### 3.4 A PromptCommand in Action: `/commit`

The `/commit` command is the canonical example of a PromptCommand. It is defined entirely in a single file:

```typescript
// commands/commit.ts (lines 57-92)
const command = {
  type: 'prompt',
  name: 'commit',
  description: 'Create a git commit',
  allowedTools: [
    'Bash(git add:*)',
    'Bash(git status:*)',
    'Bash(git commit:*)',
  ],
  contentLength: 0,
  progressMessage: 'creating commit',
  source: 'builtin',
  async getPromptForCommand(_args, context) {
    const promptContent = getPromptContent()
    const finalContent = await executeShellCommandsInPrompt(
      promptContent,
      { ...context, /* tool permission override */ },
      '/commit',
    )
    return [{ type: 'text', text: finalContent }]
  },
} satisfies Command
```

The `getPromptContent()` function constructs a detailed prompt that includes inline shell commands (prefixed with `!`):

```
## Context
- Current git status: !`git status`
- Current git diff (staged and unstaged changes): !`git diff HEAD`
- Current branch: !`git branch --show-current`
- Recent commits: !`git log --oneline -10`
```

The `!` backtick syntax is a skill-specific feature: `executeShellCommandsInPrompt()` finds these markers and executes the shell commands, replacing them with their output *before* the prompt reaches the model. This means the model sees the actual git status, not the shell command. The `allowedTools` array restricts the model to only git operations — it cannot `Read` files or run arbitrary bash commands during a commit operation.

### 3.5 A LocalCommand in Action: `/clear`

The `/clear` command demonstrates the lazy-loading pattern for local commands:

```typescript
// commands/clear/index.ts (lines 10-19)
const clear = {
  type: 'local',
  name: 'clear',
  description: 'Clear conversation history and free up context',
  aliases: ['reset', 'new'],
  supportsNonInteractive: false,
  load: () => import('./clear.js'),
} satisfies Command
```

The `index.ts` file contains only metadata — name, description, aliases. The actual implementation is in `clear.ts`, loaded lazily via `import()`:

```typescript
// commands/clear/clear.ts
export const call: LocalCommandCall = async (_, context) => {
  await clearConversation(context)
  return { type: 'text', value: '' }
}
```

This separation is not incidental. During startup, Claude Code imports every command's `index.ts` to build the command registry. If the implementation code (which may import heavy dependencies) were in the same file, startup time would increase dramatically. The lazy `load()` pattern ensures that only the metadata loads eagerly; the implementation loads on demand.

### 3.6 Skill Discovery: From Markdown to Command

The skill discovery system in `loadSkillsDir.ts` is the most complex loading path. It must scan multiple directories, parse YAML frontmatter, deduplicate across symlinks, handle legacy formats, and manage conditional activation. The entry point is `getSkillDirCommands()`:

```typescript
// skills/loadSkillsDir.ts (lines 638-804, abbreviated)
export const getSkillDirCommands = memoize(
  async (cwd: string): Promise<Command[]> => {
    const userSkillsDir = join(getClaudeConfigHomeDir(), 'skills')
    const managedSkillsDir = join(getManagedFilePath(), '.claude', 'skills')
    const projectSkillsDirs = getProjectDirsUpToHome('skills', cwd)

    const [
      managedSkills,
      userSkills,
      projectSkillsNested,
      additionalSkillsNested,
      legacyCommands,
    ] = await Promise.all([
      loadSkillsFromSkillsDir(managedSkillsDir, 'policySettings'),
      loadSkillsFromSkillsDir(userSkillsDir, 'userSettings'),
      Promise.all(projectSkillsDirs.map(dir =>
        loadSkillsFromSkillsDir(dir, 'projectSettings')
      )),
      Promise.all(additionalDirs.map(dir =>
        loadSkillsFromSkillsDir(join(dir, '.claude', 'skills'), 'projectSettings')
      )),
      loadSkillsFromCommandsDir(cwd),
    ])

    // Deduplicate by resolved path (handles symlinks)
    // ...returns unconditionalSkills
  },
)
```

The skill directory loader expects a specific structure: `skill-name/SKILL.md`. Each `SKILL.md` file is parsed for YAML frontmatter containing metadata:

```yaml
---
description: Review code for common issues
when_to_use: When the user asks for a code review
allowed-tools:
  - Read
  - Grep
  - Glob
model: sonnet
context: fork
argument-hint: <file or directory to review>
paths:
  - "src/**/*.ts"
---

You are a code reviewer. Analyze the provided code for...
```

The `parseSkillFrontmatterFields()` function extracts all these fields, and `createSkillCommand()` transforms them into a `Command` object with a `getPromptForCommand()` function that handles argument substitution (`$ARGUMENTS`, named `$1`, `$2` placeholders), base directory injection, `${CLAUDE_SKILL_DIR}` variable replacement, and inline shell command execution.

The deduplication logic is worth noting: it uses `realpath()` to resolve symlinks and detect when the same physical file is accessible through multiple paths (e.g., when overlapping parent directories both contain `skills/` subdirectories).

### 3.7 Bundled Skills: Compiled Into the Binary

Bundled skills occupy a unique position — they are skills (markdown-like prompt generators), but they ship as compiled TypeScript inside the binary:

```typescript
// skills/bundledSkills.ts (lines 53-100)
export function registerBundledSkill(definition: BundledSkillDefinition): void {
  const { files } = definition

  let skillRoot: string | undefined
  let getPromptForCommand = definition.getPromptForCommand

  if (files && Object.keys(files).length > 0) {
    skillRoot = getBundledSkillExtractDir(definition.name)
    let extractionPromise: Promise<string | null> | undefined
    const inner = definition.getPromptForCommand
    getPromptForCommand = async (args, ctx) => {
      extractionPromise ??= extractBundledSkillFiles(definition.name, files)
      const extractedDir = await extractionPromise
      const blocks = await inner(args, ctx)
      if (extractedDir === null) return blocks
      return prependBaseDir(blocks, extractedDir)
    }
  }

  const command: Command = {
    type: 'prompt',
    name: definition.name,
    description: definition.description,
    source: 'bundled',
    loadedFrom: 'bundled',
    // ... full Command shape
    getPromptForCommand,
  }
  bundledSkills.push(command)
}
```

Bundled skills can carry *reference files* — schemas, templates, or other data that the model might need to `Read` or `Grep` during skill execution. These files are embedded as string literals in the compiled code and extracted to a temporary directory on first invocation. The extraction uses memoized promises (`extractionPromise ??= ...`) to ensure that concurrent invocations wait on the same extraction rather than racing. The file writing uses `O_NOFOLLOW | O_EXCL` flags to prevent symlink-based attacks on the extraction directory — defense in depth against a theoretical attacker who preemptively creates symlinks in the temp directory.

### 3.8 The SkillTool: Where Model Meets Skills

The `SkillTool` in `tools/SkillTool/SkillTool.ts` is the bridge between the model and the skill system. It is a first-class tool (like `Read`, `Bash`, or `Edit`) that the model invokes when it wants to execute a skill:

```typescript
// tools/SkillTool/SkillTool.ts (lines 291-298)
export const inputSchema = lazySchema(() =>
  z.object({
    skill: z.string().describe(
      'The skill name. E.g., "commit", "review-pr", or "pdf"'
    ),
    args: z.string().optional().describe('Optional arguments for the skill'),
  }),
)
```

The tool's execution flow has three paths:

1. **Inline execution** (default): The skill's `getPromptForCommand()` generates content blocks that are injected into the current conversation as user messages. The model then processes these messages and responds. The tool returns the command name and any allowed tools or model overrides, which are applied via a `contextModifier` that wraps `getAppState()` to inject tool permissions and model changes.

2. **Forked execution** (`context: 'fork'`): The skill runs in a sub-agent with its own context window. The `executeForkedSkill()` function uses the `runAgent()` infrastructure from the Agent tool (Lesson 8), creating an isolated agent that processes the skill prompt independently and returns its result text.

3. **Remote execution** (experimental): Canonical skills fetched from cloud storage (GCS/AKI), cached locally, and injected as user messages. This path supports a skill marketplace where curated skills are loaded on demand.

The permission system for skills is sophisticated. The `checkPermissions()` method first checks deny rules (user-configured blocks), then allow rules, then determines whether the skill has "safe properties" (no hooks, no allowed-tools overrides) and can be auto-allowed:

```typescript
// tools/SkillTool/SkillTool.ts (lines 910-933)
function skillHasOnlySafeProperties(command: Command): boolean {
  for (const key of Object.keys(command)) {
    if (SAFE_SKILL_PROPERTIES.has(key)) continue
    const value = (command as Record<string, unknown>)[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value) && value.length === 0) continue
    return false
  }
  return true
}
```

This is a *default-deny* security posture: any new property added to `PromptCommand` in the future will automatically require user permission until it is explicitly reviewed and added to `SAFE_SKILL_PROPERTIES`. The system fails closed.

### 3.9 The Skill Listing: Budget-Constrained Discovery

The model needs to know what skills are available, but listing every skill's full description would consume too much of the context window. The `prompt.ts` file implements a budget-constrained listing system:

```typescript
// tools/SkillTool/prompt.ts (lines 21-23)
export const SKILL_BUDGET_CONTEXT_PERCENT = 0.01
export const CHARS_PER_TOKEN = 4
export const DEFAULT_CHAR_BUDGET = 8_000 // 1% of 200k * 4
```

Skills get 1% of the context window. When the full listing exceeds this budget, the system progressively degrades: first it truncates non-bundled descriptions while preserving bundled skill descriptions in full, then falls back to name-only listings for non-bundled skills. Bundled skills are never truncated because they are core capabilities:

```typescript
// tools/SkillTool/prompt.ts (lines 92-141, abbreviated)
// Partition into bundled (never truncated) and rest
const bundledIndices = new Set<number>()
for (let i = 0; i < commands.length; i++) {
  if (cmd.type === 'prompt' && cmd.source === 'bundled') {
    bundledIndices.add(i)
  }
}
// Compute space used by bundled skills (always preserved)
const bundledChars = fullEntries.reduce(
  (sum, e, i) => bundledIndices.has(i) ? sum + stringWidth(e.full) + 1 : sum,
  0,
)
const remainingBudget = budget - bundledChars
```

### 3.10 The Plugin System: Marketplace-Driven Extensibility

Plugins are the most complex extension mechanism. The `builtinPlugins.ts` file manages built-in plugins that ship with the CLI but can be toggled by users:

```typescript
// plugins/builtinPlugins.ts (lines 57-102, abbreviated)
export function getBuiltinPlugins(): {
  enabled: LoadedPlugin[]
  disabled: LoadedPlugin[]
} {
  const settings = getSettings_DEPRECATED()
  for (const [name, definition] of BUILTIN_PLUGINS) {
    if (definition.isAvailable && !definition.isAvailable()) continue
    const pluginId = `${name}@${BUILTIN_MARKETPLACE_NAME}`
    const userSetting = settings?.enabledPlugins?.[pluginId]
    const isEnabled = userSetting !== undefined
      ? userSetting === true
      : (definition.defaultEnabled ?? true)
    // ... build LoadedPlugin
  }
}
```

The `PluginInstallationManager` handles marketplace plugins — packages distributed through git repositories. Background installation runs after startup without blocking the user:

```typescript
// services/plugins/PluginInstallationManager.ts (lines 60-184, abbreviated)
export async function performBackgroundPluginInstallations(
  setAppState: SetAppState,
): Promise<void> {
  const declared = getDeclaredMarketplaces()
  const materialized = await loadKnownMarketplacesConfig()
  const diff = diffMarketplaces(declared, materialized)

  const result = await reconcileMarketplaces({
    onProgress: event => {
      updateMarketplaceStatus(setAppState, event.name, event.type)
    },
  })

  if (result.installed.length > 0) {
    // New installs: auto-refresh plugins
    await refreshActivePlugins(setAppState)
  } else if (result.updated.length > 0) {
    // Updates: notify user to /reload-plugins
    setAppState(prev => ({
      ...prev,
      plugins: { ...prev.plugins, needsRefresh: true },
    }))
  }
}
```

The reconciliation logic compares what plugins are *declared* (in settings) against what is *materialized* (actually installed on disk). Missing plugins are cloned, changed plugins are updated, and the UI reflects installation progress through AppState updates.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Discriminated Union with Shared Base
The `Command` type uses TypeScript's discriminated union pattern (`type: 'prompt' | 'local' | 'local-jsx'`) over a shared `CommandBase`. This enables exhaustive type checking in switch statements while keeping common fields (name, description, aliases) shared. The pattern appears throughout Claude Code's type system (Lesson 4) but is most consequential here because the three command types have radically different execution semantics.

### Pattern 2: Lazy Module Loading
Both `LocalCommand` and `LocalJSXCommand` use a `load()` function that returns a dynamic `import()`. The command metadata (name, description) is available immediately at registry time; the implementation loads on first invocation. This pattern reduces startup time by deferring heavy dependency resolution. The `/compact` command, for instance, imports 15+ modules including the entire compaction service — none of that loads until someone types `/compact`.

### Pattern 3: Feature-Gated Dead Code Elimination
The `feature('FLAG') ? require('./module.js') : null` pattern works with Bun's bundler to physically remove unreachable code from the binary. This is not just `if (false)` optimization — the entire module tree behind the `require()` is pruned from the output. Commands like `/voice`, `/fork`, and `/bridge` exist only in builds where their features are enabled.

### Pattern 4: Memoize-Then-Filter
The `loadAllCommands()` function is memoized (expensive I/O runs once), but `getCommands()` applies `meetsAvailabilityRequirement()` and `isCommandEnabled()` on every call. This separates the expensive operation (loading) from the cheap operation (filtering) and ensures that auth-state changes (e.g., after `/login`) take effect immediately without cache invalidation.

### Pattern 5: Markdown-as-Code
Skills blur the line between documentation and code. A SKILL.md file is simultaneously a human-readable document and an executable specification. The frontmatter is configuration; the body is a prompt. Inline shell commands (`!` backtick syntax) are executed during loading. Variable substitution (`$ARGUMENTS`, `${CLAUDE_SKILL_DIR}`) parameterizes the prompt. This pattern means that writing a skill requires no programming knowledge — just markdown and YAML.

### Pattern 6: Progressive Degradation Under Constraint
The skill listing system does not fail when the context budget is exceeded. Instead, it progressively degrades: full descriptions first, then truncated descriptions, then name-only listings for non-bundled skills. Bundled skills are always preserved at full quality because they represent core capabilities. This guarantees that the model always knows what skills exist, even if it has less detail about third-party ones.

### Pattern 7: Provenance-Blind Execution
The `SkillTool.call()` method does not branch on where a command came from. Whether the command was bundled, loaded from a user's `~/.claude/skills/`, discovered dynamically from a subdirectory, or loaded from a marketplace plugin, the execution path is identical: look up the command, check permissions, call `getPromptForCommand()`, inject the result. The provenance metadata (`source`, `loadedFrom`) is used only for analytics, permission decisions, and UI display — never for execution logic.

### Pattern 8: Extraction-on-Demand with Memoized Promises
Bundled skills with reference files use `extractionPromise ??= extractBundledSkillFiles(...)` to ensure extraction happens exactly once, even under concurrent invocations. The memoization is on the *promise*, not the result, so the second concurrent caller awaits the same in-flight I/O rather than starting a duplicate extraction.

### Pattern 9: Default-Deny Security Boundary
The `skillHasOnlySafeProperties()` function iterates over *all* properties of a command and requires each one to be in an explicit allowlist. New properties added to `PromptCommand` in the future will automatically require user permission. This is a security property that survives code evolution — it fails closed by default.

### Pattern 10: Conditional Activation via Path Matching
Skills with `paths` frontmatter remain dormant until the model touches a file matching their glob patterns. This is implemented through the `activateConditionalSkillsForPaths()` function, which uses gitignore-style matching. A skill defined for `src/**/*.ts` only appears in the skill listing after the model reads or edits a TypeScript file in `src/`. This keeps the skill listing lean for large projects with many specialized skills.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Separate Metadata from Implementation
Every command in Claude Code separates its metadata (`index.ts`) from its implementation (`command.ts` or `SKILL.md`). This is not just organizational — it is a performance requirement. The command registry must load all metadata at startup to populate typeahead, help screens, and the skill listing. If metadata and implementation were co-located, startup would require importing every command's dependency tree. Follow this pattern in any system where a registry must enumerate items without executing them.

### Principle 2: Make Extensibility a First-Class Type
The `Command` union type is not an afterthought bolted onto an existing system. It was designed as the foundational abstraction from the beginning. Skills, commands, plugins, and bundled capabilities all resolve to the same type. This means that every part of the system that consumes commands — the typeahead, the help screen, the SkillTool, the permission system — works with all command sources automatically. When adding a new extension mechanism, make it conform to the existing type rather than creating a parallel system.

### Principle 3: Use Progressive Loading, Not Eager Loading
Claude Code's command system loads in waves: metadata first (synchronous, at startup), then skill directories (async, memoized), then plugins (async, background), then dynamic skills (async, on-demand). Each wave adds more capabilities without blocking the previous wave. The user can start typing commands before skill directories finish scanning. This progressive approach is essential for systems with heterogeneous loading times.

### Principle 4: Fail Open for Discovery, Fail Closed for Execution
If skill directory scanning fails, the system logs the error and returns an empty array — the user can still use built-in commands. But if skill *execution* encounters a property not in the safe allowlist, it requires explicit permission. Discovery failures are tolerated; execution failures are guarded. This asymmetry is deliberate: missing a skill is an inconvenience, but executing an untrusted skill is a security risk.

### Principle 5: Budget Context Window Usage
The skill listing system allocates exactly 1% of the context window to skill descriptions. This is a hard budget enforced by character counting and progressive truncation. In any system where multiple subsystems compete for limited context space, explicit budgets prevent any single subsystem from crowding out the others. The alternative — no budget — leads to context window bloat as more skills are added.

### Principle 6: Deduplicate by Identity, Not Name
Skills are deduplicated by resolving symlinks to canonical paths (`realpath()`), not by comparing names. Two skills in different directories might have the same name (collision) or the same skill might be accessible through two paths (duplication). Deduplication by filesystem identity catches the second case without erroneously collapsing the first.

### Principle 7: Make Extension Points Observable
Every skill invocation logs a `tengu_skill_tool_invocation` event with the skill name, source, execution context, query depth, and plugin metadata. Every dynamic skill discovery logs a `tengu_dynamic_skills_changed` event. This telemetry makes the extension system observable in production, enabling the team to understand which skills are used, how they are discovered, and where they fail.

---

## 6. NON-TECHNICAL TRANSLATION

### The Restaurant Kitchen Analogy

Imagine a large restaurant kitchen with three types of recipes:

**The hardcoded menu** (built-in commands) consists of dishes that the kitchen was specifically designed to cook. The stove layout, the prep stations, the ingredient supply chain — all optimized for these dishes. When a customer orders a Caesar salad (`/clear`), the prep cook makes it entirely by hand without consulting the head chef. When they order the house special (`/compact`), the chef executes a complex multi-step preparation that might take several minutes. These dishes never change; they are the restaurant's identity.

**The specials board** (skills) is a chalkboard where anyone can write a new dish description. The restaurant owner might add a "Friday fish special" (`~/.claude/skills/`). A guest chef visiting for the week might contribute a "poke bowl recipe" (`.claude/skills/`). A corporate kitchen consultant might mandate a "low-sodium option" (managed skills). Each special is written as a recipe card — a set of instructions for the head chef (the model) to follow, using the kitchen's existing equipment (tools). The recipe card says "gather these ingredients, use these techniques, plate it this way." The head chef reads the card and decides how to execute it.

**The catering service** (plugins) provides fully packaged meal kits from external vendors. A marketplace connects the restaurant to vendors who package skills, hooks (prep procedures that run before/after cooking), and specialized equipment (MCP servers). The restaurant can install a "sushi kit" that brings its own knife set, rice preparation protocol, and plating instructions. Uninstalling removes everything the kit brought.

The hostess (command registry) maintains the complete menu — hardcoded dishes, daily specials, and catering options — in a single binder. When a customer asks "what can I eat?", the hostess shows the binder. When the customer orders, the hostess routes the order to the right station. The hostess does not know or care whether a dish is hardcoded, a special, or from the catering service. She just matches the name to the recipe and sends it to the kitchen.

The head chef (the model) sees a summary of all available specials posted on the kitchen wall (the skill listing), with descriptions truncated to fit the available wall space. When the wall gets too crowded, less-important specials are shortened to just their names, while house specialties always get full descriptions. If a new special appears because the head chef started working with a new ingredient (conditional skill activation), it gets added to the wall mid-service.

---

## 7. CONNECTIONS

### Connections to Previous Lessons

**Lesson 1 (The 30,000-Foot View)**: The three-layer architecture introduced in Lesson 1 — CLI shell, orchestration layer, tool execution — maps directly to how commands flow: the REPL parses `/commit` (shell), routes it through the command registry (orchestration), and the SkillTool invokes `getPromptForCommand()` which may trigger tool execution (tools like `Bash(git add:*)`).

**Lesson 2 (Startup & Initialization)**: The lazy loading pattern (`load: () => import('./clear.js')`) is a direct consequence of the startup performance requirements discussed in Lesson 2. Every millisecond saved during command registry construction pays off in perceived responsiveness.

**Lesson 3 (State Management)**: The `AppState.mcp.commands` field holds MCP-provided commands that the SkillTool merges with local commands. The `AppState.plugins` subtree tracks installation status, refresh flags, and reconnection keys. Commands and skills are consumers of state, not owners of it.

**Lesson 4 (The Type System)**: The `Command` discriminated union is one of the most important types in the codebase. The `satisfies Command` pattern used in every command definition file ensures that TypeScript verifies the command's shape at the definition site, not just at consumption sites. The `PromptCommand` type with its `getPromptForCommand()` function bridges the type system and the LLM API.

**Lesson 5 (The Tool Abstraction)**: The SkillTool follows the exact same `Tool<Input, Output, Progress>` interface as every other tool. It has `inputSchema`, `outputSchema`, `validateInput`, `checkPermissions`, and `call`. The skill system is not a parallel extension mechanism — it is *built on top of* the tool abstraction.

**Lesson 7 (The Permission System)**: Skill permissions integrate with the same rule-matching system from Lesson 7. The `Skill(commit)` permission rule uses the same `getRuleByContentsForTool()` function as `Bash(git:*)`. The `SAFE_SKILL_PROPERTIES` allowlist extends the permission system's default-deny philosophy to skill properties.

**Lesson 8 (The Agent Tool)**: Forked skills (`context: 'fork'`) use `runAgent()` from the Agent tool infrastructure. A forked skill is essentially a sub-agent whose prompt is the skill's content. The fork-versus-inline choice for skills mirrors the sync-versus-async choice for agents.

### Connections to Future Lessons

**Lesson 13+ (The MCP System)**: MCP servers can provide skills via the `mcpSkillBuilders` registry. MCP skills follow the same `Command` type but with `loadedFrom: 'mcp'` and security restrictions (no inline shell execution). The MCP skill integration is the most porous boundary in the system — external servers contributing executable content to the model's context.

**Lesson 13+ (Context Window Management)**: Skills survive compaction through the `addInvokedSkill()` registry. When the context is compacted, active skills are re-injected so the model retains awareness of skills it has already loaded. The 1% context budget for the skill listing is one input to the context window allocator.

---

## 8. DISCUSSION QUESTIONS

**Question 1:** The skill listing allocates 1% of the context window to skill descriptions. What happens as the number of available skills grows from 20 to 200 to 2000? At what point does the progressive truncation strategy break down, and what alternative discovery mechanisms might replace it? Consider that the model must *know* a skill exists before it can invoke it.

**Question 2:** Bundled skills are compiled into the binary and available to all users, but they can also have reference files extracted to disk on first invocation. What security implications arise from writing bundled skill content to a user-writable temp directory? The code uses `O_NOFOLLOW | O_EXCL` and a per-process nonce — are these sufficient? What attack vectors remain?

**Question 3:** The `skillHasOnlySafeProperties()` function implements a default-deny security posture by allowlisting known-safe properties. Compare this approach to a blocklist (denying known-dangerous properties). What are the maintenance implications of each approach as the `PromptCommand` type evolves? What happens if a property is accidentally omitted from the allowlist?

**Question 4:** Skills with `paths` frontmatter remain dormant until matching files are touched, keeping the skill listing lean. But this creates a chicken-and-egg problem: the model cannot know about a Python-specific skill until it reads a `.py` file, but it might have chosen to read a `.py` file differently if it knew about the skill. How might the system resolve this tension without abandoning conditional activation?

**Question 5:** The plugin system supports background installation with automatic refresh for new installs but manual refresh (`/reload-plugins`) for updates. Why this asymmetry? Consider the implications of automatically reloading updated plugins mid-session — could the model's behavior change unexpectedly? How would you handle the case where an updated plugin changes a skill's prompt in a way that contradicts earlier instructions in the conversation?

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace a Skill Invocation

Starting from the user typing "please commit my changes" (a natural language request, not `/commit`), trace the complete execution path:

1. How does the model discover that a `commit` skill exists? (Hint: examine the skill listing in `prompt.ts` and when it is injected into the system prompt.)
2. What tool call does the model make? What are the input parameters?
3. Walk through `SkillTool.validateInput()` — what checks does it perform?
4. Walk through `SkillTool.checkPermissions()` — does `/commit` auto-allow or require user permission?
5. In `SkillTool.call()`, what does `processPromptSlashCommand()` return? What messages are injected?
6. What happens to the `allowedTools` from the command definition?

### Part 2: Create a Minimal Skill

Create a skill that generates a changelog from git history. Create the directory structure at `.claude/skills/changelog/SKILL.md` with appropriate frontmatter:

1. What frontmatter fields are required? What are optional but recommended?
2. Write the SKILL.md content, using `!` backtick syntax for inline shell commands.
3. How would you restrict the model to only read-only git operations?
4. Add a `paths` field so the skill only activates when the model touches files in the repository root.
5. Verify your skill appears in the command list by examining what `getSkillDirCommands()` would return.

### Part 3: Analyze the Plugin Architecture

Examine the difference between bundled skills and built-in plugins:

1. What is the difference between `registerBundledSkill()` and `registerBuiltinPlugin()`?
2. Why does `skillDefinitionToCommand()` in `builtinPlugins.ts` set `source: 'bundled'` rather than a new `'builtin-plugin'` source?
3. How does a user disable a built-in plugin? Where is this preference stored?
4. Trace what happens when `performBackgroundPluginInstallations()` discovers a new marketplace that needs cloning. What AppState changes occur?

### Part 4: Design a New Command Type

Suppose you need to add a fourth command type: `StreamingCommand`, which streams output to the terminal in real-time (like a build log viewer). Design the type:

1. What fields would `StreamingCommand` need beyond what `CommandBase` provides?
2. How would it interact with the `SkillTool`? Should the model be able to invoke streaming commands?
3. Where would you add the type to the `Command` union? What other code would need to change?
4. How would you handle the case where a streaming command's output exceeds the terminal height?

---

## 10. KEY TAKEAWAYS

- **The `Command` union type unifies all extensibility.** Whether a capability is a compiled TypeScript module, a markdown file on disk, or a marketplace plugin, it resolves to the same `Command` type with the same interface. This uniformity means the rest of the system (typeahead, permissions, help, SkillTool) works with all sources without special-casing.

- **Three command types serve three distinct purposes.** PromptCommands teach the model new behaviors by injecting structured prompts. LocalCommands execute code without the model. LocalJSXCommands render interactive terminal UIs. The `type` discriminant enables exhaustive handling in every consumer.

- **Lazy loading is a startup performance strategy.** Command metadata loads eagerly (fast, small); command implementations load lazily via `load()` (deferred, potentially heavy). This pattern keeps the command registry cheap to construct while allowing each command to have arbitrarily complex dependencies.

- **Skills are markdown-as-code.** A SKILL.md file with YAML frontmatter is simultaneously documentation and an executable specification. Frontmatter provides configuration (allowed tools, model overrides, execution context). The body provides the prompt. Inline shell commands (`!` backtick) are executed during loading to inject dynamic context.

- **The skill listing is budget-constrained.** The model gets 1% of its context window for skill descriptions. When the budget is exceeded, descriptions are progressively truncated, with bundled skills protected from truncation. This prevents the skill system from cannibalizing the model's working memory.

- **Security is default-deny.** The `SAFE_SKILL_PROPERTIES` allowlist ensures that new properties added to `PromptCommand` automatically require user permission until explicitly reviewed. Bundled skill file extraction uses `O_EXCL | O_NOFOLLOW` to prevent symlink attacks. MCP skills cannot execute inline shell commands.

- **Dynamic discovery extends the skill set at runtime.** Skills in subdirectory `.claude/skills/` directories are discovered when the model touches files in those directories. Conditional skills with `paths` frontmatter activate only when matching files are accessed. Both mechanisms keep the default skill listing lean while enabling rich, context-sensitive capabilities.
