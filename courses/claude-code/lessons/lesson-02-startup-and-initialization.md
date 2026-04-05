# Lesson 2: Startup & Initialization — The First 500 Milliseconds

**Module I: Foundation & Entry**
**Core Question:** How does a complex AI application boot up quickly while loading enormous amounts of context?

---

## 1. OPENING HOOK

When you type `claude` and press Enter, something extraordinary happens in the next half-second. Before you've finished lifting your finger from the keyboard, the system has:

- Spawned parallel subprocesses to read your macOS keychain and MDM configuration
- Evaluated 200+ module imports while those subprocesses run in the background
- Captured any keystrokes you typed during startup so they aren't lost
- Loaded a six-tier configuration cascade (policy → project → local → user → plugin → flag)
- Run up to 11 idempotent configuration migrations
- Initialized analytics, telemetry, and feature flags
- Pre-connected to the Anthropic API (TCP + TLS handshake overlapping with setup)
- Registered graceful shutdown handlers for 4 different signals
- Rendered a complete React-based terminal UI

And then — *after* you see the prompt — it fires off another dozen background operations: fetching model capabilities, counting files in your repo, starting file watchers, loading tips, and warming caches. All invisible. All measured.

This lesson is about the engineering discipline behind those 500 milliseconds. It's about how you take a system with hundreds of initialization steps and make it feel instant — not by doing less, but by doing things *at the right time*.

Most software engineering courses teach you algorithms and data structures. This lesson teaches you something equally important and rarely discussed: **the art of initialization order**.

---

## 2. CONCEPTUAL FOUNDATION

### Why Startup Time Matters More Than You Think

In 2006, Greg Linden at Amazon reported that every 100ms of latency cost them 1% in sales. In 2012, Google found that a 400ms delay reduced search volume by 0.59%. These numbers are about web pages, but the principle applies even more strongly to CLI tools.

When a developer types `claude`, they're in a flow state. They have a problem in their head, a solution forming, and they need the tool *now*. Every 100ms of startup delay is a micro-interruption — a moment where their attention wanders, their mental model fades, their frustration builds. A tool that starts in 200ms feels like an extension of thought. A tool that starts in 2 seconds feels like a separate application.

Claude Code's startup is engineered to feel like the former, despite doing the work of the latter.

### The Three Phases of Startup

Claude Code's initialization divides into three distinct phases, each with different performance constraints:

**Phase 1: Pre-Import (0-1ms)**
Before any module evaluates, fire long-running subprocesses. This is the "launch the missiles" phase — you can't do anything useful yet, but you can start I/O operations that will complete by the time you need their results.

**Phase 2: Critical Path (~1-400ms)**
Everything between first import and first render. This is the bottleneck. Every millisecond here is a millisecond the user stares at a blank terminal. The goal: do the absolute minimum to render a working UI.

**Phase 3: Deferred Work (400ms+)**
After the UI is visible, fire background operations. The user is composing their first message — that's a 3-30 second window of "free" time where you can warm caches, start watchers, and fetch data without the user noticing.

This three-phase architecture is the key insight. You don't *eliminate* expensive initialization; you *move it* to a phase where it's invisible.

### The Measurement Discipline

You can't optimize what you can't measure. Claude Code embeds a profiling system that tracks every phase of startup:

- **Sampled logging**: 100% of internal users, 0.5% of external users automatically report startup phases to analytics
- **Detailed profiling**: Setting `CLAUDE_CODE_PROFILE_STARTUP=1` produces a full timeline with memory snapshots
- **Phase definitions**: Named spans computed from checkpoint pairs (e.g., `import_time` = `cli_entry` → `main_tsx_imports_loaded`)
- **Zero-cost when off**: The sampling decision is made once at module load. Non-sampled users pay zero overhead.

This isn't logging added after problems were found. It's instrumentation designed into the system from the beginning, so regressions are caught before they reach users.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 Phase 1: The Import-Time Side Effect Pattern

The very first lines of `main.tsx` execute a pattern you've probably been taught never to use: **import-time side effects**.

```typescript
// main.tsx, lines 1-20
// These side-effects must run before all other imports:
// 1. profileCheckpoint marks entry before heavy module evaluation begins
// 2. startMdmRawRead fires MDM subprocesses (plutil/reg query) so they run in
//    parallel with the remaining ~135ms of imports below
// 3. startKeychainPrefetch fires both macOS keychain reads (OAuth + legacy API
//    key) in parallel — isRemoteManagedSettingsEligible() otherwise reads them
//    sequentially via sync spawn inside applySafeConfigEnvironmentVariables()
//    (~65ms on every macOS startup)

import { profileCheckpoint } from './utils/startupProfiler.js';
profileCheckpoint('main_tsx_entry');

import { startMdmRawRead } from './utils/settings/mdm/rawRead.js';
startMdmRawRead();

import { startKeychainPrefetch } from './utils/secureStorage/keychainPrefetch.js';
startKeychainPrefetch();
```

Three things happen here, and the order is deliberate:

1. **`profileCheckpoint('main_tsx_entry')`** — Marks time zero. Every subsequent measurement is relative to this moment. This *must* come first, or you can't measure how long the remaining imports take.

2. **`startMdmRawRead()`** — On macOS, spawns `plutil` subprocesses to read MDM (Mobile Device Management) configuration plists. On Windows, spawns `reg query` for HKLM/HKCU registry reads. On Linux, this is a no-op. The key: these are *non-blocking spawns*. The processes start running in the OS, and the JavaScript event loop continues to the next import statement.

3. **`startKeychainPrefetch()`** — Spawns two `security find-generic-password` commands in parallel: one for OAuth tokens, one for the legacy API key. These would normally run sequentially during settings initialization, costing ~65ms. By firing them here, they overlap with the ~135ms of remaining imports.

Let's look at the keychain prefetch implementation:

```typescript
// utils/secureStorage/keychainPrefetch.ts (conceptual)
let prefetchPromise: Promise<void> | null = null;
let legacyApiKeyResult: { stdout: string } | null = null;
let oauthTokenResult: { stdout: string } | null = null;

export function startKeychainPrefetch(): void {
  if (process.platform !== 'darwin') return;  // No-op on non-macOS

  prefetchPromise = Promise.all([
    spawn('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'])
      .then(result => { oauthTokenResult = result }),
    spawn('security', ['find-generic-password', '-s', 'Claude Code', '-w'])
      .then(result => { legacyApiKeyResult = result }),
  ]).then(() => {});

  // 10-second timeout: if keychain is locked or slow, don't block forever
  setTimeout(() => { prefetchPromise = null }, KEYCHAIN_PREFETCH_TIMEOUT_MS);
}

export async function ensureKeychainPrefetchCompleted(): Promise<void> {
  if (prefetchPromise) await prefetchPromise;
}
```

The pattern: **fire-and-store-promise, await-later**. The promise is stored in module scope. When the settings system later needs keychain data, it calls `ensureKeychainPrefetchCompleted()` — which either returns immediately (if the prefetch finished during imports) or waits for the remaining time.

The MDM raw read follows the identical pattern but with additional sophistication:

```typescript
// utils/settings/mdm/rawRead.ts (conceptual)
export function startMdmRawRead(): void {
  // macOS: check existsSync(plistPath) before spawning
  // Avoids ~5ms spawn overhead on non-MDM machines
  for (const path of getMacOSPlistPaths()) {
    if (!existsSync(path)) continue;
    // Spawn plutil for each existing plist
    promises.push(spawn('plutil', ['-convert', 'json', '-o', '-', path]));
  }

  // Windows: spawn reg queries in parallel
  if (process.platform === 'win32') {
    promises.push(spawn('reg', ['query', 'HKLM\\...']));
    promises.push(spawn('reg', ['query', 'HKCU\\...']));
  }
}
```

Note the `existsSync()` guard on macOS: most machines don't have MDM plists, so this check prevents a pointless 5ms subprocess spawn. It's a micro-optimization, but at this stage of startup, every millisecond matters.

**The timeline looks like this:**

```
Time 0ms:    profileCheckpoint('main_tsx_entry')
Time 0ms:    startMdmRawRead() → spawn plutil/reg (non-blocking)
Time 1ms:    startKeychainPrefetch() → spawn 2x security (non-blocking)
Time 1ms:    Begin evaluating 200+ import statements...
             ├── [plutil running in OS] ─────────────┐
             ├── [security #1 running] ───────────┐  │
             ├── [security #2 running] ──────┐    │  │
             │                               │    │  │
Time 135ms:  All imports evaluated           │    │  │
             profileCheckpoint('imports_loaded')  │  │
Time 135ms:  preAction hook: await Promise.all([  │  │
               ensureMdmSettingsLoaded(),    ← ───┘──┘
               ensureKeychainPrefetchCompleted() ←─┘
             ])
Time ~135ms: Both promises already resolved! ~0ms wait.
```

The magic: by the time the application needs keychain and MDM data (~135ms after startup), the subprocesses have been running for 135ms in parallel with import evaluation. They typically complete in 30-65ms, so they're already done. The `await` resolves instantly.

**Without this pattern:** MDM + keychain reads would happen sequentially in `init()`, adding 65-150ms to the critical path. On every single startup. For every single user.

### 3.2 Phase 2: The Critical Path

After imports complete, the `main()` function begins the critical path — everything that must happen before the user sees a prompt.

#### Security Hardening (First Priority)

```typescript
// main.tsx, lines 585-607
export async function main() {
  profileCheckpoint('main_function_start');

  // SECURITY: Prevent Windows from executing commands from current directory
  process.env.NoDefaultCurrentDirectoryInExePath = '1';

  // Initialize warning handler early to catch warnings
  initializeWarningHandler();

  process.on('exit', () => { resetCursor(); });
  process.on('SIGINT', () => {
    if (process.argv.includes('-p') || process.argv.includes('--print')) return;
    process.exit(0);
  });
}
```

Three things happen before any feature logic:

1. **PATH hijack prevention** — On Windows, the OS searches the current directory for executables before PATH. Setting `NoDefaultCurrentDirectoryInExePath` prevents an attacker from placing a malicious `git.exe` in a repo that Claude Code would execute.

2. **Warning handler** — Suppresses Node.js internal warnings from being displayed to users (they're logged to analytics instead). The handler is idempotent and bounded (max 1,000 unique warnings tracked) to prevent memory leaks.

3. **Signal handlers** — Cursor reset on exit (otherwise the terminal cursor disappears if Claude Code crashes), and SIGINT handling with special logic for print mode (where a different handler manages graceful shutdown).

#### The `init()` Function: Orchestrating First-Time Setup

The `init()` function in `entrypoints/init.ts` is memoized — it runs exactly once, no matter how many times it's called. Its responsibilities:

```
init() orchestration:
  1. enableConfigs()           — Validate settings.json syntax
  2. applySafeConfigEnvVars()  — Apply subset of env vars before trust
  3. Apply CA certificates     — Before first TLS handshake (Bun caches certs!)
  4. setupGracefulShutdown()   — Register SIGINT/SIGTERM/SIGHUP handlers
  5. void populateOAuthAccount()   — Async, non-blocking
  6. void detectJetBrains()        — Async, populates cache
  7. void detectGitHubRepo()       — Async, for PR linking
  8. loadRemoteManagedSettings()   — Async, non-blocking
  9. recordFirstStartTime()
 10. Configure mTLS globally
 11. Configure HTTP agents (proxy + mTLS)
 12. API preconnect()              — TCP+TLS handshake overlaps with remaining init
 13. void initUpstreamProxy()      — CCR only, lazy import
 14. Windows shell setup
 15. Register LSP cleanup
 16. Register swarm cleanup
 17. Create scratchpad directory
```

Notice the pattern: items 5, 6, 7, 8, and 13 are `void` — fire-and-forget. They start running but don't block `init()` from completing. The results will be available by the time they're needed (typically the first API call).

Item 12 deserves special attention — **API preconnect**:

```typescript
// Conceptual: init.ts API preconnect
// Overlap TCP+TLS handshake (~100-200ms) with remaining handler work
apiPreconnect();
```

Opening a TLS connection to the Anthropic API involves DNS resolution, TCP handshake, and TLS negotiation — typically 100-200ms. By firing this during init, the connection is ready by the time the user submits their first message. The user never waits for the handshake.

#### The Six-Tier Settings Cascade

Claude Code's configuration isn't a single file. It's a six-tier cascade where each level can override the one below it:

```
Priority (highest → lowest):

1. flagSettings      — SDK inline settings (--settings flag or programmatic)
2. policySettings    — Admin-enforced (MDM, managed-settings.json, remote)
3. projectSettings   — .claude/settings.json (per-project)
4. localSettings     — .claude/settings.local.json (per-machine, gitignored)
5. userSettings      — ~/.claude/settings.json (global user prefs)
6. pluginSettings    — Plugin-injected defaults (lowest priority)
```

**Policy settings** use a "first source wins" strategy with their own priority chain:

```
Policy sources (first found wins):
1. Remote managed settings  — Enterprise SaaS (Anthropic-hosted)
2. MDM                      — HKLM/plist (admin-deployed)
3. File-based               — /etc/claude-code/managed-settings.json
                              + /etc/claude-code/managed-settings.d/*.json
4. HKCU                     — User-writable registry (Windows)
```

The file-based policy supports a **drop-in directory pattern** inspired by systemd and sudoers:

```
/etc/claude-code/
├── managed-settings.json          ← Base policy
└── managed-settings.d/
    ├── 10-otel-telemetry.json    ← Team A's telemetry policy
    ├── 20-security-rules.json    ← Security team's tool restrictions
    └── 30-model-defaults.json    ← Platform team's model settings
```

Files are sorted alphabetically and merged in order. This allows independent teams to ship policy fragments without editing a shared file — a pattern borrowed from decades of Unix administration wisdom.

**The caching strategy** prevents this complex cascade from being expensive:

| Cache Level | Scope | Stores | Invalidation |
|-------------|-------|--------|-------------|
| `sessionSettingsCache` | Merged result | Final settings + validation errors | Any source change |
| `perSourceCache` | Per-source | Individual source results (6 entries) | Source file write |
| `parseFileCache` | Per-file | Parsed JSON + validation | File content change |

All cache entries are **cloned before return** to prevent mutation-after-cache bugs. A subtle but critical detail: if consumer code mutates a returned settings object, the cached version must not be affected.

#### The Migration Pipeline

After `init()`, the migration system runs:

```typescript
// main.tsx, lines 325-352
const CURRENT_MIGRATION_VERSION = 11;

function runMigrations(): void {
  if (getGlobalConfig().migrationVersion !== CURRENT_MIGRATION_VERSION) {
    migrateAutoUpdatesToSettings();
    migrateBypassPermissionsAcceptedToSettings();
    migrateEnableAllProjectMcpServersToSettings();
    resetProToOpusDefault();
    migrateSonnet1mToSonnet45();
    migrateLegacyOpusToCurrent();
    migrateSonnet45ToSonnet46();
    migrateOpusToOpus1m();
    migrateReplBridgeEnabledToRemoteControlAtStartup();
    resetAutoModeOptInForDefaultOffer();     // feature-gated
    migrateFennecToOpus();                   // ant-only

    saveGlobalConfig(prev => ({
      ...prev,
      migrationVersion: CURRENT_MIGRATION_VERSION
    }));
  }
}
```

Every migration follows the same idempotent pattern:

```typescript
// Example: migrateSonnet45ToSonnet46.ts (conceptual)
export function migrateSonnet45ToSonnet46(): void {
  // 1. Guard clause: skip if not applicable
  const settings = getUserSettingsOnly();  // Read raw, not merged
  if (!settings?.model) return;
  if (!isSonnet45Model(settings.model)) return;

  // 2. Check subscription eligibility
  const subscription = getSubscriptionType();
  if (!['pro', 'max', 'team_premium'].includes(subscription)) return;

  // 3. Apply transformation atomically
  updateSettings({ model: 'sonnet' });  // 'sonnet' alias now resolves to 4.6

  // 4. Record timestamp for UI notification
  saveGlobalConfig(prev => ({
    ...prev,
    sonnet46MigrationTimestamp: Date.now()
  }));

  // 5. Log analytics event
  logEvent('tengu_migration_sonnet45_to_sonnet46');
}
```

Key properties of this design:

- **Idempotent**: Every migration checks if it's already been applied. Running the full set twice produces the same result.
- **Guard clause first**: The cheapest check (`if (!settings?.model) return`) comes before the expensive check (`getSubscriptionType()`).
- **Atomic version bump**: The version number only updates after *all* migrations complete. If the process crashes mid-migration, the entire set re-runs on next startup. This is safe because of idempotency.
- **Feature-gated**: Some migrations only run in internal builds (`migrateFennecToOpus`), controlled by compile-time feature flags.

### 3.3 The `setup()` Function: Session Initialization

After migrations, `setup()` prepares the session-specific state:

```typescript
// setup.ts, lines 56-67
export async function setup(
  cwd: string,
  permissionMode: PermissionMode,
  allowDangerouslySkipPermissions: boolean,
  worktreeEnabled: boolean,
  worktreeName: string | undefined,
  tmuxEnabled: boolean,
  customSessionId?: string | null,
  worktreePRNumber?: number,
  messagingSocketPath?: string,
): Promise<void> {
```

The function signature reveals the complexity — ten parameters covering every axis of session configuration. Let's trace the critical ordering:

```
setup() sequence:

  ┌─ 1. Node version check (≥18) — fail fast
  │
  ├─ 2. Custom session ID (if provided)
  │
  ├─ 3. UDS messaging server (Unix Domain Socket)
  │     Only if !bareMode or explicit --messaging-socket-path
  │     Awaited: server must be bound before hooks can use $CLAUDE_CODE_MESSAGING_SOCKET
  │
  ├─ 4. Teammate snapshot (swarm mode only)
  │     Captures current team state for reconnection
  │
  ├─ 5. Terminal backup restoration (interactive only)
  │     ├─ iTerm2: Check for interrupted setup, restore if found
  │     └─ Terminal.app: Same pattern
  │     Errors logged but never crash — defensive
  │
  ├─ 6. setCwd(cwd)  ← *** ORDERING CONSTRAINT ***
  │     MUST happen before anything that reads cwd
  │
  ├─ 7. captureHooksConfigSnapshot()  ← *** DEPENDS ON 6 ***
  │     Reads hooks from cwd-relative config
  │     Snapshot prevents hidden hook modifications during session
  │
  ├─ 8. initializeFileChangedWatcher(cwd)
  │     Watches files that hooks care about
  │
  └─ 9. Worktree creation (if --worktree)
        ├─ Verify git repo (or has WorktreeCreate hook)
        ├─ Resolve to main repo root
        ├─ Create worktree branch
        ├─ Create tmux session (if --tmux)
        └─ Switch cwd to worktree  ← changes cwd for session!
```

The comments in the source code shout the ordering constraints:

```typescript
// setup.ts, line 160-164
// IMPORTANT: setCwd() must be called before any other code that depends on the cwd
setCwd(cwd)

// IMPORTANT: Must be called AFTER setCwd() so hooks are loaded from the correct directory
captureHooksConfigSnapshot()
```

This is defensive programming at its best. The comments aren't explaining *what* the code does (that's obvious). They're explaining *why the order matters* — preventing future developers from accidentally reordering these calls and introducing a security bug.

The hooks snapshot is particularly important: it captures the hooks configuration at session start and **freezes it**. If someone modifies `.claude/hooks.json` during a session, the running session continues using the snapshot. This prevents a class of attacks where malicious hooks are injected after the user has granted trust.

### 3.4 Phase 3: Deferred Prefetches

After the REPL renders, `startDeferredPrefetches()` fires:

```typescript
// main.tsx, lines 388-431
export function startDeferredPrefetches(): void {
  // Skip in profiling mode or bare mode
  if (isEnvTruthy(process.env.CLAUDE_CODE_EXIT_AFTER_FIRST_RENDER) || isBareMode()) {
    return;
  }

  // Process-spawning prefetches (consumed at first API call)
  void initUser();                    // Fetch email
  void getUserContext();              // CLAUDE.md files, current date
  prefetchSystemContextIfSafe();      // Git status (only if trust established)
  void getRelevantTips();             // Contextual tips

  // Cloud credentials (environment-gated)
  if (isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)) {
    void prefetchAwsCredentialsAndBedRockInfoIfSafe();
  }
  if (isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX)) {
    void prefetchGcpCredentialsIfSafe();
  }

  // File counting (3-second timeout)
  void countFilesRoundedRg(getCwd(), AbortSignal.timeout(3000), []);

  // Analytics and feature flags
  void initializeAnalyticsGates();
  void prefetchOfficialMcpUrls();
  void refreshModelCapabilities();     // Fetch available models from API

  // File change detectors
  void settingsChangeDetector.initialize();
  if (!isBareMode()) {
    void skillChangeDetector.initialize();
  }

  // Event loop stall detector (internal only)
  if ("external" === 'ant') {
    void import('./utils/eventLoopStallDetector.js')
      .then(m => m.startEventLoopStallDetector());
  }
}
```

Every call is prefixed with `void` — fire-and-forget. None of these block. They all resolve into memoized caches that synchronous code can later read without waiting.

The **system context prefetch** has a trust gate:

```typescript
// main.tsx, lines 360-380
function prefetchSystemContextIfSafe(): void {
  if (getIsNonInteractiveSession()) {
    void getSystemContext();   // Trust is implicit in --print mode
    return;
  }

  const hasTrust = checkHasTrustDialogAccepted();
  if (hasTrust) {
    void getSystemContext();   // User already trusts this directory
  }
  // Otherwise: DON'T prefetch — git commands can execute arbitrary code
}
```

This is a subtle security consideration. Git supports hooks and configuration that execute arbitrary code (e.g., `core.fsmonitor`, `diff.external`). Running `git status` in an untrusted directory could execute malicious code. So the system only prefetches git context *after* the user has accepted the trust dialog. In non-interactive mode (`-p`), trust is implicit — the user explicitly chose to run Claude Code against this directory.

### 3.5 Bootstrap State: The 260-Field Session Singleton

The `bootstrap/state.ts` file manages a large singleton that tracks all session-level state:

```typescript
// bootstrap/state.ts (conceptual structure)
interface State {
  // Identity & Paths
  originalCwd: string;           // Where claude was invoked
  projectRoot: string | null;    // Git root or cwd
  cwd: string;                   // Current working directory (changes with worktrees)
  sessionId: UUID;               // Unique per session

  // Metrics (accumulators)
  totalCostUSD: number;
  totalAPIDuration: number;
  totalToolDuration: number;
  totalLinesAdded: number;
  totalLinesRemoved: number;
  modelUsage: Map<string, UsageCounters>;

  // Model Selection
  initialMainLoopModel: string | null;
  mainLoopModelOverride: string | null;

  // Telemetry (OpenTelemetry providers)
  meter: Meter | null;
  tracerProvider: TracerProvider | null;
  // ... 12 more telemetry fields

  // Features & Modes
  isInteractive: boolean;
  kairosActive: boolean;         // Assistant mode
  sessionBypassPermissionsMode: boolean;

  // ... ~260 fields total
}
```

The state is initialized once via `getInitialState()`:

```typescript
function getInitialState(): State {
  const rawCwd = process.cwd();
  const cwd = realpathSync(rawCwd).normalize('NFC');  // Unicode normalization!

  return {
    originalCwd: cwd,
    cwd,
    sessionId: randomUUID(),
    totalCostUSD: 0,
    totalAPIDuration: 0,
    // ... all fields initialized to zero/null/empty
  };
}
```

Note the `realpathSync().normalize('NFC')` call. This resolves symlinks *and* normalizes Unicode to NFC (Canonical Decomposition followed by Canonical Composition). On macOS, the filesystem can return paths in NFD form (where `é` is stored as `e` + combining accent), which breaks string comparison with user-provided paths. Normalizing to NFC at the boundary prevents an entire class of path-matching bugs.

Access is controlled through getter/setter pairs:

```typescript
export function getCwd(): string { return state.cwd; }
export function setCwd(cwd: string): void { state.cwd = cwd; }
export function getSessionId(): UUID { return state.sessionId; }
```

This encapsulation isn't bureaucratic — it enables tracing. If you need to find every place that changes the working directory, you grep for `setCwd(`. Without setters, you'd need to track every mutation of `state.cwd` — much harder to audit.

### 3.6 Early Input Capture: Saving Keystrokes During Boot

A detail that reveals deep UX thinking: the **early input system**.

```typescript
// utils/earlyInput.ts (conceptual)
let buffer = '';

export function startCapturingEarlyInput(): void {
  if (!process.stdin.isTTY) return;  // Non-interactive, skip

  process.stdin.setRawMode(true);
  process.stdin.on('readable', () => {
    while (true) {
      const chunk = process.stdin.read();
      if (!chunk) break;

      for (const byte of chunk) {
        if (byte === 3) process.exit(130);           // Ctrl+C: exit immediately
        if (byte === 4) { stopCapturing(); return; } // Ctrl+D: EOF
        if (byte === 127 || byte === 8) {            // Backspace
          buffer = buffer.slice(0, -lastGrapheme(buffer).length);
          continue;
        }
        if (isEscapeSequence(byte)) continue;        // Arrow keys, etc.
        buffer += String.fromCharCode(byte);
      }
    }
  });
}
```

When the user types `claude fix the auth bug`, their fingers don't wait for the prompt. They start typing immediately. Without early input capture, those keystrokes would be lost during the 200-400ms of initialization. The early input system captures them in raw mode, handles control characters correctly (Ctrl+C still exits, backspace works), and injects the buffer into the REPL once it's ready.

The `lastGrapheme()` call for backspace is noteworthy — it handles Unicode correctly. If the user typed an emoji (which is a multi-byte grapheme cluster), pressing backspace removes the entire emoji, not just the last byte.

### 3.7 Graceful Shutdown: The Inverse of Startup

Shutdown is startup's mirror image, and Claude Code treats it with equal seriousness:

```typescript
// utils/gracefulShutdown.ts (conceptual sequence)
async function gracefulShutdown(exitCode, reason): Promise<void> {
  // 1. Terminal cleanup FIRST (synchronous, before anything async)
  //    - Disable mouse tracking
  //    - Exit alternate screen
  //    - Disable extended key reporting
  //    - Show cursor
  //    - Clear status line
  cleanupTerminalModes();

  // 2. Print resume hint (if interactive session with persistence)
  printResumeHint();  // "Resume with: claude --resume abc123"

  // 3. Run registered cleanup functions (2s timeout)
  await runCleanupFunctions();

  // 4. Execute SessionEnd hooks (user-configured timeout, capped at 1.5s)
  await runSessionEndHooks();

  // 5. Startup performance report (if profiling enabled)
  logStartupPerf();

  // 6. Analytics flush (500ms cap — NEVER block shutdown for analytics)
  await flushAnalytics();

  // 7. Force exit
  process.exit(exitCode);
}

// Failsafe: guarantees exit even if cleanup hangs
setTimeout(() => process.kill(process.pid, 'SIGKILL'),
  Math.max(5000, hookTimeout + 3500));
```

The ordering here is as deliberate as startup's:

1. **Terminal cleanup is synchronous** — uses `writeSync` to guarantee the terminal is restored even if the event loop is stuck. A corrupted terminal state (hidden cursor, stuck in alternate screen) is worse than a slow shutdown.

2. **Resume hint before async work** — the user needs to see `claude --resume abc123` before the process exits. If cleanup hangs, they still have the information.

3. **Analytics flush is capped at 500ms** — analytics must *never* block shutdown. Lost analytics events are acceptable; a hanging terminal is not.

4. **SIGKILL failsafe** — a `setTimeout` guarantees the process dies even if hooks, cleanup, or analytics are stuck. The budget is `max(5 seconds, hook timeout + 3.5 seconds)`.

The orphan detection system adds another layer of resilience:

```typescript
// Periodic check (30s interval) for revoked TTY file descriptors
// If parent process dies, TTY becomes invalid → trigger shutdown
setInterval(() => {
  if (isTtyRevoked()) gracefulShutdown(1, 'orphan_detected');
}, 30000).unref();  // .unref() so the interval doesn't keep the process alive
```

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Fire-and-Store-Promise, Await-Later
- **Where:** `keychainPrefetch.ts`, `mdm/rawRead.ts`, `init.ts` (API preconnect)
- **What:** Start an async operation, store its Promise in module scope, await it when the result is needed
- **Why:** Overlaps I/O with computation. The subprocess runs while JavaScript evaluates imports.
- **When to use:** Any expensive I/O (subprocess spawn, network request, disk read) where the result isn't needed immediately
- **When NOT to use:** When the result is needed at the call site (no overlap opportunity)

### Pattern 2: Three-Phase Initialization (Pre-Import / Critical / Deferred)
- **Where:** The entire startup sequence (`main.tsx` → `init()` → `setup()` → `startDeferredPrefetches()`)
- **What:** Divide initialization into "fire I/O", "minimum for first render", and "everything else"
- **Why:** Minimizes time-to-first-render while still performing comprehensive initialization
- **When to use:** Any application where startup speed matters and there's a natural "user is idle" window after initial render
- **When NOT to use:** Headless/batch applications where there's no user to wait for

### Pattern 3: Idempotent Migration Pipeline with Version Guard
- **Where:** `main.tsx:325-352`, `migrations/`
- **What:** Numbered version, all migrations run, version bumps atomically after completion
- **Why:** Safe restart recovery — if process crashes mid-migration, the full set re-runs
- **When to use:** Any application with persistent user configuration that evolves over time
- **When NOT to use:** Ephemeral state that's recreated on every launch

### Pattern 4: Six-Tier Settings Cascade with First-Source-Wins Policy
- **Where:** `utils/settings/settings.ts`
- **What:** Multiple configuration sources merged in priority order, with policy settings using first-source-wins
- **Why:** Supports enterprise administration (MDM), team standards (project settings), and personal preferences (user settings) simultaneously
- **When to use:** Enterprise-grade applications where multiple stakeholders need to control configuration
- **When NOT to use:** Simple tools where a single config file suffices

### Pattern 5: Drop-In Configuration Directory
- **Where:** Policy settings loading (`managed-settings.d/*.json`)
- **What:** Base config file + directory of fragments, sorted alphabetically, merged in order
- **Why:** Independent teams can ship policy fragments without editing a shared file
- **When to use:** When multiple teams or systems need to contribute configuration independently
- **When NOT to use:** When you have a single source of configuration truth

### Pattern 6: Hooks Snapshot Freezing
- **Where:** `setup.ts:165-169`, `utils/hooks/hooksConfigSnapshot.ts`
- **What:** Capture hooks config at session start, use the snapshot for the entire session
- **Why:** Prevents runtime hook injection attacks and ensures consistent behavior
- **When to use:** Any plugin/hook system where configuration changes could be security-sensitive
- **When NOT to use:** When hot-reloading hooks is an explicit feature requirement

### Pattern 7: Unicode NFC Boundary Normalization
- **Where:** `bootstrap/state.ts` in `getInitialState()`
- **What:** `realpathSync(cwd).normalize('NFC')` at the boundary
- **Why:** macOS filesystems can return NFD-encoded paths; NFC normalization prevents path comparison bugs
- **When to use:** Any path handling on macOS, or any system that accepts paths from multiple sources
- **When NOT to use:** Systems that only run on Linux (ext4 is byte-transparent) or Windows (NTFS normalizes internally)

### Pattern 8: Bounded Warning Deduplication
- **Where:** `utils/warningHandler.ts`
- **What:** Map of `"warning_name: first_50_chars"` → count, capped at 1,000 entries
- **Why:** Prevents memory leaks from repeated warnings while still tracking occurrences
- **When to use:** Any long-running application that intercepts warnings or errors
- **When NOT to use:** Short-lived scripts where memory pressure isn't a concern

### Pattern 9: Timeout-Guarded Subprocess Prefetch
- **Where:** `keychainPrefetch.ts` (10s timeout), `mdm/rawRead.ts` (configurable timeout)
- **What:** Prefetched subprocess has a hard timeout; on expiry, fall back to synchronous path
- **Why:** Locked keychains, slow MDM servers, or hung subprocesses must not block startup forever
- **When to use:** Any subprocess prefetch where the fallback path (synchronous execution) is acceptable
- **When NOT to use:** When there is no fallback — then you must wait

### Pattern 10: Failsafe Exit Timer
- **Where:** `gracefulShutdown.ts` (SIGKILL timeout)
- **What:** A `setTimeout` guarantees process death even if cleanup hangs
- **Why:** A hung process is worse than an unclean exit. Users should never have to `kill -9` manually.
- **When to use:** Any application with cleanup hooks that could potentially hang
- **When NOT to use:** Applications where data corruption from forced exit is worse than hanging

---

## 5. BEST PRACTICES DERIVED

### 1. Divide Initialization Into Three Phases
**The principle:** Pre-import (fire I/O), critical path (minimum for first render), deferred (everything else after render).
**The evidence:** Import-time side effects overlap 65-150ms of subprocess I/O with module evaluation. Deferred prefetches warm a dozen caches while the user types.
**The application:** Identify your first-render critical path. Anything not on it should be deferred. Anything that *can* start before it should be pre-imported.

### 2. Profile Before You Optimize, Then Keep Profiling
**The principle:** Embed profiling instrumentation from the start, with both sampled production reporting and detailed local debugging.
**The evidence:** `profileCheckpoint()` markers at 12+ phases. 100% internal / 0.5% external sampling. Zero-cost when disabled.
**The application:** Add a startup profiler before you write your second module. Make it cheap enough to run in production. Alert on regressions.

### 3. Build Configuration Migration Infrastructure in V1
**The principle:** Your config schema will change. Build the migration runner before you ship.
**The evidence:** 11 migrations covering model renames, feature renames, settings restructuring — all transparent to users.
**The application:** Version your config from day one. Write idempotent migration functions. Bump the version atomically after all migrations complete.

### 4. Use Ordered Initialization with Documented Constraints
**The principle:** When initialization order matters, document *why* at the call site, not in a separate document.
**The evidence:** `// IMPORTANT: setCwd() must be called before any other code that depends on the cwd` — inline, unmissable, at the exact point where order matters.
**The application:** Every ordering constraint should be a comment at the code site. Not in a README. Not in a wiki. At the line of code where swapping order would break things.

### 5. Cache at Multiple Levels With Clone-Before-Return
**The principle:** Multi-level caching eliminates redundant work, but returned values must be cloned to prevent mutation-after-cache bugs.
**The evidence:** Three-level settings cache (session, per-source, per-file) with clone before every return.
**The application:** Design your cache levels to match your access patterns. Always clone mutable objects before returning from cache.

### 6. Capture Keystrokes During Startup
**The principle:** Users don't wait for your prompt. Capture their input from the moment the process starts.
**The evidence:** `earlyInput.ts` captures raw keystrokes during the ~400ms initialization window, injecting them into the REPL when ready.
**The application:** If your application has any startup delay and a text input, implement early input capture. Handle control characters correctly, especially Ctrl+C and backspace.

### 7. Make Shutdown as Deliberate as Startup
**The principle:** Terminal cleanup must be synchronous and first. Analytics must be capped. A failsafe timer must guarantee exit.
**The evidence:** `gracefulShutdown()` restores terminal state with `writeSync` before any async work. Analytics flush is capped at 500ms. SIGKILL timer guarantees exit.
**The application:** Design your shutdown sequence in reverse priority: what must the user see? (Resume hint.) What must be restored? (Terminal state.) What would be nice? (Analytics flush.) Put hard timeouts on everything optional.

### 8. Guard Security-Sensitive Operations With Trust Checks
**The principle:** Don't run operations that could execute arbitrary code until the user has established trust.
**The evidence:** `prefetchSystemContextIfSafe()` only runs git commands after the trust dialog has been accepted, because git hooks can execute arbitrary code.
**The application:** Audit your initialization for operations that interact with user-controlled files. Gate them on trust establishment, not just "the function is ready to call."

---

## 6. NON-TECHNICAL TRANSLATION

### The Restaurant Kitchen Analogy

Imagine a high-end restaurant during the dinner rush. A party of four walks in. Here's what happens in the next 30 seconds:

**Phase 1: While the host is walking them to the table (pre-import)**
The kitchen fires off three prep orders simultaneously:
- Start heating the bread oven (keychain prefetch — warming up authentication)
- Begin reducing tonight's sauce (MDM read — loading admin configuration)
- Chill the dessert plates (profile checkpoint — starting the measurement clock)

None of these are for the party's specific order. They're general prep that overlaps with dead time.

**Phase 2: Taking the drink order (critical path)**
The waiter arrives at the table. This is the critical moment — the guests are paying attention. The waiter:
- Confirms the reservation (validate Node version, check trust)
- Reads the specials (load settings from six sources)
- Checks for dietary restrictions (apply security configurations)
- Hands them menus (render the UI — the prompt appears)

Everything here is essential. You can't skip anything. You do it as fast as possible.

**Phase 3: While they decide what to order (deferred prefetches)**
Now the guests are reading the menu — they don't need the waiter. Behind the scenes:
- The sommelier starts pulling wines that pair with tonight's menu (fetch model capabilities)
- The sous chef preps garnishes (count files in the repo)
- The busboy fills water glasses (initialize file watchers)
- The manager checks the loyalty database for this guest (load user context, tips)

All of this happens invisibly. By the time the guests order, everything is staged and ready.

**The migration system** is like updating the menu. The restaurant chain has changed the name of a dish (Sonnet 4.5 → Sonnet 4.6). Every location needs to update their menus, but they have to do it *without* confusing regulars who remember the old name. The migration system handles this: it checks each menu (config), updates the name if it's still the old one, and marks the update as done so it doesn't redo it tomorrow.

**Graceful shutdown** is like closing time. The kitchen:
1. Turns the lights up slightly so guests notice (restore terminal state — synchronous, first)
2. Gives guests their check with a comment card (print resume hint)
3. Cleans the prep stations (run cleanup functions)
4. Locks the doors (exit process)
5. A security guard checks 5 minutes later that everyone left (SIGKILL failsafe)

---

## 7. CONNECTIONS

### To Previous Lesson
Lesson 1 showed the 30,000-foot architecture. This lesson zooms in on the first 500ms of that architecture coming to life. The "execution flow" diagram from Lesson 1, Section 3.7 begins *after* everything we covered here. Lesson 2 is the prelude — everything that happens before the first user message enters the loop.

### To Future Lessons
- **Lesson 3 (State Management)** will explore the `AppState` store and its React integration — the 35-line store mentioned in Lesson 1, now seen in context with the 260-field bootstrap state from this lesson
- **Lesson 4 (The Type System)** will examine how `DeepImmutable`, branded types, and Zod schemas create the type-level architecture we've seen hinted at in the settings cascade
- **Lesson 9 (The Query Loop)** will pick up where initialization leaves off — the first time `query()` is called, using all the prefetched context
- **Lesson 18 (Performance Engineering)** will revisit startup optimization as part of a broader performance strategy

### Similar Patterns in Other Systems
- **Chrome's startup**: Uses a similar three-phase approach with "early tasks" (pre-profile), "browser process tasks" (critical), and "deferred tasks" (post-first-paint). The Chromium source has `startup_task_runner.cc` with explicit phase annotations.
- **VS Code's activation**: Extensions use `activationEvents` to defer loading until needed — similar to Claude Code's deferred prefetches.
- **systemd**: The drop-in directory pattern (`managed-settings.d/`) is directly inspired by systemd's configuration fragments.
- **PostgreSQL**: Uses a numbered migration system with idempotent scripts, similar to Claude Code's migration pipeline.

---

## 8. DISCUSSION QUESTIONS

1. **The ethics of import-time side effects**: The JavaScript community has a strong convention against import-time side effects. Claude Code deliberately violates this for performance. Is this justified? What guardrails would you add to prevent this pattern from becoming an unmaintainable mess as the team grows?

2. **Six-tier settings cascade**: Is six tiers too many? At what point does configuration complexity become a liability rather than a feature? How would you debug a settings value that's being unexpectedly overridden by a higher-priority source?

3. **Trust and git**: The system delays git operations until trust is established because git hooks can execute arbitrary code. But Claude Code *itself* is an AI that executes arbitrary code. How do you reason about trust boundaries when the tool's purpose is to execute things?

4. **The 35-line store vs. 260-field state**: The AppState store is 35 lines; the bootstrap state is 260 fields. Should bootstrap state be managed by the store instead? What are the tradeoffs of having two separate state management approaches?

5. **Startup profiling as a culture**: Claude Code profiles startup in production (0.5% of external users). Is this the right tradeoff between data collection and user privacy? How would you communicate this to users?

---

## 9. HANDS-ON EXERCISE

### Exercise: Build a Startup Profiler

**Time:** 45-60 minutes

**Part 1: Trace the checkpoints**
1. Search the codebase for all `profileCheckpoint(` calls
2. List them in execution order
3. For each pair of adjacent checkpoints, describe what happens between them
4. Draw a timeline diagram showing which operations overlap

```bash
# Hint: use this to find all checkpoints
grep -rn "profileCheckpoint(" <claude-code-source>/ \
  --include="*.ts" --include="*.tsx" | head -40
```

**Part 2: Map the prefetch pattern**
1. Find every instance of the "fire-and-store-promise, await-later" pattern:
   - Search for functions that start with `start` or `prefetch` in `main.tsx`
   - Find their corresponding `ensure` or `await` calls
2. For each pair, estimate the overlap: how much time does the prefetch save?
3. Identify any prefetches that could be added but aren't currently implemented

**Part 3: Analyze the migration pipeline**
1. Read 3 migration files from `migrations/`
2. For each, identify:
   - The guard clause (what prevents re-execution?)
   - The transformation (what changes?)
   - The analytics event (what gets logged?)
3. Write a new (hypothetical) migration that renames a settings key. Follow the established pattern.

**Part 4: Build a minimal startup profiler**
Write a 30-line TypeScript module that:
- Records checkpoints with names and timestamps
- Computes phase durations from checkpoint pairs
- Outputs a formatted timeline on `process.exit`
- Has zero overhead when disabled (environment variable check at module load)

Compare your implementation with `utils/startupProfiler.ts`. What did you miss?

---

## 10. KEY TAKEAWAYS

- **Startup divides into three phases**: pre-import (fire I/O), critical path (minimum for render), and deferred (background work after render). This is the single most important performance pattern.

- **Import-time side effects are a power tool**: Spawning subprocesses during module evaluation can overlap 65-150ms of I/O with the ~135ms of import parsing. Use deliberately, document thoroughly.

- **The fire-and-store-promise pattern** enables concurrent initialization: start an operation, store its Promise, await it only when the result is actually needed. Most of the time, it's already resolved.

- **Configuration management is its own engineering domain**: A six-tier cascade, three-level cache, drop-in directory support, and clone-before-return semantics are the price of supporting enterprise administration alongside personal preferences.

- **Migration systems must be idempotent**: Every migration checks if it's already applied. The version only bumps after all complete. If the process crashes mid-migration, the full set safely re-runs.

- **Ordering constraints must be documented at the code site**: Comments like `// IMPORTANT: setCwd() must be called before...` prevent future developers from introducing sequencing bugs.

- **Shutdown is the reverse of startup**: Terminal restoration is synchronous and first. Cleanup is timeout-bounded. A SIGKILL failsafe guarantees exit. Analytics must *never* block shutdown.

- **Early input capture prevents keystroke loss**: Users start typing before your prompt appears. Capturing raw input during initialization and injecting it later is a small detail that makes the tool feel responsive.

---

*Next lesson: **Lesson 3: State Management — The Nervous System of the Application**, where we'll explore the 35-line store, the DeepImmutable pattern, React Context integration, and how 146 components coordinate through a single source of truth.*
