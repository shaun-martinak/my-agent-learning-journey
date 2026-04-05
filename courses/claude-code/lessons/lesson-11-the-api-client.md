# Lesson 11: The API Client — Talking to the Model

**Module III: The Query Engine & LLM Orchestration**
**Core Question:** How do you build a reliable, multi-provider API client for LLM inference?

---

## 1. OPENING HOOK

Every sophisticated feature in Claude Code — the tool loop, the agent hierarchy, the permission system, the context management — eventually reduces to a single operation: sending a structured prompt to an LLM and receiving a structured response. That operation sounds trivial. It is not. The prompt must be authenticated against one of four cloud providers, each with its own credential lifecycle. The request must survive rate limits, transient failures, stale connections, and capacity cascades without amplifying the outage. The response must be streamed token-by-token while simultaneously tracking costs, detecting prompt cache invalidation, and adjusting parameters for the next attempt. And all of this must happen across a retry loop that can run for hours in unattended mode, yielding heartbeat signals to prevent infrastructure from killing the process.

The API client layer in Claude Code is not a thin wrapper around an HTTP library. It is a miniature distributed systems client, handling the same classes of problems — authentication rotation, circuit breaking, backpressure, observability — that you would find in a production microservices mesh. The difference is that the "service" it calls costs between $0.30 and $150 per million tokens, the latency is measured in seconds rather than milliseconds, and a single misclassified error can waste the user's entire budget or leave them staring at a frozen terminal.

This lesson dissects the complete API client stack: from the multi-provider SDK factory that instantiates the correct client for Anthropic's direct API, AWS Bedrock, Google Vertex AI, or Azure Foundry, through the retry orchestrator that distinguishes seventeen categories of failure, to the prompt cache break detector that hashes every component of the request to explain why your $50 cache just evaporated. Along the way, we will encounter some of the most pragmatic engineering in the codebase — code that accepts the messy reality of cloud APIs and builds reliability from disciplined classification of failure modes.

---

## 2. CONCEPTUAL FOUNDATION

### The Four-Provider Problem

Claude Code is not a single-provider application. Enterprises deploy Claude through AWS Bedrock, Google Vertex AI, or Azure Foundry, each with fundamentally different authentication mechanisms. Bedrock uses AWS IAM credentials with session tokens that expire. Vertex AI uses Google Cloud OAuth with application-default credentials that require periodic refresh. Foundry uses Azure AD tokens obtained through `DefaultAzureCredential`, which itself is an abstraction over a dozen authentication strategies. And the direct Anthropic API uses either static API keys or OAuth tokens with refresh flows. A single `getAnthropicClient()` function must produce a correctly configured SDK client for any of these providers, with the right credentials, the right region, and the right headers — and it must do so on every request, because credentials can expire between calls.

### The Retry Taxonomy

Not all errors are equal, and treating them as equal is the single most common mistake in API client design. A 429 rate limit from a pay-as-you-go customer should be retried; a 429 from a Max subscriber hitting their five-hour window should not (the wait could be hours). A 529 overloaded error on a foreground query should be retried up to three times before falling back to a smaller model; a 529 on a background title-generation query should be dropped immediately to avoid amplifying a capacity cascade. A 401 on a direct API call means "bad key, stop retrying"; a 401 in Claude Code Remote means "transient JWT blip, definitely retry." A connection reset (ECONNRESET) means the keep-alive socket went stale and should be replaced. The retry system must classify each of these cases correctly, because the wrong retry strategy is worse than no retry strategy — it either wastes the user's time and money or turns a temporary outage into a permanent one.

### The Cache Economy

Anthropic's prompt cache is one of the most significant cost optimizations available to API consumers. Cache reads cost 90% less than fresh input tokens. For Claude Code, where the system prompt and tool schemas alone consume tens of thousands of tokens, cache hits can reduce the cost of a session from dollars to cents. But the cache is fragile. It is keyed on a prefix match: any change to the system prompt, tool schemas, model identifier, beta headers, effort configuration, or cache control directives invalidates the entire cache. The prompt cache break detection system exists because these invalidations were happening silently — users would see their costs spike with no explanation. The detector hashes every component of the request before and after each API call, compares the cache read tokens, and emits a diagnostic event explaining exactly what changed.

### The Streaming Contract

Claude Code does not wait for complete responses. Every API call streams token-by-token, and the streaming contract imposes its own error-handling complexity. A 529 overloaded error can arrive mid-stream, after thousands of tokens have already been displayed. The error might not carry a proper HTTP status code — the SDK sometimes wraps it in a generic error with only the string `"type":"overloaded_error"` in the message. The client must detect this substring, classify it as a 529, and decide whether to retry or fall back, all while the user is watching partial output appear on screen.

### Cost as a First-Class Concern

LLM inference has a unique property among API services: the cost is non-trivial and highly variable. A single Claude Code session can cost anywhere from $0.05 to $50+ depending on the model, context size, and number of turns. The cost tracking system must compute per-token costs using model-specific pricing tiers (ranging from $0.80/Mtok for Haiku 3.5 input to $150/Mtok for Opus 4.6 fast-mode output), aggregate across all models used in a session, persist across session interruptions, and present the total to the user at exit. Cost is not just accounting — it drives architectural decisions like auto-compaction thresholds, model selection defaults, and cache optimization strategies.

---

## 3. DEEP DIVE — CODE WALKTHROUGH

### 3.1 The Client Factory: Four Providers, One Interface

The `getAnthropicClient()` function in `services/api/client.ts` is a factory that returns an `Anthropic` SDK client configured for whichever provider the user has selected. The dispatch is controlled by environment variables:

```typescript
// services/api/client.ts (lines 88-100)
export async function getAnthropicClient({
  apiKey,
  maxRetries,
  model,
  fetchOverride,
  source,
}: {
  apiKey?: string
  maxRetries: number
  model?: string
  fetchOverride?: ClientOptions['fetch']
  source?: string
}): Promise<Anthropic> {
```

The function begins by constructing a shared argument object (`ARGS`) that every provider variant receives: default headers including session IDs and user-agent strings, a configurable timeout (defaulting to 600 seconds), proxy settings, and an optional fetch override. Then it enters a provider-selection cascade:

```typescript
// services/api/client.ts (lines 153-189) — Bedrock path
if (isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)) {
  const { AnthropicBedrock } = await import('@anthropic-ai/bedrock-sdk')
  const awsRegion =
    model === getSmallFastModel() &&
    process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
      ? process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
      : getAWSRegion()
  // ...credential resolution...
  return new AnthropicBedrock(bedrockArgs) as unknown as Anthropic
}
```

Three critical design decisions are visible here. First, the provider-specific SDKs are **dynamically imported** (`await import(...)`) rather than statically required. This means users who never touch Bedrock never pay the cost of loading `@anthropic-ai/bedrock-sdk`, `@azure/identity`, or `google-auth-library`. Second, each provider SDK is cast to `Anthropic` with a comment that candidly admits: "we have always been lying about the return type." The Bedrock, Vertex, and Foundry SDKs do not support all Anthropic SDK features (batching, model listing), but for the `messages.create()` path that Claude Code uses, the polymorphism holds. Third, the Bedrock path supports **per-model region overrides** — Haiku can be routed to a different AWS region than Opus, reflecting the reality that model availability varies by region.

The Vertex path is the most complex, with extensive logic to avoid a 12-second metadata server timeout when running outside GCP:

```typescript
// services/api/client.ts (lines 250-288) — Vertex credential fallback
const hasProjectEnvVar =
  process.env['GCLOUD_PROJECT'] ||
  process.env['GOOGLE_CLOUD_PROJECT'] || ...

const googleAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)
  ? ({ getClient: () => ({ getRequestHeaders: () => ({}) }) } as unknown as GoogleAuth)
  : new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      ...(hasProjectEnvVar || hasKeyFile
        ? {}
        : { projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID }),
    })
```

The `projectId` fallback is only provided when no other project discovery method is available. The comments explain the risk: if the auth project differs from the API target project, billing and audit could be misdirected. This is the kind of defensive comment that saves someone a painful debugging session six months later.

### 3.2 Authentication: OAuth, API Keys, and the Managed Context

Authentication is handled by a layered system in `utils/auth.ts`. The top-level decision is whether "Anthropic auth" (OAuth) is enabled, determined by `isAnthropicAuthEnabled()`:

```typescript
// utils/auth.ts (lines 100-149)
export function isAnthropicAuthEnabled(): boolean {
  if (isBareMode()) return false
  if (process.env.ANTHROPIC_UNIX_SOCKET) {
    return !!process.env.CLAUDE_CODE_OAUTH_TOKEN
  }
  const is3P = isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
               isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
               isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)
  // ...check for external API keys, auth tokens, apiKeyHelper...
  const shouldDisableAuth = is3P ||
    (hasExternalAuthToken && !isManagedOAuthContext()) ||
    (hasExternalApiKey && !isManagedOAuthContext())
  return !shouldDisableAuth
}
```

The `isManagedOAuthContext()` check is crucial. Claude Code Remote (CCR) and Claude Desktop sessions provide OAuth tokens externally — they should never fall back to the user's `~/.claude/settings.json` API key configuration. Without this guard, a user who configures a personal API key in their terminal would have every Claude Desktop session silently use that key, potentially from the wrong organization.

The auth token source is determined by a priority waterfall in `getAuthTokenSource()`: environment variables (`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`), file descriptors (for CCR subprocess inheritance), the `apiKeyHelper` command, the macOS Keychain, and finally stored OAuth tokens from `/login`. Each source has distinct refresh semantics — OAuth tokens expire and can be refreshed; API keys from environment variables are static; tokens from `apiKeyHelper` are cached with a 5-minute TTL and re-fetched by executing the helper command.

Before every API call, the client factory calls `checkAndRefreshOAuthTokenIfNeeded()`, which checks whether the current OAuth access token has expired and performs a refresh using the stored refresh token. This happens transparently — the user never sees an auth interruption unless the refresh token itself has been revoked.

### 3.3 The Retry Orchestrator: An AsyncGenerator of Errors

The `withRetry` function in `services/api/withRetry.ts` is the most architecturally interesting component in the API client layer. It is declared as an **async generator**:

```typescript
// services/api/withRetry.ts (lines 170-178)
export async function* withRetry<T>(
  getClient: () => Promise<Anthropic>,
  operation: (client: Anthropic, attempt: number, context: RetryContext) => Promise<T>,
  options: RetryOptions,
): AsyncGenerator<SystemAPIErrorMessage, T> {
```

The async generator signature is not an accident. Between retry attempts, `withRetry` needs to communicate status back to the caller — "I'm retrying in 5 seconds because of a 529" — without terminating the retry loop. A regular async function cannot do this. An async generator can `yield` intermediate status messages while continuing to loop, and eventually `return` the final result. The caller (`for await...of`) receives the status messages as they arrive and the final result when the generator completes.

The retry logic classifies errors through a cascade of seventeen checks:

1. **User abort** (signal.aborted) — throw immediately, never retry
2. **Mock rate limits** (internal testing) — throw immediately
3. **Fast mode 429/529 with short retry-after** (<20s) — wait and retry with fast mode active to preserve cache
4. **Fast mode 429/529 with long retry-after** (>20s) — enter cooldown, switch to standard speed
5. **Fast mode overage rejection** — permanently disable fast mode
6. **Fast mode "not enabled" error** — permanently disable fast mode
7. **Background 529** — drop immediately (no retry amplification)
8. **Consecutive 529s exceeding MAX_529_RETRIES (3)** — trigger model fallback if configured
9. **Repeated 529s for external users** — throw with user-facing message
10. **Persistent retry mode 429/529** — retry indefinitely with increasing backoff
11. **AWS credential errors** — clear cache and retry
12. **GCP credential errors** — clear cache and retry
13. **OAuth 401** — refresh token and retry
14. **OAuth 403 "token revoked"** — refresh token and retry
15. **Context overflow 400** — adjust max_tokens and retry
16. **Stale connection (ECONNRESET/EPIPE)** — disable keep-alive and retry
17. **Server 5xx** — standard exponential backoff

The **persistent retry mode** deserves special attention. Enabled via `CLAUDE_CODE_UNATTENDED_RETRY` for CI/CD and headless sessions, it retries 429 and 529 errors indefinitely with exponential backoff capped at 5 minutes and an absolute cap of 6 hours. During long waits, it chunks the sleep into 30-second heartbeat intervals, yielding status messages at each interval:

```typescript
// services/api/withRetry.ts (lines 489-512)
let remaining = delayMs
while (remaining > 0) {
  if (options.signal?.aborted) throw new APIUserAbortError()
  if (error instanceof APIError) {
    yield createSystemAPIErrorMessage(error, remaining, reportedAttempt, maxRetries)
  }
  const chunk = Math.min(remaining, HEARTBEAT_INTERVAL_MS)
  await sleep(chunk, options.signal, { abortError })
  remaining -= chunk
}
if (attempt >= maxRetries) attempt = maxRetries  // clamp to prevent for-loop termination
```

The heartbeat mechanism exists because infrastructure watchdogs (container orchestrators, CI runners) will kill processes that produce no output. Each yield pushes a `SystemAPIErrorMessage` through the async generator, which surfaces as stdout activity via the QueryEngine.

### 3.4 The Backoff Calculator

The retry delay is computed by `getRetryDelay()`, which implements exponential backoff with jitter:

```typescript
// services/api/withRetry.ts (lines 530-548)
export function getRetryDelay(
  attempt: number,
  retryAfterHeader?: string | null,
  maxDelayMs = 32000,
): number {
  if (retryAfterHeader) {
    const seconds = parseInt(retryAfterHeader, 10)
    if (!isNaN(seconds)) {
      return seconds * 1000
    }
  }
  const baseDelay = Math.min(
    BASE_DELAY_MS * Math.pow(2, attempt - 1),
    maxDelayMs,
  )
  const jitter = Math.random() * 0.25 * baseDelay
  return baseDelay + jitter
}
```

The `retry-after` header from the server takes absolute precedence — the server knows its own capacity better than any client-side heuristic. When no header is present, the function uses standard exponential backoff: 500ms, 1s, 2s, 4s, ... up to the 32-second cap, plus 0-25% random jitter to decorrelate retries from multiple clients. For persistent mode, the cap is raised to 5 minutes.

For 429 rate limits with window-based resets (e.g., a Max subscriber's 5-hour limit), the client reads the `anthropic-ratelimit-unified-reset` header containing a Unix timestamp and calculates the exact delay:

```typescript
// services/api/withRetry.ts (lines 814-822)
function getRateLimitResetDelayMs(error: APIError): number | null {
  const resetHeader = error.headers?.get?.('anthropic-ratelimit-unified-reset')
  if (!resetHeader) return null
  const resetUnixSec = Number(resetHeader)
  if (!Number.isFinite(resetUnixSec)) return null
  const delayMs = resetUnixSec * 1000 - Date.now()
  if (delayMs <= 0) return null
  return Math.min(delayMs, PERSISTENT_RESET_CAP_MS)
}
```

### 3.5 Error Classification and Recovery

The `shouldRetry()` function in `withRetry.ts` is the error classifier. Its logic encodes the nuanced relationship between error types, user types, and deployment modes:

```typescript
// services/api/withRetry.ts (lines 696-787) — simplified
function shouldRetry(error: APIError): boolean {
  if (isMockRateLimitError(error)) return false
  if (isPersistentRetryEnabled() && isTransientCapacityError(error)) return true
  if (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
      (error.status === 401 || error.status === 403)) return true

  if (error.message?.includes('"type":"overloaded_error"')) return true

  const shouldRetryHeader = error.headers?.get('x-should-retry')
  if (shouldRetryHeader === 'true' &&
      (!isClaudeAISubscriber() || isEnterpriseSubscriber())) return true
  if (shouldRetryHeader === 'false') {
    const is5xxError = error.status !== undefined && error.status >= 500
    if (!(process.env.USER_TYPE === 'ant' && is5xxError)) return false
  }

  if (error.status === 408) return true   // timeout
  if (error.status === 409) return true   // lock
  if (error.status === 429)              // rate limit
    return !isClaudeAISubscriber() || isEnterpriseSubscriber()
  if (error.status === 401) { clearApiKeyHelperCache(); return true }
  if (error.status && error.status >= 500) return true
  return false
}
```

The non-standard `x-should-retry` header deserves explanation. The Anthropic API uses this header to provide server-side retry guidance. When the server says `x-should-retry: true`, it means "this is a transient condition, please retry." But for Max and Pro subscribers, the server says retry even when the wait is hours (the subscriber's rate limit window). Since waiting hours is not a reasonable retry strategy, the client overrides the header for subscribers — only enterprise users (who are typically on pay-as-you-go) respect `x-should-retry: true` for 429s.

The `errors.ts` file provides a comprehensive error-to-message mapping in `getAssistantMessageFromError()`. It handles over a dozen error categories including: SDK timeouts, image size errors, rate limits with utilization headers, prompt-too-long errors (with token count parsing), PDF size limits, credit balance issues, invalid API keys, organization disablement, OAuth revocation, and connection failures with SSL error detection. The `errorUtils.ts` module walks the cause chain of connection errors to extract root codes, with explicit handling for every SSL/TLS error code from OpenSSL:

```typescript
// services/api/errorUtils.ts (lines 5-29)
const SSL_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  // ... 15 more SSL error codes
])
```

### 3.6 Prompt Cache Break Detection

The `promptCacheBreakDetection.ts` module implements a two-phase detection system that tracks every attribute that could affect the server-side cache key.

**Phase 1 (pre-call):** `recordPromptState()` captures a snapshot of the entire request configuration — system prompt hash, tool schema hash, cache control hash, model, fast mode state, beta headers, effort value, extra body params — and computes what changed since the last call:

```typescript
// services/api/promptCacheBreakDetection.ts (lines 28-69) — state tracked per source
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
  autoModeActive: boolean
  isUsingOverage: boolean
  cachedMCEnabled: boolean
  effortValue: string
  extraBodyHash: number
  callCount: number
  pendingChanges: PendingChanges | null
  prevCacheReadTokens: number | null
  cacheDeletionsPending: boolean
  buildDiffableContent: () => string
}
```

The system hashes the stripped system prompt (without `cache_control` markers) AND the full system prompt (with markers). This catches a subtle bug category: when the cache scope flips from `global` to `org`, the text content is identical but the `cache_control` directive changes, and the cache breaks. Without hashing both versions, this would appear as an "unknown cause" break.

**Phase 2 (post-call):** `checkResponseForCacheBreak()` examines the actual cache tokens returned by the API. A break is detected when cache read tokens drop by more than 5% AND the absolute drop exceeds 2,000 tokens (to filter noise). When a break is confirmed, the pending changes from phase 1 explain why:

```typescript
// services/api/promptCacheBreakDetection.ts (lines 486-490)
const tokenDrop = prevCacheRead - cacheReadTokens
if (cacheReadTokens >= prevCacheRead * 0.95 ||
    tokenDrop < MIN_CACHE_MISS_TOKENS) {
  state.pendingChanges = null
  return
}
```

When no client-side changes explain the break, the system checks whether enough time elapsed for TTL expiration (5-minute or 1-hour thresholds) and labels remaining cases as "likely server-side (prompt unchanged, <5min gap)" — a pragmatic acknowledgment based on BigQuery analysis showing 90% of unexplained breaks are server-side routing or eviction.

For debugging, the detector writes a unified diff of the before/after prompt state to a temp file, so engineers can see exactly which tool schema or system prompt block changed.

### 3.7 Cost Tracking: Per-Token Accounting

The cost system spans three files. `utils/modelCost.ts` defines pricing tiers as named constants:

```typescript
// utils/modelCost.ts (lines 36-69) — representative tiers
export const COST_TIER_3_15 = {       // Sonnet models
  inputTokens: 3,                      // $/Mtok
  outputTokens: 15,
  promptCacheWriteTokens: 3.75,
  promptCacheReadTokens: 0.3,
  webSearchRequests: 0.01,
}
export const COST_TIER_5_25 = { ... }  // Opus 4.5, Opus 4.6 standard
export const COST_TIER_15_75 = { ... } // Opus 4.0, Opus 4.1
export const COST_TIER_30_150 = { ... } // Opus 4.6 fast mode
```

Note the 6x price multiplier for fast mode ($30/$150 vs $5/$25). This explains why the fast mode system includes aggressive cooldown logic — an uncontrolled fast-mode session could be enormously expensive.

`cost-tracker.ts` aggregates costs across models and persists them to project config for session resume:

```typescript
// cost-tracker.ts (lines 143-175) — session persistence
export function saveCurrentSessionCosts(fpsMetrics?: FpsMetrics): void {
  saveCurrentProjectConfig(current => ({
    ...current,
    lastCost: getTotalCostUSD(),
    lastAPIDuration: getTotalAPIDuration(),
    lastModelUsage: Object.fromEntries(
      Object.entries(getModelUsage()).map(([model, usage]) => [
        model,
        { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cacheReadInputTokens: usage.cacheReadInputTokens, ... },
      ]),
    ),
    lastSessionId: getSessionId(),
  }))
}
```

Session costs are only restored if the session ID matches, preventing stale cost data from a different session from polluting the display. The `costHook.ts` React hook prints the cost summary and triggers persistence on process exit:

```typescript
// costHook.ts (lines 6-22)
export function useCostSummary(getFpsMetrics?: () => FpsMetrics | undefined): void {
  useEffect(() => {
    const f = () => {
      if (hasConsoleBillingAccess()) {
        process.stdout.write('\n' + formatTotalCost() + '\n')
      }
      saveCurrentSessionCosts(getFpsMetrics?.())
    }
    process.on('exit', f)
    return () => { process.off('exit', f) }
  }, [])
}
```

### 3.8 Model Selection: Defaults, Overrides, and Fallbacks

The model selection system in `utils/model/model.ts` implements a five-level priority cascade:

```typescript
// utils/model/model.ts (lines 80-98)
// Model Selection Priority Order:
// 1. Model override during session (from /model command) - highest priority
// 2. Model override at startup (from --model flag)
// 3. ANTHROPIC_MODEL environment variable
// 4. Settings (from user's saved settings)
// 5. Built-in default
export function getMainLoopModel(): ModelName {
  const model = getUserSpecifiedModelSetting()
  if (model !== undefined && model !== null) {
    return parseUserSpecifiedModel(model)
  }
  return getDefaultMainLoopModel()
}
```

The built-in default varies by subscription tier: Max and Team Premium users get Opus 4.6 (with 1M context if enabled), while Pro, Enterprise, and pay-as-you-go users get Sonnet 4.6. Third-party providers may default to older model versions that lag behind first-party availability — Sonnet 4.5 instead of 4.6, for instance.

The `modelCapabilities.ts` module provides dynamic model capability discovery. For first-party Anthropic users, it queries the `models.list` API endpoint and caches the results locally, keyed by model ID. This allows the system to determine context window sizes and output limits for models that did not exist when the current Claude Code version was built:

```typescript
// utils/model/modelCapabilities.ts (lines 75-83)
export function getModelCapability(model: string): ModelCapability | undefined {
  if (!isModelCapabilitiesEligible()) return undefined
  const cached = loadCache(getCachePath())
  if (!cached || cached.length === 0) return undefined
  const m = model.toLowerCase()
  const exact = cached.find(c => c.id.toLowerCase() === m)
  if (exact) return exact
  return cached.find(c => m.includes(c.id.toLowerCase()))
}
```

The substring fallback match (`m.includes(c.id)`) handles model ID variations — `claude-opus-4-6-20260301` matching against a cached `claude-opus-4-6` entry.

Context window sizing in `utils/context.ts` follows its own priority cascade: an environment variable override (for internal testing), the `[1m]` suffix (explicit 1M opt-in), dynamic model capabilities, beta header detection, experimental treatment flags, and finally the 200K default:

```typescript
// utils/context.ts (lines 51-98)
export function getContextWindowForModel(model: string, betas?: string[]): number {
  if (process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) { /* env override */ }
  if (has1mContext(model)) return 1_000_000
  const cap = getModelCapability(model)
  if (cap?.max_input_tokens && cap.max_input_tokens >= 100_000) {
    if (cap.max_input_tokens > MODEL_CONTEXT_WINDOW_DEFAULT && is1mContextDisabled())
      return MODEL_CONTEXT_WINDOW_DEFAULT
    return cap.max_input_tokens
  }
  if (betas?.includes(CONTEXT_1M_BETA_HEADER) && modelSupports1M(model))
    return 1_000_000
  return MODEL_CONTEXT_WINDOW_DEFAULT
}
```

### 3.9 The Bootstrap Handshake

The `services/api/bootstrap.ts` module performs a pre-session handshake with the Anthropic API to fetch client configuration and model options:

```typescript
// services/api/bootstrap.ts (lines 42-100)
async function fetchBootstrapAPI(): Promise<BootstrapResponse | null> {
  if (isEssentialTrafficOnly()) return null
  if (getAPIProvider() !== 'firstParty') return null

  const apiKey = getAnthropicApiKey()
  const hasUsableOAuth = getClaudeAIOAuthTokens()?.accessToken && hasProfileScope()
  if (!hasUsableOAuth && !apiKey) return null

  return await withOAuth401Retry(async () => {
    const token = getClaudeAIOAuthTokens()?.accessToken
    let authHeaders: Record<string, string>
    if (token && hasProfileScope()) {
      authHeaders = { Authorization: `Bearer ${token}`, 'anthropic-beta': OAUTH_BETA_HEADER }
    } else if (apiKey) {
      authHeaders = { 'x-api-key': apiKey }
    } else { return null }

    const response = await axios.get<unknown>(endpoint, {
      headers: { ...authHeaders }, timeout: 5000,
    })
    // ...validate with zod schema...
  })
}
```

The bootstrap response is validated with a Zod schema and can include additional model options (server-side model offerings that the client does not hardcode). The 5-second timeout is deliberately aggressive — bootstrap is a nice-to-have optimization, not a blocking requirement.

### 3.10 The Custom Fetch Wrapper and Request Correlation

The client factory wraps the underlying `fetch` with a custom layer that injects client-side request IDs:

```typescript
// services/api/client.ts (lines 358-389)
function buildFetch(fetchOverride, source): ClientOptions['fetch'] {
  const inner = fetchOverride ?? globalThis.fetch
  const injectClientRequestId =
    getAPIProvider() === 'firstParty' && isFirstPartyAnthropicBaseUrl()
  return (input, init) => {
    const headers = new Headers(init?.headers)
    if (injectClientRequestId && !headers.has(CLIENT_REQUEST_ID_HEADER)) {
      headers.set(CLIENT_REQUEST_ID_HEADER, randomUUID())
    }
    // log URL and request ID for debugging
    return inner(input, { ...init, headers })
  }
}
```

The `x-client-request-id` header solves a real operational problem: when a request times out, no server-side request ID is returned (the response never arrived). Without a client-side ID, there is no way to correlate the timeout with server logs. The UUID is generated per-request and logged both client-side (via `logForDebugging`) and server-side (via the header), creating a correlation path even for failed requests. This header is only injected for first-party API calls — third-party providers might reject unknown headers.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: The Provider Abstraction Factory
**Location:** `services/api/client.ts`
**Pattern:** A single factory function returns provider-specific SDK instances cast to a common interface, using dynamic imports to avoid loading unused provider dependencies.
**Principle:** Program to an interface, not an implementation. The rest of the codebase calls `getAnthropicClient()` and never knows which provider is active.

### Pattern 2: The AsyncGenerator Retry Loop
**Location:** `services/api/withRetry.ts`
**Pattern:** Using `async function*` to yield intermediate status messages between retry attempts while eventually returning the final result. This avoids the callback-hell alternative of passing status handlers.
**Principle:** Generators provide a natural model for processes that produce multiple intermediate outputs before completing.

### Pattern 3: Tiered Error Classification
**Location:** `services/api/withRetry.ts` — `shouldRetry()`
**Pattern:** A cascade of checks that classifies errors by status code, header values, error message content, user type, deployment mode, and provider. Each branch leads to a distinct recovery strategy.
**Principle:** Error handling should be as specific as your error taxonomy allows. Generic "retry on failure" strategies are always wrong for production systems.

### Pattern 4: Server-Directed Retry with Client-Side Override
**Location:** `services/api/withRetry.ts` — `x-should-retry` handling
**Pattern:** Respect server retry directives as a default, but override them when local context (subscription type, deployment mode) makes the server's advice inapplicable.
**Principle:** Distributed systems should prefer server-side knowledge but remain autonomous when the server lacks client context.

### Pattern 5: Two-Phase State Diffing for Diagnostics
**Location:** `services/api/promptCacheBreakDetection.ts`
**Pattern:** Record state before an operation, examine results after, and diff the two to explain what happened. The pre-call phase computes what *could* cause a break; the post-call phase verifies whether a break *actually occurred*.
**Principle:** Observation should be separated from diagnosis. Not every state change causes a failure, and not every failure has a state change.

### Pattern 6: Credential Cache Invalidation on Auth Errors
**Location:** `services/api/withRetry.ts` — `handleAwsCredentialError()`, `handleGcpCredentialError()`
**Pattern:** When an auth error is detected, clear the credential cache and retry with fresh credentials. The retry loop re-creates the client on the next iteration, picking up the new credentials.
**Principle:** Credential caching must have explicit invalidation paths. Stale credentials with infinite TTL are a guaranteed production incident.

### Pattern 7: Heartbeat Yields During Long Waits
**Location:** `services/api/withRetry.ts` — persistent mode
**Pattern:** Chunk long sleeps into 30-second intervals, yielding a status message at each interval to produce stdout activity that prevents infrastructure watchdogs from killing the process.
**Principle:** In unattended systems, silence is indistinguishable from death. Long-running processes must produce periodic liveness signals.

### Pattern 8: Foreground vs. Background Retry Budgets
**Location:** `services/api/withRetry.ts` — `FOREGROUND_529_RETRY_SOURCES`
**Pattern:** Queries where the user is actively waiting get retry budgets; background queries (title generation, suggestions) bail immediately on capacity errors.
**Principle:** During capacity cascades, every retry amplifies the outage. Only retry when the user would notice the failure.

### Pattern 9: Model Fallback on Repeated Overload
**Location:** `services/api/withRetry.ts` — `FallbackTriggeredError`
**Pattern:** After three consecutive 529 errors, throw a `FallbackTriggeredError` carrying both the original and fallback model names. The caller catches this and restarts the query with the cheaper model.
**Principle:** Graceful degradation is better than total failure. Users would rather get a response from Sonnet than no response from Opus.

### Pattern 10: Dynamic Max-Tokens Adjustment
**Location:** `services/api/withRetry.ts` — `parseMaxTokensContextOverflowError()`
**Pattern:** When the API rejects a request because `input_length + max_tokens > context_limit`, parse the error message to extract the actual token counts, compute the maximum safe `max_tokens`, and retry with the adjusted value.
**Principle:** When the server tells you exactly what went wrong, use that information to fix the request rather than giving up.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Classify Errors, Do Not Generalize Them
The retry system's seventeen error classification paths exist because each error type demands a different response. A system that retries all 4xx errors identically would waste money on permanent failures, amplify capacity cascades, and miss opportunities for automatic recovery (credential refresh, max-tokens adjustment). Every new error type should be consciously placed in the taxonomy with an explicit decision about retry, fallback, or immediate failure.

### Principle 2: Make Cost Visible and Persistent
LLM API costs accumulate silently. Claude Code makes cost a first-class metric by tracking it per-model, persisting it across sessions, and printing it on exit. This is not just accounting — it is a feedback loop that allows users to make informed model selection and usage decisions. Any LLM application that hides cost from users is implicitly encouraging waste.

### Principle 3: Dynamic Imports for Optional Dependencies
The Bedrock, Vertex, and Foundry SDKs are heavy dependencies that most users never need. Dynamic `import()` ensures they are loaded only when required, reducing startup time and memory usage for the common case. This pattern applies broadly: any dependency required only for a specific configuration or user type should be dynamically imported.

### Principle 4: Hash Everything, Diff on Failure
The prompt cache break detector hashes every component that could affect the cache key — not because it needs to prevent breaks, but because it needs to *explain* them. This diagnostic-first approach is invaluable in production systems where "something changed" is never an acceptable postmortem finding.

### Principle 5: Respect Server Directives, But Do Not Follow Them Blindly
The `retry-after` header takes precedence over client-side backoff calculations because the server knows its own capacity. But the `x-should-retry: true` header is overridden for subscribers because the server does not know that the client's user would rather see an immediate error than wait five hours. Good distributed systems clients are *informed* by server directives, not *controlled* by them.

### Principle 6: Design for Unattended Execution
The persistent retry mode, heartbeat yields, and session cost persistence all serve the same goal: making Claude Code viable in CI/CD pipelines, background daemons, and other unattended contexts. An interactive-only tool is a toy; a tool that works identically whether a human is watching or not is production infrastructure.

### Principle 7: Guard Authentication Boundaries
The `isManagedOAuthContext()` check prevents a category of bugs where authentication credentials from one context (the user's terminal) leak into another (a Claude Desktop session). Any system that supports multiple authentication sources must explicitly prevent cross-contamination between them.

---

## 6. NON-TECHNICAL TRANSLATION

**The International Airport Analogy**

Imagine Claude Code as an international airport, and the API client layer as the airline operations center. Passengers (prompts) arrive and need to be routed to their destination (the LLM model) via one of four airlines (Anthropic Direct, AWS Bedrock, Google Vertex, Azure Foundry). Each airline has its own ticketing system (authentication), check-in process (credential validation), and gate assignments (regional endpoints).

The **client factory** is the airline selection desk. When a passenger arrives, the desk checks which airline they are booked on and issues the appropriate boarding pass. The desk does not need to know how to fly the plane — it only needs to produce a valid boarding pass for the correct airline. If the passenger has a frequent-flyer status (OAuth), the desk checks whether their membership is current and renews it if needed.

The **retry system** is the flight operations center during bad weather. When a flight cannot depart (API error), the center must decide: wait and try again (retry), rebook on a smaller aircraft (model fallback), or cancel the flight (throw error). The decision depends on the type of delay (runway closure vs. mechanical failure), the passenger's ticket class (subscriber type), and whether the passenger is in the terminal watching the departure board (foreground query) or checked their bag and went home (background query). During a nationwide weather event (capacity cascade), the center stops rebooking economy passengers to avoid overwhelming the already-stressed system, but keeps trying for first-class passengers who are visibly waiting.

The **prompt cache** is like the security pre-check program. Passengers who went through the full screening once get an expedited path on subsequent trips — but only if nothing in their profile has changed. Changed your name? Full screening. Added a tool to your belt? Full screening. Switched airlines? Full screening. The **cache break detector** is the supervisor who investigates why a pre-checked passenger was sent to full screening: "Your profile was identical, but you arrived after the shift change. That is a TTL expiration, not a profile change."

The **cost tracker** is the airline's fuel accounting system. Every flight burns fuel (tokens) at a rate that depends on the aircraft size (model tier) and speed (fast mode). The accounting system tracks fuel consumption per aircraft type, persists the totals across operational shifts (sessions), and prints a fuel report when the day ends. Without this system, the airline would not know it spent $50 on Opus fuel versus $5 on Haiku fuel until the monthly bill arrived.

---

## 7. CONNECTIONS

### Connections to Previous Lessons

**Lesson 1 (30,000-Foot View):** The API client layer is the narrowest bottleneck in the architecture diagram. Every feature described in Lesson 1 — the tool loop, the agentic interaction, the context management — funnels through `getAnthropicClient()` and `withRetry()`. The architectural overview's "query engine" box is realized by the code we dissected today.

**Lesson 2 (Startup and Initialization):** The bootstrap handshake (`bootstrap.ts`) is part of the initialization sequence described in Lesson 2. The OAuth token check and client preflight happen during startup, before the first user prompt is processed.

**Lesson 3 (State Management):** Cost tracking state (total tokens, per-model usage, session ID) is managed through the bootstrap state system introduced in Lesson 3. The `setCostStateForRestore()` and `setCostStateForRestore()` functions bridge the session persistence mechanism with the cost accounting.

**Lesson 4 (Type System):** The `RetryContext`, `RetryOptions`, `PromptStateSnapshot`, and `ModelCosts` types are examples of the structural typing patterns from Lesson 4. The `ThinkingConfig` type, passed through the retry context, directly connects to the thinking-mode configuration discussed in Lesson 4's type hierarchy.

**Lesson 5 (Tool Abstraction):** Tool schemas are a major component of the prompt cache key. Every time a tool's description or input schema changes (including dynamic content in AgentTool or SkillTool), the cache can break. The tool-to-API-schema conversion described in Lesson 5 feeds directly into the cache break detection system.

**Lesson 7 (Permission System):** The permission mode affects model selection: the `opusplan` alias uses Opus in plan mode but allows Sonnet elsewhere. The permission system's trust decisions (from Lesson 7) determine whether the model needs "additional protection" headers.

**Lesson 8 (Agent Tool):** Sub-agents create their own API clients with their own retry loops. The fork mechanism described in Lesson 8 goes to extraordinary lengths to preserve cache compatibility with the parent — which only makes sense in the context of the cache economics described in this lesson.

### Connections to Future Lessons

**Lesson 12 (The Streaming Pipeline):** This lesson covered the client-side mechanics of sending requests and handling errors. Lesson 12 will cover what happens with the streaming response: event parsing, token-by-token rendering, thinking block handling, and the streaming-to-non-streaming fallback path.

**Lesson 13 (Context Management):** The context window sizing and auto-compaction thresholds discussed here set the stage for Lesson 13's deep dive into how Claude Code manages conversation history within the context limit — when to compact, how to preserve cache prefixes during compaction, and the micro-compact system that uses cache edits.

---

## 8. DISCUSSION QUESTIONS

### Question 1: The Retry Amplification Dilemma
The system drops background 529 retries to avoid amplifying capacity cascades, but retries foreground queries up to three times. Is three the right number? What analysis would you use to determine the optimal retry budget during a capacity event? Consider the tradeoff between individual user experience and collective system health.

### Question 2: The x-should-retry Override
The client overrides the server's `x-should-retry: true` header for Max/Pro subscribers because their rate limit window could be hours. But the server presumably set that header for a reason. Under what conditions might this client-side override cause worse outcomes than following the server's advice? Design a protocol that would eliminate the need for client-side overrides.

### Question 3: Cache Break Attribution Accuracy
The cache break detector compares pre-call state hashes against post-call cache tokens. But the server's cache key might include attributes the client does not track (internal routing state, deployment version, etc.). Given the BQ analysis showing 90% of unexplained breaks are server-side, is the client-side detection system worth its complexity? What would a server-side cache break notification API look like?

### Question 4: Cost Tracking in a Multi-Model World
The cost system hardcodes pricing tiers per model. When new models launch or prices change, the cost display becomes inaccurate until the code is updated. Design a system that fetches pricing dynamically from the API while maintaining accurate per-token accounting. What caching strategy would you use for pricing data?

### Question 5: Provider Abstraction Leakage
The four-provider factory casts all provider SDKs to `Anthropic`, but the comment admits "we have always been lying about the return type." Where might this abstraction leak? What would happen if a code path tried to use a Bedrock client for model listing, or a Vertex client for batching? Design a type-safe provider abstraction that makes unsupported operations a compile-time error.

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace a Request Through the Retry Loop

Starting from `withRetry()` in `services/api/withRetry.ts`, trace the lifecycle of an API request that encounters the following sequence of errors:
- Attempt 1: 529 (overloaded)
- Attempt 2: 529 (overloaded)
- Attempt 3: 529 (overloaded)
- Attempt 4: `FallbackTriggeredError` thrown

For each attempt, identify:
- Which branch of the error classification is taken
- What the retry delay would be (assume no `retry-after` header)
- What analytics events are logged
- What the user sees (via yielded `SystemAPIErrorMessage`)

Then answer: what happens if `options.fallbackModel` is undefined? What if the user type is `ant`?

### Part 2: Build a Cost Dashboard

Using the `getModelUsage()` function from `cost-tracker.ts` and the pricing tiers from `utils/modelCost.ts`, build a React component that displays:
- Total session cost with a breakdown by model
- Cache hit rate (cache read tokens / total input tokens)
- Cost savings from caching (what the session would have cost without cache hits)
- A sparkline showing cost per turn over the session

This exercise requires reading the `ModelUsage` type, understanding how `calculateUSDCost()` works, and connecting the per-token pricing to the usage counters.

### Part 3: Simulate a Cache Break

Write a test that:
1. Calls `recordPromptState()` with a known system prompt and tool set
2. Calls `recordPromptState()` again with one tool's description changed
3. Calls `checkResponseForCacheBreak()` with cache read tokens that dropped by 50%
4. Asserts that the emitted event includes `toolSchemasChanged: true` and names the changed tool

This exercise requires understanding the two-phase detection protocol and the `PreviousState`/`PendingChanges` data structures.

### Part 4: Add a New Provider

Design (but do not implement) the changes needed to add a hypothetical fifth provider — "CloudflareAI" — to the client factory. Specify:
- What environment variables would control activation
- What authentication mechanism would be used
- How the SDK would be loaded (dynamic import pattern)
- What the type cast would look like
- What region-selection logic would be needed
- What credential refresh mechanism would be needed in the retry loop

Write the skeleton of the `if (isEnvTruthy(process.env.CLAUDE_CODE_USE_CLOUDFLARE))` block with comments explaining each decision.

---

## 10. KEY TAKEAWAYS

- **The API client is a distributed systems client.** It handles authentication rotation, retry orchestration, circuit breaking (foreground vs. background), observability (request IDs, cache break detection), and cost accounting — the same concerns you would find in a production service mesh, adapted for the unique economics and failure modes of LLM inference.

- **Four providers, one interface.** The client factory uses dynamic imports and type casting to present Bedrock, Vertex, Foundry, and direct API clients through a uniform `Anthropic` interface. This polymorphism is imperfect (the comment "we have always been lying" is refreshingly honest) but sufficient for the `messages.create()` path that matters.

- **Retry logic must be error-specific.** The seventeen classification paths in `withRetry()` exist because the correct response to a 429 rate limit, a 529 overload, a 401 auth failure, a 400 context overflow, and a connection reset are all fundamentally different. Generic retry strategies are always wrong for production systems.

- **Prompt caching is the dominant cost optimization.** Cache reads cost 90% less than fresh input. The cache break detection system, which hashes every component of the request and diffs pre/post cache tokens, exists because silent cache invalidation is the single fastest way to destroy a session's cost profile.

- **Cost is a first-class architectural concern.** Per-token pricing tiers, per-model usage tracking, session persistence, and exit-time reporting make cost visible at every level. The 6x price multiplier for fast mode directly drives the fast-mode cooldown and fallback logic in the retry system.

- **Authentication is a layered, context-aware system.** OAuth tokens, API keys, environment variables, file descriptors, keychain entries, and helper commands each have distinct refresh semantics and priority levels. The `isManagedOAuthContext()` guard prevents cross-contamination between terminal sessions and managed environments.

- **Design for both human and machine consumers.** The persistent retry mode with heartbeat yields, the session cost persistence, and the process-exit hooks all serve unattended execution. Production LLM tooling must work identically whether a human is watching or an orchestrator is polling.
