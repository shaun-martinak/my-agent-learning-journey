# Lesson 7: The Permission System -- Trust, Safety, and Control

**Module II: The Tool System**
**Core Question:** How do you build a permission system that is secure enough for production but flexible enough for power users?

---

## 1. Opening Hook

Imagine you hand someone the keys to your computer and say: "You can run any command you want." That is what an AI coding assistant without a permission system would be. It could `rm -rf /`, overwrite your SSH keys, or `curl` your secrets to a remote server -- and you would never have a chance to say no. The permission system is what separates a useful tool from a liability.

Claude Code's permission system is one of the most sophisticated in any AI tool. It must simultaneously solve three conflicting requirements: be *secure* enough that a prompt injection cannot exfiltrate data, be *ergonomic* enough that a developer does not rage-quit from clicking "Allow" fifty times per session, and be *flexible* enough that organizations can enforce policies while power users can bypass guardrails when they choose to. These goals are in direct tension, and the architecture that resolves them is the subject of this lesson.

What makes this system particularly interesting from a software engineering perspective is that it is not a monolithic gatekeeper. It is a layered evaluation pipeline where rules, modes, classifiers, hooks, and user interaction all get a vote -- and the first decisive vote wins. Understanding this pipeline is the key to understanding why Claude Code feels the way it does when you use it.

---

## 2. Conceptual Foundation

### The Trust Spectrum

Every tool invocation in Claude Code falls somewhere on a trust spectrum. On one end: reading a file inside the project directory -- nearly always safe, nearly always what the user wants. On the other end: running `sudo rm -rf /` -- catastrophically dangerous and almost certainly not what the user intended. The permission system's job is to map every possible tool invocation onto this spectrum and decide whether to allow, ask, or deny.

The system implements this mapping through three orthogonal dimensions:

1. **Permission Modes** -- the global posture (default, acceptEdits, plan, bypassPermissions, auto, dontAsk)
2. **Permission Rules** -- per-tool pattern-matched allowlists and denylists, persisted across sessions
3. **Per-tool Permission Logic** -- each tool's `checkPermissions()` method, which encodes domain-specific safety knowledge (e.g., "is this file inside the working directory?")

### The Three Behaviors

Every permission decision resolves to exactly one of three behaviors, defined in `types/permissions.ts`:

```typescript
// types/permissions.ts
export type PermissionBehavior = 'allow' | 'deny' | 'ask'
```

- **allow**: The tool executes immediately, no user interaction required.
- **deny**: The tool is blocked. The model receives an error message explaining why.
- **ask**: The user is prompted with a permission dialog and must explicitly approve or reject.

There is also a fourth internal behavior, `passthrough`, used when a tool's own permission check says "I have no opinion -- let the general system decide." This is a critical design choice: it allows per-tool logic to *opt out* of making a decision, deferring to the global pipeline.

### Defense in Depth

The permission system follows the security principle of defense in depth. A tool invocation passes through multiple layers, each of which can independently block it:

1. **Deny rules** filter tools before the model even sees them (at tool-list construction time)
2. **Per-tool `checkPermissions()`** applies domain-specific safety logic
3. **Mode-based evaluation** applies the global permission posture
4. **The auto-mode classifier** (when enabled) uses an AI model to evaluate safety
5. **User hooks** can programmatically allow or deny based on custom logic
6. **The permission prompt UI** gives the user final say

No single layer failing can compromise the system. Even if the classifier makes a mistake, the deny rules still hold. Even if a rule is misconfigured, the safety checks for dangerous files still fire.

### Rule Anatomy

A permission rule has three components, as defined in `types/permissions.ts`:

```typescript
// types/permissions.ts
export type PermissionRule = {
  source: PermissionRuleSource      // WHERE the rule came from
  ruleBehavior: PermissionBehavior  // WHAT it does (allow/deny/ask)
  ruleValue: PermissionRuleValue    // WHICH tool and optional content pattern
}

export type PermissionRuleValue = {
  toolName: string       // e.g., "Bash", "Edit", "mcp__server1"
  ruleContent?: string   // e.g., "git *", "/tmp/**", "npm install"
}
```

A rule like `Bash(git *)` means: "For the Bash tool, when the command matches the pattern `git *`, apply this rule's behavior." A rule like `Edit` (with no content) means: "For the Edit tool, regardless of what it is editing, apply this behavior."

Sources include `userSettings` (global), `projectSettings` (shared per-project), `localSettings` (gitignored), `policySettings` (organization-managed), `cliArg` (command-line), `command` (slash commands), and `session` (in-memory, ephemeral).

---

## 3. Deep Dive -- Code Walkthrough

### 3.1 Permission Modes: The Global Posture

The permission mode is the broadest control. It sets the overall "attitude" of the system toward tool invocations. The mode definitions live in `utils/permissions/PermissionMode.ts`:

```typescript
// utils/permissions/PermissionMode.ts
const PERMISSION_MODE_CONFIG: Partial<Record<PermissionMode, PermissionModeConfig>> = {
  default: {
    title: 'Default',
    shortTitle: 'Default',
    symbol: '',
    color: 'text',
    external: 'default',
  },
  plan: {
    title: 'Plan Mode',
    shortTitle: 'Plan',
    symbol: PAUSE_ICON,
    color: 'planMode',
    external: 'plan',
  },
  acceptEdits: {
    title: 'Accept edits',
    shortTitle: 'Accept',
    symbol: '⏵⏵',
    color: 'autoAccept',
    external: 'acceptEdits',
  },
  bypassPermissions: {
    title: 'Bypass Permissions',
    shortTitle: 'Bypass',
    symbol: '⏵⏵',
    color: 'error',
    external: 'bypassPermissions',
  },
  dontAsk: {
    title: "Don't Ask",
    shortTitle: 'DontAsk',
    symbol: '⏵⏵',
    color: 'error',
    external: 'dontAsk',
  },
  // auto mode is feature-flagged (TRANSCRIPT_CLASSIFIER)
}
```

The modes form a spectrum of trust:

| Mode | Behavior | Use Case |
|------|----------|----------|
| `plan` | Read-only; all writes blocked | Reviewing what Claude *would* do |
| `default` | Ask for anything requiring permission | Normal interactive use |
| `acceptEdits` | Auto-allow file writes in CWD; still ask for Bash | Faster iteration on edits |
| `auto` | AI classifier decides allow/deny | Power users who trust the classifier |
| `bypassPermissions` | Allow everything | CI/CD, trusted automation |
| `dontAsk` | Convert all "ask" to "deny" | Headless/non-interactive |

Users cycle through modes with `Shift+Tab`. The cycling logic in `getNextPermissionMode.ts` is environment-aware:

```typescript
// utils/permissions/getNextPermissionMode.ts
export function getNextPermissionMode(
  toolPermissionContext: ToolPermissionContext,
): PermissionMode {
  switch (toolPermissionContext.mode) {
    case 'default':
      if (process.env.USER_TYPE === 'ant') {
        // Anthropic employees skip acceptEdits/plan; auto replaces them
        if (toolPermissionContext.isBypassPermissionsModeAvailable) {
          return 'bypassPermissions'
        }
        if (canCycleToAuto(toolPermissionContext)) {
          return 'auto'
        }
        return 'default'
      }
      return 'acceptEdits'
    case 'acceptEdits':
      return 'plan'
    case 'plan':
      // ... checks for bypass and auto availability
      return 'default'
    // ...
  }
}
```

### 3.2 The ToolPermissionContext: The Central State Object

Every permission decision is made against a `ToolPermissionContext` -- a deeply immutable snapshot of the current permission state. Defined in `Tool.ts`:

```typescript
// Tool.ts
export type ToolPermissionContext = DeepImmutable<{
  mode: PermissionMode
  additionalWorkingDirectories: Map<string, AdditionalWorkingDirectory>
  alwaysAllowRules: ToolPermissionRulesBySource
  alwaysDenyRules: ToolPermissionRulesBySource
  alwaysAskRules: ToolPermissionRulesBySource
  isBypassPermissionsModeAvailable: boolean
  isAutoModeAvailable?: boolean
  strippedDangerousRules?: ToolPermissionRulesBySource
  shouldAvoidPermissionPrompts?: boolean
  awaitAutomatedChecksBeforeDialog?: boolean
  prePlanMode?: PermissionMode
}>
```

The `ToolPermissionRulesBySource` type organizes rules by where they came from:

```typescript
// types/permissions.ts
export type ToolPermissionRulesBySource = {
  [T in PermissionRuleSource]?: string[]
}
```

This means you can have the same tool pattern appear in multiple sources -- and source matters for precedence. Policy settings (managed by an organization) cannot be overridden by user settings.

### 3.3 The hasPermissionsToUseTool Pipeline

The main permission evaluation function is `hasPermissionsToUseTool` in `utils/permissions/permissions.ts`. This is the *outer* pipeline that wraps each tool's own `checkPermissions()`. The flow:

```
hasPermissionsToUseTool(tool, input, context)
    |
    +---> tool.checkPermissions(input, context)     // Per-tool domain logic
    |         |
    |         +---> Returns allow/deny/ask/passthrough
    |
    +---> Mode transformations:
    |         dontAsk mode: ask -> deny
    |         auto mode:    ask -> classifier evaluation
    |         acceptEdits:  ask -> allow (for safe tools)
    |
    +---> Headless agent handling:
    |         shouldAvoidPermissionPrompts: ask -> deny (or run hooks first)
    |
    +---> Return final PermissionDecision
```

The critical insight is that `checkPermissions()` runs *first*. Each tool gets first crack at the decision. Only if it returns `ask` do the mode transformations apply. Here is the auto mode branch (simplified from `permissions.ts`):

```typescript
// utils/permissions/permissions.ts (inside hasPermissionsToUseTool)
if (result.behavior === 'ask') {
  if (appState.toolPermissionContext.mode === 'dontAsk') {
    return {
      behavior: 'deny',
      decisionReason: { type: 'mode', mode: 'dontAsk' },
      message: DONT_ASK_REJECT_MESSAGE(tool.name),
    }
  }

  if (appState.toolPermissionContext.mode === 'auto') {
    // Fast path: would acceptEdits mode allow this?
    if (result.behavior === 'ask' && tool.name !== AGENT_TOOL_NAME) {
      const acceptEditsResult = await tool.checkPermissions(parsedInput, {
        ...context,
        getAppState: () => ({
          ...state,
          toolPermissionContext: {
            ...state.toolPermissionContext,
            mode: 'acceptEdits' as const,
          },
        }),
      })
      if (acceptEditsResult.behavior === 'allow') {
        // Skip the expensive classifier call
        return { behavior: 'allow', decisionReason: { type: 'mode', mode: 'auto' } }
      }
    }

    // Fast path: is this tool on the safe allowlist?
    if (classifierDecisionModule.isAutoModeAllowlistedTool(tool.name)) {
      return { behavior: 'allow', decisionReason: { type: 'mode', mode: 'auto' } }
    }

    // Expensive path: run the AI classifier
    const classifierResult = await classifyYoloAction(
      context.messages, action, context.options.tools,
      appState.toolPermissionContext, context.abortController.signal,
    )
    // ... handle classifier result
  }
}
```

Notice the layered fast-paths: check acceptEdits first (free), then the safe-tool allowlist (a Set lookup), and only then invoke the expensive classifier API call. This is a performance optimization that avoids unnecessary latency.

### 3.4 Per-Tool checkPermissions: BashTool vs. FileEditTool

Each tool implements its own `checkPermissions()` method that encodes domain-specific safety knowledge. The two most important implementations are for Bash and file editing.

**BashTool** (`tools/BashTool/BashTool.tsx`) delegates to `bashToolHasPermission`:

```typescript
// tools/BashTool/BashTool.tsx
async checkPermissions(input, context): Promise<PermissionResult> {
  return bashToolHasPermission(input, context);
},
```

The `bashToolHasPermission` function (in `bashPermissions.ts`, ~1663 lines in) performs an elaborate multi-step check:
- Parse the command to extract subcommands
- Check each subcommand against deny rules, allow rules, and prefix patterns
- Handle compound commands (`&&`, `||`, `;`, pipes) by checking each part independently
- Apply read-only command detection for commands like `ls`, `cat`, `grep`
- Return composite results when a compound command has mixed permissions

**FileEditTool** (`tools/FileEditTool/FileEditTool.ts`) delegates to the shared filesystem permission checker:

```typescript
// tools/FileEditTool/FileEditTool.ts
async checkPermissions(input, context): Promise<PermissionDecision> {
  const appState = context.getAppState()
  return checkWritePermissionForTool(
    FileEditTool, input, appState.toolPermissionContext,
  )
},
```

The `checkWritePermissionForTool` function in `utils/permissions/filesystem.ts` implements a carefully ordered checklist:

1. Check deny rules (highest priority -- cannot be overridden)
2. Allow writes to internal paths (plan files, scratchpad)
3. Check `.claude/` session-scoped allow rules (for skill editing)
4. Run safety checks for dangerous files (`.gitconfig`, `.bashrc`, `.mcp.json`)
5. Check ask rules
6. In acceptEdits mode, allow writes inside CWD
7. Check allow rules
8. Default to asking

The ordering is security-critical. Deny rules beat everything. Safety checks for dangerous files run *before* allow rules, so you cannot accidentally grant permission to overwrite `.bashrc`.

### 3.5 preparePermissionMatcher: Pattern Matching Closures

Tools expose a `preparePermissionMatcher` method that creates a closure for matching tool inputs against permission rule patterns. This is used by the hooks system to determine whether a hook's `if` filter matches a given tool invocation.

**BashTool's matcher** is the most complex because it must handle compound commands:

```typescript
// tools/BashTool/BashTool.tsx
async preparePermissionMatcher({ command }) {
  // Compound commands must fire the hook if ANY subcommand matches.
  // Without splitting, `ls && git push` would bypass a `Bash(git *)` hook.
  const parsed = await parseForSecurity(command);
  if (parsed.kind !== 'simple') {
    // parse-unavailable / too-complex: fail safe by running the hook.
    return () => true;
  }
  // Match on argv (strips leading VAR=val) so `FOO=bar git push`
  // still matches `Bash(git *)`.
  const subcommands = parsed.commands.map(c => c.argv.join(' '));
  return pattern => {
    const prefix = permissionRuleExtractPrefix(pattern);
    return subcommands.some(cmd => {
      if (prefix !== null) {
        return cmd === prefix || cmd.startsWith(`${prefix} `);
      }
      return matchWildcardPattern(pattern, cmd);
    });
  };
},
```

Key design decisions:
- **Fail-safe on parse failure**: If the command cannot be parsed, the matcher returns `() => true` so the hook always runs. Security fails closed, not open.
- **Environment variable stripping**: `FOO=bar git push` is matched as `git push`, preventing trivial bypasses.
- **Compound command splitting**: `ls && git push` fires any hook that matches either `ls` or `git push`.

**FileEditTool's matcher** is simpler -- it just does wildcard matching on the file path:

```typescript
// tools/FileEditTool/FileEditTool.ts
async preparePermissionMatcher({ file_path }) {
  return pattern => matchWildcardPattern(pattern, file_path)
},
```

### 3.6 The Wildcard Pattern Engine

The pattern matching engine in `utils/permissions/shellRuleMatching.ts` supports three rule types:

```typescript
// utils/permissions/shellRuleMatching.ts
export type ShellPermissionRule =
  | { type: 'exact'; command: string }     // "npm install"
  | { type: 'prefix'; prefix: string }     // "npm:*" (legacy syntax)
  | { type: 'wildcard'; pattern: string }  // "git *" or "npm install *"
```

The wildcard matcher converts patterns into regular expressions, handling escaped characters:

```typescript
// utils/permissions/shellRuleMatching.ts
export function matchWildcardPattern(
  pattern: string, command: string, caseInsensitive = false
): boolean {
  // Process escape sequences: \* for literal *, \\ for literal \
  // Convert unescaped * to .* regex
  // Anchor with ^ and $
  // Return regex.test(command)
}
```

The `permissionRuleExtractPrefix` function handles the legacy `:*` syntax (`npm:*` means "match any command starting with `npm`"):

```typescript
export function permissionRuleExtractPrefix(permissionRule: string): string | null {
  const match = permissionRule.match(/^(.+):\*$/)
  return match?.[1] ?? null
}
```

### 3.7 The Auto-Mode Classifier: AI-Powered Permission Decisions

When the permission mode is `auto`, and a tool invocation would normally prompt the user, an AI classifier evaluates the request instead. This lives in `utils/permissions/yoloClassifier.ts`.

The classifier operates in a two-stage pipeline:

1. **Safe-tool allowlist** (`classifierDecision.ts`): A hardcoded `Set` of tool names that are always safe and never need classification:

```typescript
// utils/permissions/classifierDecision.ts
const SAFE_YOLO_ALLOWLISTED_TOOLS = new Set([
  FILE_READ_TOOL_NAME,      // Read-only file operations
  GREP_TOOL_NAME,           // Search
  GLOB_TOOL_NAME,           // Search
  LSP_TOOL_NAME,            // Language server
  TODO_WRITE_TOOL_NAME,     // Metadata only
  ASK_USER_QUESTION_TOOL_NAME,  // UI-only
  // ... more safe tools
])
```

2. **Transcript classifier** (`yoloClassifier.ts`): Sends the conversation transcript and the proposed action to a side-channel AI model. The classifier prompt includes the user's configured allow/deny rules and returns a `shouldBlock` boolean:

```typescript
// utils/permissions/yoloClassifier.ts (simplified)
export async function classifyYoloAction(
  messages: Message[],
  action: string,
  tools: Tools,
  toolPermissionContext: ToolPermissionContext,
  signal: AbortSignal,
): Promise<YoloClassifierResult> {
  // Build system prompt with user's autoMode rules
  // Include recent conversation transcript
  // Call sideQuery to evaluate
  // Return { shouldBlock, reason, model, usage, ... }
}
```

The `toAutoClassifierInput` method on each tool controls what the classifier sees:

```typescript
// tools/BashTool/BashTool.tsx
toAutoClassifierInput(input) {
  return input.command;  // Classifier sees the raw shell command
},
```

The default implementation returns `''` (empty string), which tells the classifier to skip that tool. Only security-relevant tools override this.

### 3.8 Dangerous Pattern Detection and Rule Stripping

The system actively prevents users from creating rules that would undermine their own safety. `permissionSetup.ts` defines dangerous patterns:

```typescript
// utils/permissions/dangerousPatterns.ts
export const DANGEROUS_BASH_PATTERNS: readonly string[] = [
  // Interpreters that can run arbitrary code
  'python', 'python3', 'node', 'deno', 'ruby', 'perl', 'php',
  // Package runners
  'npx', 'bunx', 'npm run', 'yarn run',
  // Shells
  'bash', 'sh', 'zsh',
  // Dangerous builtins
  'eval', 'exec', 'env', 'xargs', 'sudo',
  // ...
]
```

When entering auto mode, the system checks all existing allow rules against these patterns:

```typescript
// utils/permissions/permissionSetup.ts
export function isDangerousBashPermission(
  toolName: string, ruleContent: string | undefined
): boolean {
  if (toolName !== BASH_TOOL_NAME) return false

  // Tool-level allow (Bash with no content) - allows ALL commands
  if (ruleContent === undefined || ruleContent === '') return true

  const content = ruleContent.trim().toLowerCase()
  if (content === '*') return true

  for (const pattern of DANGEROUS_BASH_PATTERNS) {
    if (content === pattern) return true
    if (content === `${pattern}:*`) return true
    if (content === `${pattern}*`) return true
    if (content === `${pattern} *`) return true
  }
  return false
}
```

Dangerous rules are stripped and stored in `strippedDangerousRules` on the context so the user can be notified. This prevents a common footgun: a user adds `Bash(python:*)` to always-allow, then switches to auto mode, and suddenly the classifier is bypassed for all Python execution.

### 3.9 Filesystem Safety: Protecting Dangerous Files

`utils/permissions/filesystem.ts` defines two critical lists:

```typescript
// utils/permissions/filesystem.ts
export const DANGEROUS_FILES = [
  '.gitconfig', '.gitmodules',
  '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile',
  '.ripgreprc', '.mcp.json', '.claude.json',
] as const

export const DANGEROUS_DIRECTORIES = [
  '.git', '.vscode', '.idea', '.claude',
] as const
```

These files can be used for code execution (`.bashrc` runs on shell startup) or configuration manipulation (`.mcp.json` controls which MCP servers connect). The safety check runs *before* allow rules are evaluated, meaning even if a user has an allow rule for `Edit(*)`, edits to `.bashrc` still require explicit approval.

The case-insensitive normalization prevents bypasses on macOS/Windows:

```typescript
// utils/permissions/filesystem.ts
export function normalizeCaseForComparison(path: string): string {
  return path.toLowerCase()
}
```

Without this, `.cLauDe/Settings.locaL.json` would bypass security checks on case-insensitive filesystems.

### 3.10 Permission Persistence and Updates

Permission decisions that the user wants to remember are persisted through the `PermissionUpdate` system. The Zod schema in `utils/permissions/PermissionUpdateSchema.ts` validates all updates:

```typescript
// utils/permissions/PermissionUpdateSchema.ts
export const permissionUpdateSchema = lazySchema(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('addRules'),
      rules: z.array(permissionRuleValueSchema()),
      behavior: permissionBehaviorSchema(),
      destination: permissionUpdateDestinationSchema(),
    }),
    z.object({
      type: z.literal('replaceRules'),
      // ...
    }),
    z.object({
      type: z.literal('removeRules'),
      // ...
    }),
    z.object({
      type: z.literal('setMode'),
      mode: externalPermissionModeSchema(),
      destination: permissionUpdateDestinationSchema(),
    }),
    z.object({
      type: z.literal('addDirectories'),
      directories: z.array(z.string()),
      destination: permissionUpdateDestinationSchema(),
    }),
  ]),
)
```

Destinations determine where rules are saved:
- `userSettings` -> `~/.claude/settings.json` (global, across all projects)
- `projectSettings` -> `.claude/settings.json` (shared with team via git)
- `localSettings` -> `.claude/settings.local.json` (gitignored, personal)
- `session` -> in-memory only (lost when session ends)
- `cliArg` -> from command-line flags (read-only at runtime)

The `applyPermissionUpdate` function in `PermissionUpdate.ts` updates the in-memory context:

```typescript
// utils/permissions/PermissionUpdate.ts
export function applyPermissionUpdate(
  context: ToolPermissionContext, update: PermissionUpdate
): ToolPermissionContext {
  switch (update.type) {
    case 'setMode':
      return { ...context, mode: update.mode }
    case 'addRules': {
      const ruleKind = update.behavior === 'allow' ? 'alwaysAllowRules'
        : update.behavior === 'deny' ? 'alwaysDenyRules'
        : 'alwaysAskRules'
      return {
        ...context,
        [ruleKind]: {
          ...context[ruleKind],
          [update.destination]: [
            ...(context[ruleKind][update.destination] || []),
            ...ruleStrings,
          ],
        },
      }
    }
    // ...
  }
}
```

### 3.11 The Permission UI Pipeline

When a decision resolves to `ask`, the UI pipeline activates. The `useCanUseTool` hook in `hooks/useCanUseTool.tsx` orchestrates this:

```typescript
// hooks/useCanUseTool.tsx (simplified)
const decisionPromise = hasPermissionsToUseTool(tool, input, toolUseContext, ...)

return decisionPromise.then(async result => {
  if (result.behavior === 'allow') {
    resolve(ctx.buildAllow(result.updatedInput ?? input))
    return
  }

  switch (result.behavior) {
    case 'deny':
      resolve(result)
      return

    case 'ask':
      // Check for coordinator (background worker) handling
      // Check for swarm worker handling
      // Check for speculative classifier check (bash)
      // Fall through to interactive prompt
      handleInteractivePermission({ ctx, description, result, ... }, resolve)
      return
  }
})
```

The `PermissionRequest` component (`components/permissions/PermissionRequest.tsx`) dispatches to tool-specific UI components:

```typescript
// components/permissions/PermissionRequest.tsx
function permissionComponentForTool(tool: Tool) {
  switch (tool) {
    case FileEditTool:    return FileEditPermissionRequest
    case BashTool:        return BashPermissionRequest
    case PowerShellTool:  return PowerShellPermissionRequest
    case WebFetchTool:    return WebFetchPermissionRequest
    // ...
    default:              return FallbackPermissionRequest
  }
}
```

Each specialized component renders tool-specific context (syntax-highlighted diffs for edits, command previews for bash) and offers tool-specific options (e.g., "Always allow `git *` commands").

The `PermissionPrompt` component (`components/permissions/PermissionPrompt.tsx`) provides the shared interaction model with feedback input, keybindings, and analytics tracking.

### 3.12 Denial Tracking and Classifier Fallback

The auto-mode classifier includes a safety valve: if it denies too many consecutive requests, it falls back to interactive prompting. This prevents a misconfigured classifier from creating a frustrating deny loop:

```typescript
// utils/permissions/denialTracking.ts
export const DENIAL_LIMITS = {
  maxConsecutive: 3,
  maxTotal: 20,
} as const

export function shouldFallbackToPrompting(state: DenialTrackingState): boolean {
  return (
    state.consecutiveDenials >= DENIAL_LIMITS.maxConsecutive ||
    state.totalDenials >= DENIAL_LIMITS.maxTotal
  )
}
```

Any successful tool use resets the consecutive counter:

```typescript
export function recordSuccess(state: DenialTrackingState): DenialTrackingState {
  if (state.consecutiveDenials === 0) return state
  return { ...state, consecutiveDenials: 0 }
}
```

### 3.13 Hooks Integration

User-defined hooks can intercept permission decisions. The `executePermissionRequestHooks` function in `utils/hooks.ts` runs hooks when a tool would normally prompt the user. Hooks can:

- **Allow** the action (with optional input modifications and permission updates to persist)
- **Deny** the action (with an optional message to the model)
- **Pass through** (take no action, let the normal prompt show)

This is the mechanism that enables SDK integrations and CI/CD pipelines to programmatically handle permission decisions without a human in the loop:

```typescript
// utils/permissions/permissions.ts (inside runPermissionRequestHooksForHeadlessAgent)
for await (const hookResult of executePermissionRequestHooks(
  tool.name, toolUseID, input, context, permissionMode, suggestions, signal,
)) {
  if (hookResult.permissionRequestResult) {
    const decision = hookResult.permissionRequestResult
    if (decision.behavior === 'allow') {
      // Persist permission updates if provided
      if (decision.updatedPermissions?.length) {
        persistPermissionUpdates(decision.updatedPermissions)
      }
      return { behavior: 'allow', updatedInput: finalInput }
    }
    if (decision.behavior === 'deny') {
      if (decision.interrupt) {
        context.abortController.abort()
      }
      return { behavior: 'deny', message: decision.message }
    }
  }
}
```

---

## 4. Design Patterns Catalog

### Pattern 1: Layered Evaluation Pipeline
The permission system is a pipeline where each layer can short-circuit. Deny rules evaluated first means they are truly unbypassable. This is a classic security pattern: "deny first, allow later."

### Pattern 2: Fail-Safe Defaults
When parsing fails (e.g., a bash command is too complex to split), the system defaults to the *more restrictive* behavior. `preparePermissionMatcher` returns `() => true` (run all hooks) rather than `() => false` (skip them all).

### Pattern 3: Discriminated Union for Decisions
`PermissionDecision` uses discriminated unions (`behavior: 'allow' | 'deny' | 'ask'`) to ensure exhaustive handling. Every code path that receives a decision must handle all three cases -- the TypeScript compiler enforces this.

### Pattern 4: Closure-Based Pattern Matchers
`preparePermissionMatcher` returns a closure that captures parsed command state. This avoids reparsing the command for every rule check and creates a clean separation between "prepare the thing to match" and "do the matching."

### Pattern 5: Source-Scoped Rules
Rules carry their source (`userSettings`, `session`, `policySettings`, etc.), enabling source-specific logic. Session-scoped `.claude/` allow rules are distinguished from persistent ones for security reasons.

### Pattern 6: Progressive Trust Escalation
Auto mode uses three fast-paths (acceptEdits simulation, safe-tool allowlist, classifier) in order of increasing cost. This is the same pattern as CPU caches: check L1 before L2 before RAM.

### Pattern 7: Dangerous Pattern Stripping
Rather than failing hard when a user has incompatible rules, the system *strips* dangerous rules and notifies the user. This preserves the rules for non-auto modes while preventing them from undermining auto mode.

### Pattern 8: Immutable Context Snapshots
`ToolPermissionContext` is `DeepImmutable`. Permission updates create new context objects rather than mutating existing ones. This prevents race conditions when concurrent tool invocations read the same context.

### Pattern 9: Zod-Validated Update Schema
All permission updates are validated through Zod schemas (`PermissionUpdateSchema.ts`). This ensures that hooks, the SDK, and the UI all produce well-formed updates, preventing malformed rules from entering the system.

### Pattern 10: Security-Critical Ordering
In `checkWritePermissionForTool`, deny rules are checked before allow rules, and safety checks for dangerous files run before allow rules. This ordering is load-bearing -- reordering steps would create security vulnerabilities.

---

## 5. Best Practices Derived

### Principle 1: Deny Rules Are Inviolable
Deny rules are checked first and cannot be overridden by any other mechanism -- not by allow rules, not by mode, not by the classifier. If your architecture has "absolutely never" constraints, model them as deny rules that evaluate before everything else.

### Principle 2: Carry Provenance with Data
Every permission rule carries its `source`. Every decision carries its `decisionReason`. This makes the system debuggable. When a user asks "why was this blocked?" the system can answer precisely.

### Principle 3: Make Dangerous Modes Hard to Reach
`bypassPermissions` requires a runtime gate check (`bypassPermissionsKillswitch.ts`). Auto mode strips dangerous rules on entry. The system actively resists configurations that undermine safety.

### Principle 4: Fail Closed, Not Open
When the bash parser cannot handle a command, hooks run anyway. When the classifier is unavailable, the system falls back to prompting. When denial tracking limits are hit, the system switches to interactive mode. Every failure mode defaults to *more* safety, not less.

### Principle 5: Separate Policy from Mechanism
The permission *rules* (allow/deny/ask for specific tools and patterns) are separate from the permission *mode* (the global posture). This lets organizations set policies (via `policySettings`) while users choose their comfort level (via mode).

### Principle 6: Optimize the Common Path
The auto-mode classifier is expensive (API call, latency, cost). The system avoids it whenever possible: safe-tool allowlist, acceptEdits simulation, speculative checks. Only genuinely ambiguous actions reach the classifier.

### Principle 7: Make Security Visual
The `PermissionExplanation` component generates risk-level indicators (LOW/MEDIUM/HIGH) with color coding. The `PermissionDialog` component uses `borderColor` to visually communicate the security context. Users who can *see* the risk make better decisions.

### Principle 8: Treat Case Sensitivity as a Security Bug
`normalizeCaseForComparison` ensures `.cLauDe/Settings.locaL.json` cannot bypass path-based security checks on case-insensitive filesystems. This is a real attack vector, not a theoretical one.

---

## 6. Non-Technical Translation: The Building Security System

Imagine a corporate office building with multiple levels of access control.

**Permission Modes** are like the building's overall security level:
- `plan` mode is "lockdown" -- nobody goes through any doors, you can only look through windows.
- `default` mode is normal business hours -- you can enter freely through the lobby, but need your badge for server rooms and executive floors.
- `acceptEdits` mode is like having a "trusted contractor" badge -- you can enter most rooms without swiping, but the server room still requires explicit authorization.
- `auto` mode is like having an AI security guard at every door who decides based on context: "You're wearing a maintenance uniform and carrying tools, and you said you're here to fix the HVAC -- go ahead."
- `bypassPermissions` mode is like having the master key -- every door opens.

**Permission Rules** are like the access control lists programmed into the badge readers:
- An *allow* rule is a white card in the reader: "This person can always enter this room."
- A *deny* rule is a red card: "This person can never enter this room, no matter what."
- An *ask* rule is an amber card: "Call security and ask before letting this person in."

**The dangerous-pattern stripping** is like the security system automatically deactivating master keys when you switch to "AI guard mode" -- because the AI guard cannot verify whether the master key holder is actually authorized, it needs to check each door individually.

**Deny rules being inviolable** is like the fire escape doors that are *always* alarmed. Even if you have the master key, even if the building is in "open house" mode, the alarm still sounds. Some restrictions are non-negotiable.

**The permission prompt UI** is the security guard's phone call: "Hi, there's someone here who wants to enter the data center. They say they need to run `sudo rm -rf /var/log`. Should I let them in?"

**Session vs. persistent rules** is the difference between a day pass (expires when you leave) and a permanent badge (works tomorrow too).

---

## 7. Connections

### To Previous Lessons

**Lesson 1 (30,000-Foot View):** The permission system is one of the key differentiators mentioned in the architecture overview. It sits between the model's tool-use decisions and actual execution, making it the critical control plane.

**Lesson 2 (Startup and Initialization):** Permission rules are loaded during startup from `permissionsLoader.ts` across all settings sources. The `permissionSetup.ts` module runs during initialization to build the initial `ToolPermissionContext`.

**Lesson 3 (State Management):** `ToolPermissionContext` lives in `AppState` and follows the same immutable-update patterns. Permission updates go through `setAppState` with functional updaters. The `DeepImmutable` wrapper ensures no mutation.

**Lesson 4 (The Type System):** The permission types in `types/permissions.ts` were extracted specifically to break import cycles -- a direct application of the dependency management patterns we studied. Discriminated unions (`PermissionDecision`, `PermissionDecisionReason`) ensure exhaustive handling.

**Lesson 5 (The Tool Interface -- forthcoming):** Every tool implements `checkPermissions()` and optionally `preparePermissionMatcher()`. The permission system is the primary consumer of the Tool interface's permission-related methods.

**Lesson 6 (Tool Execution -- forthcoming):** `toolExecution.ts` calls `useCanUseTool` before every tool invocation. The entire execution pipeline is gated by permission decisions.

### To Future Lessons

**Lesson 8+ (The Hooks System):** Hooks are deeply integrated with permissions -- `PreToolUse` hooks can modify tool input, `PermissionRequest` hooks can allow/deny without user interaction, and hook `if` filters use the same `preparePermissionMatcher` closures.

**Lesson 9+ (The MCP System):** MCP tools use the same permission rules but with namespaced tool names (`mcp__server__tool`). Server-level rules like `mcp__server1` match all tools from that server.

---

## 8. Discussion Questions

**Question 1:** The auto-mode classifier simulates `acceptEdits` mode as a fast-path before calling the AI classifier. What are the security implications of this optimization? Under what circumstances could this fast-path allow something the classifier would have blocked?

**Question 2:** Permission rules carry their source (`userSettings`, `policySettings`, `session`, etc.). The `.claude/` folder safety bypass only works for `session`-scoped rules. Why is this restriction important? What attack would be possible if persistent allow rules could bypass the safety check?

**Question 3:** The `preparePermissionMatcher` for BashTool returns `() => true` when command parsing fails. This means all hooks fire for unparseable commands. Is this the right tradeoff? What would happen if it returned `() => false` instead?

**Question 4:** The denial tracking system falls back to interactive prompting after 3 consecutive denials or 20 total denials. Is this the right policy? Consider: a user in auto mode running a build script that legitimately needs 5 shell commands in a row that the classifier does not understand.

**Question 5:** The system strips "dangerous" rules (like `Bash(python:*)`) when entering auto mode rather than preventing users from creating them in the first place. What are the UX and security tradeoffs of this design choice versus rejecting dangerous rules at creation time?

---

## 9. Hands-On Exercise

### Part 1: Trace a Permission Decision

Take this scenario: A user is in `default` mode, has `Bash(git:*)` in their `userSettings` allow rules, and the model invokes `Bash` with the command `git push origin main`.

Trace the exact path through the permission system:
1. Which function is called first?
2. What does `bashToolHasPermission` do with this input?
3. How does the prefix rule `git:*` get matched against `git push origin main`?
4. What is the final `PermissionDecision` and its `decisionReason`?

### Part 2: Design a New Permission Rule Type

Currently, rules match by tool name and content pattern. Design a rule type that matches based on *context* -- for example, "allow Bash(npm install) only when the last 3 messages mention package installation." Consider:
- How would you extend `PermissionRuleValue`?
- Where in the pipeline would you evaluate this?
- What are the security implications of context-dependent rules?

### Part 3: Analyze a Security Edge Case

Consider a file at the path `.claude/../.bashrc`. Walk through the `checkWritePermissionForTool` function and determine:
1. Does `normalizeCaseForComparison` help here?
2. Does `expandPath` resolve the `..`?
3. Would this bypass the dangerous-file check?
4. Write a test case that verifies the correct behavior.

### Part 4: Build a Custom Permission Hook

Write a `PreToolUse` hook (as a shell script) that:
1. Only applies to `Bash` tool invocations
2. Blocks any command containing `curl` or `wget` that includes a domain not in an allowlist
3. Returns a `deny` decision with a helpful message
4. Logs the blocked command to a file for audit purposes

Sketch the `settings.json` configuration and the hook script. Consider: what happens if the command is `echo "curl" | grep curl`? How does your hook handle false positives?

---

## 10. Key Takeaways

- **The permission system is a multi-layer pipeline**, not a single gatekeeper. Each layer (deny rules, per-tool checks, mode evaluation, classifier, hooks, UI) can independently allow, deny, or defer to the next layer.

- **Three behaviors, four internal states.** Every decision is `allow`, `deny`, or `ask`, but the internal `passthrough` behavior lets tools defer to the general system -- a critical design for composability.

- **Deny rules are inviolable and evaluated first.** This is the foundation of the security model. No mode, no allow rule, and no classifier can override a deny rule.

- **Per-tool `checkPermissions()` encodes domain knowledge.** BashTool knows about compound commands and prefix matching. FileEditTool knows about dangerous files and working directories. The general system does not need to understand these domains.

- **Auto mode uses progressive cost escalation.** Free checks (allowlist, acceptEdits simulation) run before expensive ones (classifier API call). This is both a performance optimization and a UX improvement.

- **Rules carry provenance.** Every rule knows where it came from, and every decision knows why it was made. This makes the system auditable and debuggable -- essential for a security-critical component.

- **The system fails closed.** Parse failures, classifier unavailability, and denial tracking limits all resolve to the *more restrictive* behavior. This is the single most important property of a security system.

---

*Next lesson: We continue Module II with the Hooks System -- how user-defined shell commands integrate with the tool execution and permission pipelines to create extensible automation.*
