# Lesson 6: File & Shell Tools -- The Hands of the AI

**Module II: The Tool System**
**Core Question:** How do you give an AI safe, controlled access to the filesystem and shell?

---

## 1. Opening Hook

Every AI coding assistant faces the same fundamental tension: to be useful, it must be able to read files, edit code, run tests, and execute shell commands. To be safe, it must never delete your home directory, exfiltrate your secrets, or corrupt your project. This is not a theoretical concern. The AI receives instructions from potentially adversarial sources -- prompt injections in README files, malicious CLAUDE.md configurations, compromised npm packages that emit crafted output. The file and shell tools are the attack surface where every design decision carries real security consequences.

Claude Code's solution to this tension is a layered system of six specialized tools -- BashTool, FileReadTool, FileEditTool, FileWriteTool, GrepTool, and GlobTool -- each with its own permission model, validation pipeline, and safety constraints. Rather than giving the AI a single "do anything" interface, the architecture decomposes filesystem and shell access into distinct operations with distinct threat models. A file read cannot accidentally become a file write. A search cannot accidentally become a command execution. The most dangerous tool -- BashTool -- has the most elaborate safety machinery, including a full AST-based bash parser that analyzes commands at the syntax tree level before they ever reach a shell.

This lesson examines how these tools are built, from the high-level design philosophy down to specific code paths that prevent `git diff -S -- --output=/tmp/pwned` from bypassing the read-only classifier. We will see how a pure-TypeScript bash parser replaces the fragile shell-quote library, why string replacement beats unified diffs for LLM-driven editing, and how tool results that exceed 30,000 characters get persisted to disk rather than truncated.

---

## 2. Conceptual Foundation

**The Principle of Least Capability.** Each tool in Claude Code exposes the minimum interface needed for its job. FileReadTool cannot write. GrepTool cannot execute. FileEditTool can only modify a file it has previously read. This is not just good API design -- it is a security architecture. When the model calls `FileEditTool`, the permission system only needs to evaluate write access to a single file path. When it calls `GrepTool`, the system knows with certainty that no file will be modified. This certainty enables auto-approval of read-only operations, dramatically reducing permission fatigue without compromising safety.

**The Read-Before-Write Invariant.** Claude Code enforces a strict temporal ordering: you must read a file before you can edit or overwrite it. This is tracked through `readFileState`, a per-file Map that records the content, timestamp, and range of the last read. When FileEditTool or FileWriteTool runs, it checks this state and rejects the operation if the file has been modified since the last read (by the user, a linter, a concurrent process, or another tool invocation). This prevents a class of bugs where the AI overwrites changes it has never seen. The check is implemented as a compare-and-swap at the filesystem level: read the modification time, compare against the stored timestamp, and only proceed if they match.

**AST-Level Command Analysis.** The most novel safety mechanism in Claude Code is its approach to bash command classification. Rather than pattern-matching command strings with regular expressions (which is notoriously fragile against shell metacharacters, quoting, and operator precedence), Claude Code parses commands into abstract syntax trees using a purpose-built tree-sitter-compatible bash parser written in pure TypeScript. The parser extracts `argv[]` arrays for each simple command, resolves quoted strings, tracks variable assignments, and handles pipelines, compound commands, and redirections. Crucially, it operates on an explicit allowlist of AST node types: any node type it does not recognize causes the entire command to be classified as `too-complex`, triggering a permission prompt. This is a fail-closed design -- the system never interprets structure it does not understand.

**Search as a First-Class Operation.** Many AI coding tools treat search as a secondary concern -- something the AI accomplishes by running `grep` through a shell. Claude Code elevates search to a first-class tool category with GrepTool (content search via ripgrep) and GlobTool (file pattern matching). These tools are always read-only, always concurrency-safe, and always auto-approvable. They return structured output with file paths converted to relative form (saving tokens), results sorted by modification time (surfacing recent files), and pagination via `head_limit` and `offset` parameters. By making search a dedicated operation rather than a shell command, the system eliminates an entire class of injection vectors while providing a better interface for the model.

**Result Persistence.** When a tool produces output that exceeds its `maxResultSizeChars` threshold, Claude Code does not simply truncate it. Instead, it persists the full output to a file on disk and sends the model a structured message containing a preview and the file path. The model can then use FileReadTool to access the full output if needed. This approach preserves information that truncation would destroy, while keeping the conversation context within token budget. Each tool declares its own threshold: BashTool uses 30,000 characters, GrepTool uses 20,000, and FileReadTool opts out entirely (its output is already bounded by token limits, and persisting a file read to a file the model would read back is circular).

---

## 3. Deep Dive -- Code Walkthrough

### 3.1 BashTool: The Most Complex Tool

BashTool is the crown jewel of the tool system and its most dangerous component. It provides arbitrary shell command execution, which means every safety mechanism in the system converges here. Let us trace the lifecycle of a bash command from input to output.

**Schema and Input Validation.** The tool defines its schema using Zod with `strictObject`, meaning extra fields are rejected:

```typescript
// tools/BashTool/BashTool.tsx:227
const fullInputSchema = lazySchema(() => z.strictObject({
  command: z.string().describe('The command to execute'),
  timeout: semanticNumber(z.number().optional()).describe(
    `Optional timeout in milliseconds (max ${getMaxTimeoutMs()})`
  ),
  description: z.string().optional().describe(`Clear, concise description...`),
  run_in_background: semanticBoolean(z.boolean().optional()).describe(
    `Set to true to run this command in the background.`
  ),
  dangerouslyDisableSandbox: semanticBoolean(z.boolean().optional()).describe(
    'Set this to true to dangerously override sandbox mode...'
  ),
  _simulatedSedEdit: z.object({
    filePath: z.string(),
    newContent: z.string()
  }).optional().describe('Internal: pre-computed sed edit result from preview')
}));
```

Note the `_simulatedSedEdit` field -- it is stripped from the model-facing schema to prevent the model from bypassing permission checks by pairing an innocuous command with an arbitrary file write:

```typescript
// tools/BashTool/BashTool.tsx:254
const inputSchema = lazySchema(() => isBackgroundTasksDisabled
  ? fullInputSchema().omit({ run_in_background: true, _simulatedSedEdit: true })
  : fullInputSchema().omit({ _simulatedSedEdit: true })
);
```

**Read-Only Classification.** Before checking permissions, BashTool determines whether the command is read-only:

```typescript
// tools/BashTool/BashTool.tsx:437
isReadOnly(input) {
  const compoundCommandHasCd = commandHasAnyCd(input.command);
  const result = checkReadOnlyConstraints(input, compoundCommandHasCd);
  return result.behavior === 'allow';
},
```

This delegates to a comprehensive validation system in `readOnlyValidation.ts` that maintains a detailed allowlist of commands with their safe flags. The allowlist is remarkably thorough -- here is a small excerpt for `git diff`:

```typescript
// utils/shell/readOnlyCommandValidation.ts:108
'git diff': {
  safeFlags: {
    '--stat': 'none',
    '--cached': 'none',
    '--staged': 'none',
    '-S': 'string',  // SECURITY: was 'none', fixed to prevent flag confusion attack
    '-G': 'string',
    '-O': 'string',
    // ... 40+ more flags
  },
},
```

The comment on `-S` reveals a real security finding: previously typed as `'none'` (no argument), git's `-S` flag actually requires a string argument. The mismatch meant the validator and git would disagree about which token was consumed, allowing subsequent flags like `--output=/tmp/pwned` to slip through unchecked.

**Permission Matching with AST Decomposition.** For hook-based permission filtering, compound commands must be decomposed into their constituent subcommands:

```typescript
// tools/BashTool/BashTool.tsx:446
async preparePermissionMatcher({ command }) {
  const parsed = await parseForSecurity(command);
  if (parsed.kind !== 'simple') {
    // parse-unavailable / too-complex: fail safe by running the hook
    return () => true;
  }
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

Without this decomposition, `ls && git push` would bypass a `Bash(git *)` security hook because the combined string does not start with `git`.

**The runShellCommand Generator.** Command execution uses an async generator that yields progress updates while the command runs:

```typescript
// tools/BashTool/BashTool.tsx:826
async function* runShellCommand({
  input, abortController, setAppState, setToolJSX,
  preventCwdChanges, isMainThread, toolUseId, agentId
}): AsyncGenerator<{
  type: 'progress';
  output: string;
  fullOutput: string;
  elapsedTimeSeconds: number;
  totalLines: number;
  totalBytes?: number;
  taskId?: string;
  timeoutMs?: number;
}, ExecResult, void> {
```

This generator pattern allows the UI to display streaming output while the command runs. After 2 seconds (`PROGRESS_THRESHOLD_MS`), the tool starts showing progress indicators. If the command exceeds the timeout, it can be automatically backgrounded -- but only for commands that are not in the `DISALLOWED_AUTO_BACKGROUND_COMMANDS` list (which includes `sleep`, since sleeping should be intentional).

**Command Categorization for UI.** BashTool classifies commands into categories that control how results are displayed:

```typescript
// tools/BashTool/BashTool.tsx:60-77
const BASH_SEARCH_COMMANDS = new Set([
  'find', 'grep', 'rg', 'ag', 'ack', 'locate', 'which', 'whereis'
]);

const BASH_READ_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more',
  'wc', 'stat', 'file', 'strings',
  'jq', 'awk', 'cut', 'sort', 'uniq', 'tr'
]);

const BASH_LIST_COMMANDS = new Set(['ls', 'tree', 'du']);

const BASH_SEMANTIC_NEUTRAL_COMMANDS = new Set([
  'echo', 'printf', 'true', 'false', ':'  // bash no-op
]);
```

The `isSearchOrReadBashCommand` function iterates through all parts of a compound command, skipping semantic-neutral commands. For a pipeline like `ls dir && echo "---" && ls dir2`, both `ls` commands are list commands and `echo` is neutral, so the entire command is classified as a list operation and displayed in collapsed form.

### 3.2 The Bash Parser: AST-Level Security

The file `utils/bash/ast.ts` contains the core security analysis logic. It begins with a clear statement of purpose:

```typescript
// utils/bash/ast.ts:1-18
/**
 * AST-based bash command analysis using tree-sitter.
 *
 * This module replaces the shell-quote + hand-rolled char-walker approach.
 * Instead of detecting parser differentials one-by-one, we parse with
 * tree-sitter-bash and walk the tree with an EXPLICIT allowlist of node types.
 * Any node type not in the allowlist causes the entire command to be classified
 * as 'too-complex', which means it goes through the normal permission prompt.
 *
 * The key design property is FAIL-CLOSED: we never interpret structure we
 * don't understand.
 */
```

The parser is implemented as a pure TypeScript module in `utils/bash/bashParser.ts`, producing tree-sitter-compatible ASTs without requiring native binaries or WASM:

```typescript
// utils/bash/bashParser.ts:1-9
/**
 * Pure-TypeScript bash parser producing tree-sitter-bash-compatible ASTs.
 *
 * Validated against a 3449-input golden corpus generated from the WASM parser.
 */
```

It has hard limits to prevent denial-of-service: a 50ms wall-clock timeout and a 50,000 node budget:

```typescript
// utils/bash/bashParser.ts:28-31
const PARSE_TIMEOUT_MS = 50;
const MAX_NODES = 50_000;
```

The `ast.ts` module defines a minimal set of structural node types it will recurse through:

```typescript
// utils/bash/ast.ts:54-59
const STRUCTURAL_TYPES = new Set([
  'program',
  'list',
  'pipeline',
  'redirected_statement',
]);
```

And separator types that appear between commands:

```typescript
// utils/bash/ast.ts:65
const SEPARATOR_TYPES = new Set(['&&', '||', '|', ';', '&', '|&', '\n']);
```

Any AST node type not in the allowlist causes the entire command to be classified as `too-complex`. This means shell constructs like `for` loops, `if` statements, process substitution, and heredocs all trigger permission prompts -- not because they are inherently dangerous, but because the system refuses to reason about structures it cannot fully decompose.

A particularly subtle aspect is variable tracking. When a command uses `$VAR`, the parser needs to know whether the variable was set earlier in the same command:

```typescript
// utils/bash/ast.ts:122-131
const SAFE_ENV_VARS = new Set([
  'HOME', 'PWD', 'OLDPWD', 'USER', 'LOGNAME', 'SHELL',
  'PATH', 'HOSTNAME', 'UID', 'EUID', 'PPID', 'RANDOM',
  'SECONDS', 'LINENO', 'TMPDIR', 'BASH_VERSION', 'BASHPID',
  'SHLVL', 'HISTFILE', 'IFS',
]);
```

But even safe variables become dangerous in certain contexts. Unquoted `$VAR` undergoes word-splitting and pathname expansion:

```typescript
// utils/bash/ast.ts:99-110
/**
 * Unquoted $VAR in bash undergoes word-splitting (on $IFS: space/tab/NL)
 * and pathname expansion (glob matching on * ? [). Our argv stores a
 * single string -- but at runtime bash may produce MULTIPLE args.
 * `VAR="-rf /" && rm $VAR` -> bash runs `rm -rf /` (two args)
 * but our argv would have `['rm', '-rf /']` (one arg).
 */
const BARE_VAR_UNSAFE_RE = /[ \t\n*?[]/;
```

### 3.3 FileReadTool: Multi-Format Reading with Caching

FileReadTool handles text files, images, PDFs, Jupyter notebooks, and even macOS screenshots with non-standard space characters. Its output schema is a discriminated union:

```typescript
// tools/FileReadTool/FileReadTool.ts:257
return z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), file: z.object({ ... }) }),
  z.object({ type: z.literal('image'), file: z.object({ ... }) }),
  z.object({ type: z.literal('notebook'), file: z.object({ ... }) }),
  z.object({ type: z.literal('pdf'), file: z.object({ ... }) }),
  z.object({ type: z.literal('parts'), file: z.object({ ... }) }),
  z.object({ type: z.literal('file_unchanged'), file: z.object({ ... }) }),
]);
```

The `file_unchanged` variant is a deduplication optimization. When the model reads the same file at the same offset with the same limit, and the file has not been modified, the tool returns a stub instead of the full content:

```typescript
// tools/FileReadTool/FileReadTool.ts:540-573
const existingState = dedupKillswitch ? undefined : readFileState.get(fullFilePath);
if (existingState && !existingState.isPartialView && existingState.offset !== undefined) {
  const rangeMatch = existingState.offset === offset && existingState.limit === limit;
  if (rangeMatch) {
    try {
      const mtimeMs = await getFileModificationTimeAsync(fullFilePath);
      if (mtimeMs === existingState.timestamp) {
        return {
          data: { type: 'file_unchanged' as const, file: { filePath: file_path } },
        };
      }
    } catch { /* stat failed -- fall through to full read */ }
  }
}
```

The comment explains the motivation: "~18% of Read calls are same-file collisions (up to 2.64% of fleet cache_creation)." This is not just an optimization -- it is a direct cost reduction, since re-sending the same file content burns cache-creation tokens on every subsequent API turn.

**Safety Checks.** FileReadTool blocks reads from device files that would hang the process:

```typescript
// tools/FileReadTool/FileReadTool.ts:98-115
const BLOCKED_DEVICE_PATHS = new Set([
  '/dev/zero',      // Infinite output
  '/dev/random',    // Infinite output
  '/dev/urandom',   // Infinite output
  '/dev/stdin',     // Blocks waiting for input
  '/dev/tty',       // Blocks waiting for input
  '/dev/console',   // Blocks waiting for input
  '/dev/stdout',    // Nonsensical to read
  '/dev/stderr',    // Nonsensical to read
]);
```

It also handles a subtle macOS quirk: screenshot filenames use either a regular space or a narrow no-break space (U+202F) before AM/PM depending on the macOS version. If a file is not found, the tool tries the alternate space character before giving up:

```typescript
// tools/FileReadTool/FileReadTool.ts:131-158
const THIN_SPACE = String.fromCharCode(8239);

function getAlternateScreenshotPath(filePath: string): string | undefined {
  const filename = path.basename(filePath);
  const amPmPattern = /^(.+)([ \u202F])(AM|PM)(\.png)$/;
  const match = filename.match(amPmPattern);
  if (!match) return undefined;
  const currentSpace = match[2];
  const alternateSpace = currentSpace === ' ' ? THIN_SPACE : ' ';
  return filePath.replace(
    `${currentSpace}${match[3]}${match[4]}`,
    `${alternateSpace}${match[3]}${match[4]}`,
  );
}
```

### 3.4 FileEditTool: Why String Replacement Beats Diffs

FileEditTool uses an `old_string` / `new_string` paradigm rather than unified diffs or line-number-based editing. This is a deliberate design choice rooted in how LLMs generate text.

An LLM generating a unified diff must produce correct line numbers, handle context lines precisely, and get the hunk headers right. Any mistake in line numbering causes the patch to fail. With string replacement, the model only needs to reproduce a unique substring of the file and provide the replacement. No line numbers, no context lines, no hunk arithmetic. The model is far more reliable at this task.

The validation pipeline enforces several invariants:

```typescript
// tools/FileEditTool/FileEditTool.ts:148-155
if (old_string === new_string) {
  return {
    result: false,
    behavior: 'ask',
    message: 'No changes to make: old_string and new_string are exactly the same.',
    errorCode: 1,
  };
}
```

If `old_string` matches multiple locations in the file and `replace_all` is not set, the tool rejects the edit:

```typescript
// tools/FileEditTool/FileEditTool.ts:329-341
const matches = file.split(actualOldString).length - 1;
if (matches > 1 && !replace_all) {
  return {
    result: false,
    behavior: 'ask',
    message: `Found ${matches} matches of the string to replace, but replace_all is false.`,
    errorCode: 9,
  };
}
```

**Quote Normalization.** The model cannot produce curly quotes (Unicode characters like U+2018, U+2019, U+201C, U+201D), but many files contain them. The `findActualString` function handles this:

```typescript
// tools/FileEditTool/utils.ts:73-93
export function findActualString(
  fileContent: string, searchString: string
): string | null {
  // First try exact match
  if (fileContent.includes(searchString)) {
    return searchString;
  }
  // Try with normalized quotes
  const normalizedSearch = normalizeQuotes(searchString);
  const normalizedFile = normalizeQuotes(fileContent);
  const searchIndex = normalizedFile.indexOf(normalizedSearch);
  if (searchIndex !== -1) {
    return fileContent.substring(searchIndex, searchIndex + searchString.length);
  }
  return null;
}
```

And `preserveQuoteStyle` applies the same curly quote style to the replacement text, so edits preserve the file's typography.

**The Staleness Check.** The critical section between reading the file and writing the result is carefully designed to be synchronous:

```typescript
// tools/FileEditTool/FileEditTool.ts:442-468
// 2. Load current state and confirm no changes since last read
// Please avoid async operations between here and writing to disk to preserve atomicity
const { content: originalFileContents, fileExists, encoding, lineEndings: endings }
  = readFileForEdit(absoluteFilePath);

if (fileExists) {
  const lastWriteTime = getFileModificationTime(absoluteFilePath);
  const lastRead = readFileState.get(absoluteFilePath);
  if (!lastRead || lastWriteTime > lastRead.timestamp) {
    const isFullRead = lastRead && lastRead.offset === undefined
      && lastRead.limit === undefined;
    const contentUnchanged = isFullRead && originalFileContents === lastRead.content;
    if (!contentUnchanged) {
      throw new Error(FILE_UNEXPECTEDLY_MODIFIED_ERROR);
    }
  }
}
```

The comment "Please avoid async operations between here and writing to disk" is a maintenance instruction embedded in code -- an acknowledgment that the atomicity guarantee depends on there being no `await` between the staleness check and the write.

### 3.5 FileWriteTool: Creation vs. Overwrite

FileWriteTool is simpler than FileEditTool because it performs full-content replacement rather than surgical edits. But it shares the same safety infrastructure:

```typescript
// tools/FileWriteTool/FileWriteTool.ts:153-221
async validateInput({ file_path, content }, toolUseContext: ToolUseContext) {
  const fullFilePath = expandPath(file_path);

  // Reject writes to team memory files that contain secrets
  const secretError = checkTeamMemSecrets(fullFilePath, content);
  if (secretError) {
    return { result: false, message: secretError, errorCode: 0 };
  }

  // ... permission checks, UNC path security, stat for existence ...

  const readTimestamp = toolUseContext.readFileState.get(fullFilePath);
  if (!readTimestamp || readTimestamp.isPartialView) {
    return {
      result: false,
      message: 'File has not been read yet. Read it first before writing to it.',
      errorCode: 2,
    };
  }

  // Staleness check
  const lastWriteTime = Math.floor(fileMtimeMs);
  if (lastWriteTime > readTimestamp.timestamp) {
    return {
      result: false,
      message: 'File has been modified since read...',
      errorCode: 3,
    };
  }

  return { result: true };
}
```

The key difference from FileEditTool: FileWriteTool produces a structured diff in its output, showing what changed between the old and new content. This gives the model (and the user) visibility into what the write actually did, even though the input was a full content replacement.

### 3.6 GrepTool and GlobTool: Search as First-Class Citizens

GrepTool wraps ripgrep (`rg`) with a structured interface that handles three output modes:

```typescript
// tools/GrepTool/GrepTool.ts:53-57
output_mode: z.enum(['content', 'files_with_matches', 'count'])
  .optional()
  .describe('Output mode: "content" shows matching lines, ' +
    '"files_with_matches" shows file paths, "count" shows match counts.'),
```

The default mode is `files_with_matches`, which returns just file paths sorted by modification time. This is a deliberate choice -- returning full content for broad searches would consume too many tokens. The model can then read specific files with FileReadTool.

A key implementation detail is the `applyHeadLimit` function:

```typescript
// tools/GrepTool/GrepTool.ts:110-128
function applyHeadLimit<T>(
  items: T[], limit: number | undefined, offset: number = 0
): { items: T[]; appliedLimit: number | undefined } {
  if (limit === 0) {
    return { items: items.slice(offset), appliedLimit: undefined };
  }
  const effectiveLimit = limit ?? DEFAULT_HEAD_LIMIT;  // 250
  const sliced = items.slice(offset, offset + effectiveLimit);
  const wasTruncated = items.length - offset > effectiveLimit;
  return {
    items: sliced,
    appliedLimit: wasTruncated ? effectiveLimit : undefined,
  };
}
```

The `appliedLimit` is only set when truncation actually occurred. This tells the model "there are more results you have not seen" so it can paginate with `offset`.

GlobTool is the simpler sibling -- it wraps a glob library and returns matching file paths:

```typescript
// tools/GlobTool/GlobTool.ts:154-176
async call(input, { abortController, getAppState, globLimits }) {
  const start = Date.now();
  const limit = globLimits?.maxResults ?? 100;
  const { files, truncated } = await glob(
    input.pattern, GlobTool.getPath(input),
    { limit, offset: 0 }, abortController.signal,
    appState.toolPermissionContext,
  );
  const filenames = files.map(toRelativePath);
  return {
    data: { filenames, durationMs: Date.now() - start, numFiles: filenames.length, truncated },
  };
},
```

Both tools convert absolute paths to relative paths before returning results (`toRelativePath`), saving tokens in every response.

### 3.7 NotebookEditTool: Structured Document Editing

Jupyter notebooks are JSON files with a specific structure. NotebookEditTool operates on individual cells by ID rather than on raw text:

```typescript
// tools/NotebookEditTool/NotebookEditTool.ts:30-57
z.strictObject({
  notebook_path: z.string().describe('The absolute path to the Jupyter notebook file'),
  cell_id: z.string().optional().describe(
    'The ID of the cell to edit. When inserting, the new cell is placed after this cell.'
  ),
  new_source: z.string().describe('The new source for the cell'),
  cell_type: z.enum(['code', 'markdown']).optional(),
  edit_mode: z.enum(['replace', 'insert', 'delete']).optional(),
})
```

This tool uses `shouldDefer: true`, meaning its schema is only loaded when needed (via the ToolSearch mechanism discussed in Lesson 5). This keeps the base tool set lightweight while supporting specialized formats.

### 3.8 Result Persistence: What Happens When Output Is Too Large

The tool result storage system in `utils/toolResultStorage.ts` defines how large outputs are handled:

```typescript
// utils/toolResultStorage.ts:27-35
export const TOOL_RESULTS_SUBDIR = 'tool-results';
export const PERSISTED_OUTPUT_TAG = '<persisted-output>';
export const PERSISTED_OUTPUT_CLOSING_TAG = '</persisted-output>';
export const TOOL_RESULT_CLEARED_MESSAGE = '[Old tool result content cleared]';
```

Each tool declares its threshold:

| Tool | maxResultSizeChars | Notes |
|------|-------------------|-------|
| BashTool | 30,000 | Most common source of large output |
| GrepTool | 20,000 | Content-mode searches can be verbose |
| FileEditTool | 100,000 | Diffs can be large |
| FileWriteTool | 100,000 | Full file content in output |
| GlobTool | 100,000 | Many file paths |
| FileReadTool | Infinity | Opt-out: persisting would be circular |

When BashTool output exceeds 30K characters, the full output is saved to the `tool-results` directory and the model receives a preview with a file path:

```typescript
// tools/BashTool/BashTool.tsx:590-599
if (persistedOutputPath) {
  const preview = generatePreview(processedStdout, PREVIEW_SIZE_BYTES);
  processedStdout = buildLargeToolResultMessage({
    filepath: persistedOutputPath,
    originalSize: persistedOutputSize ?? 0,
    isJson: false,
    preview: preview.preview,
    hasMore: preview.hasMore
  });
}
```

The persistence threshold can be dynamically overridden via a GrowthBook feature flag (`tengu_satin_quoll`), allowing Anthropic to tune per-tool thresholds without code changes.

---

## 4. Design Patterns Catalog

### Pattern 1: Fail-Closed Allowlisting

The AST parser in `ast.ts` explicitly allowlists node types. Any unknown type causes the entire command to be classified as `too-complex`:

```
STRUCTURAL_TYPES = { program, list, pipeline, redirected_statement }
SEPARATOR_TYPES  = { &&, ||, |, ;, &, |&, \n }
```

**Rationale:** Denylists are incomplete by definition -- every new shell feature is a potential bypass. Allowlists are incomplete too, but their failure mode is safe: they ask the user.

### Pattern 2: Discriminated Union Output

FileReadTool uses a Zod discriminated union for its output, with the `type` field as the discriminant. This forces all consumers to handle every variant:

```typescript
z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), ... }),
  z.object({ type: z.literal('image'), ... }),
  // ...
])
```

**Rationale:** A text file, an image, and a PDF require completely different serialization for the API. The discriminated union makes this explicit at the type level.

### Pattern 3: Temporal Ordering via State Tracking

The `readFileState` Map enforces read-before-write:

```
Read(file.ts)  --> readFileState.set(path, { content, timestamp, offset, limit })
Edit(file.ts)  --> readFileState.get(path) --> compare timestamp --> proceed or reject
Write(file.ts) --> readFileState.get(path) --> compare timestamp --> proceed or reject
```

**Rationale:** Without this, the AI could overwrite file contents it has never seen, destroying user work.

### Pattern 4: Semantic Command Classification

Commands are classified into semantic categories (search, read, list, silent, neutral) to control UI behavior:

```
grep foo *.js  --> isSearch: true  --> collapsed display
cat README.md  --> isRead: true    --> collapsed display
mkdir build    --> silent           --> "Done" instead of "(No output)"
echo "---"     --> neutral          --> ignored in compound classification
```

**Rationale:** The UI should not expand every `ls` or `cat` to full height, but it should show full output for commands that create side effects.

### Pattern 5: Hidden Internal Fields

The `_simulatedSedEdit` field is included in the full schema but stripped from the model-facing schema:

```typescript
fullInputSchema().omit({ _simulatedSedEdit: true })
```

**Rationale:** The field is set programmatically after the user approves a sed edit preview. Exposing it to the model would allow it to bypass the preview-and-approve flow.

### Pattern 6: Lazy Schema Initialization

Every tool wraps its schema in `lazySchema()`:

```typescript
const inputSchema = lazySchema(() => z.strictObject({ ... }));
```

**Rationale:** Schema construction involves creating Zod objects, computing descriptions, and querying runtime values (like `getMaxTimeoutMs()`). Lazy evaluation defers this work until the schema is actually needed, improving startup time.

### Pattern 7: Deduplication via Staleness Detection

FileReadTool returns `file_unchanged` when the model re-reads a file it has already read at the same range without modification:

```typescript
if (mtimeMs === existingState.timestamp) {
  return { data: { type: 'file_unchanged', file: { filePath: file_path } } };
}
```

**Rationale:** Re-sending identical file content wastes cache_creation tokens. The earlier content is still in the conversation context.

### Pattern 8: Coordinate-Based Image Metadata

When FileReadTool returns an image, it includes dimension information:

```typescript
dimensions: z.object({
  originalWidth: z.number().optional(),
  originalHeight: z.number().optional(),
  displayWidth: z.number().optional(),
  displayHeight: z.number().optional(),
})
```

**Rationale:** The model may need to reason about pixel coordinates (e.g., "click at position (350, 200)"). Knowing the original and display dimensions allows correct coordinate mapping after resizing.

### Pattern 9: Token-Aware Output Limits

GrepTool converts absolute paths to relative paths before returning results:

```typescript
const relativeMatches = finalMatches.map(toRelativePath);
```

**Rationale:** `/Users/alice/projects/myapp/src/components/Button.tsx` is 56 characters. `src/components/Button.tsx` is 26 characters. Across 100 search results, this saves 3,000 characters -- roughly 750 tokens.

### Pattern 10: Structured Error Codes

Every validation failure returns a numeric `errorCode`:

```typescript
return { result: false, message: 'File does not exist.', errorCode: 4 };
return { result: false, message: 'File has not been read yet.', errorCode: 6 };
return { result: false, message: 'File has been modified since read.', errorCode: 7 };
return { result: false, message: 'String to replace not found.', errorCode: 8 };
```

**Rationale:** Error codes enable analytics, A/B testing, and programmatic error handling without parsing human-readable messages.

---

## 5. Best Practices Derived

### Principle 1: Decompose Capabilities, Don't Aggregate Them

Six specialized tools with narrow interfaces are safer and more controllable than one "filesystem" tool with a mode parameter. Each tool has a clear permission model: read tools never need write permission, search tools never need execution permission. This decomposition reduces the attack surface and simplifies permission rules.

### Principle 2: Parse, Don't Pattern-Match

When analyzing shell commands for safety, pattern matching with regular expressions is fundamentally inadequate. Shell syntax has quoting rules, operator precedence, word splitting, and glob expansion that regex cannot capture. AST-based parsing with a fail-closed allowlist is the only approach that provides reliable safety guarantees. The pure-TypeScript parser in Claude Code is validated against a 3,449-input golden corpus -- not a theoretical exercise.

### Principle 3: Enforce Read-Before-Write at the Tool Level

The read-before-write invariant prevents an entire category of data loss bugs. It forces the model to observe the current state of a file before modifying it, and it detects concurrent modifications (by users, linters, or other tools). This invariant is enforced in `validateInput`, not in application logic, making it impossible to bypass.

### Principle 4: Make Search Cheap and Encouraged

By providing dedicated GrepTool and GlobTool with auto-approval (they are always read-only), the system encourages the model to search before acting. A model that reads the wrong file or edits the wrong function wastes tokens and user patience. Search tools that require no permission prompt make exploration frictionless.

### Principle 5: Design for Token Economy

Every design decision in the tool output pipeline considers token cost: relative paths instead of absolute, `file_unchanged` stubs instead of duplicate content, `head_limit` defaults instead of unbounded results, structured persistence instead of truncation. In a system where every token costs money and consumes context window, these optimizations compound.

### Principle 6: Expose Distinct Failure Modes

FileEditTool has nine distinct error codes, each with a specific message. This allows the model to react appropriately: "file not found" prompts a search, "modified since read" prompts a re-read, "multiple matches" prompts a more specific `old_string`. Vague errors like "edit failed" would leave the model guessing.

### Principle 7: Make Security Boundaries Auditable

The `readOnlyCommandValidation.ts` file is over 400 lines of exhaustively documented flag allowlists. Each flag has a type annotation (`'none'`, `'string'`, `'number'`). Security-critical decisions are marked with `// SECURITY:` comments explaining the threat model. This makes the security surface auditable by humans and reviewable in pull requests.

### Principle 8: Use Hard Limits to Prevent Denial of Service

The bash parser has a 50ms timeout and a 50,000-node budget. FileEditTool rejects files over 1 GiB. FileReadTool blocks device files that would produce infinite output. BashTool persists outputs over 64 MB to disk with truncation. These hard limits prevent pathological inputs from consuming unbounded resources.

---

## 6. Non-Technical Translation

### The Master Craftsperson's Workshop

Imagine an AI assistant as a master craftsperson working in your workshop. The workshop has your tools, your materials, and your ongoing projects. You want the craftsperson to be productive, but you also want to make sure they do not accidentally cut through a load-bearing wall.

**BashTool is the power saw.** It can cut anything, which is why it has the most safety mechanisms. Before each cut, the craftsperson must describe what they are doing (the `description` field). A safety inspector examines the cutting plan at the structural level -- not just "is there a blade guard" (pattern matching) but "will this cut compromise the structure" (AST analysis). If the inspector cannot fully understand the plan, the craftsperson must ask you for approval. The saw has a timer that automatically shuts it off if a cut takes too long, and the option to move long cuts to a background station where they will not block other work.

**FileReadTool is the measuring tape and magnifying glass.** It measures (reads) without altering. It works on blueprints (text), photographs (images), specification sheets (PDFs), and lab notebooks (Jupyter). Before any measurement, it checks that you have given permission to enter that part of the workshop. It keeps a log of what was measured and when, so it can tell you "nothing has changed since you last looked" instead of re-measuring the same beam.

**FileEditTool is the precision chisel.** Rather than replacing entire planks (which FileWriteTool does), it makes targeted modifications. The craftsperson says "find this specific grain pattern and reshape it to this new pattern." If the pattern appears in multiple places, the craftsperson must explicitly say "yes, change all of them." If someone else has modified the plank since it was last inspected, the chisel refuses to work until a fresh inspection is done.

**GrepTool and GlobTool are the inventory system.** Before reaching for a tool or material, the craftsperson consults the inventory: "which boards have oak grain?" (content search) or "which boards are in the hardwood rack?" (pattern matching). These lookups are instant, require no special permission, and return organized results sorted by how recently each item was used.

The key insight is that each tool has a single, well-defined purpose with safety mechanisms appropriate to its risk level. The power saw has more guards than the measuring tape, not because measuring is unimportant, but because the consequences of a mistake are different.

---

## 7. Connections

### To Previous Lessons

**Lesson 1 (The 30,000-Foot View):** The tool system is the "effector" layer that Lesson 1 identified as the boundary between thinking and acting. Every concept discussed here -- permission checks, validation pipelines, result persistence -- happens in the space between the model's tool_use block and the actual filesystem operation.

**Lesson 2 (Startup and Initialization):** The `lazySchema()` pattern used by every tool in this lesson connects directly to the startup optimization strategies covered in Lesson 2. Schemas are not constructed until first use, which means a fresh session does not pay the cost of parsing all tool schemas before the first user message.

**Lesson 3 (State Management):** The `readFileState` Map that enforces read-before-write is a specialized piece of application state managed through the patterns described in Lesson 3. The `setAppState` function passed to BashTool's `runShellCommand` uses the same state update mechanism discussed there.

**Lesson 4 (The Type System):** The discriminated union output of FileReadTool (`z.discriminatedUnion('type', [...])`) is a concrete application of the type system patterns from Lesson 4. The Zod schemas with `strictObject` enforce the same boundary-validation philosophy discussed there. The `semanticNumber` and `semanticBoolean` wrappers handle the fact that LLMs sometimes output `"true"` instead of `true`.

**Lesson 5 (Tool Architecture):** This lesson is the concrete realization of the `buildTool` framework from Lesson 5. Every tool here follows the lifecycle: `validateInput` -> `checkPermissions` -> `call` -> `mapToolResultToToolResultBlockParam`. The `isReadOnly`, `isConcurrencySafe`, and `isSearchOrReadCommand` hooks discussed in Lesson 5 are implemented in full detail here.

### To Future Lessons

**Lesson 7 (Permission System):** The `checkPermissions` methods in every tool delegate to `checkReadPermissionForTool` or `checkWritePermissionForTool`. Lesson 7 will examine how these functions evaluate permission rules, how the allowlist/denylist system works, and how the user prompt flow integrates with the tool lifecycle.

**Lesson 8 (The Agent Loop):** The async generator pattern in `runShellCommand` and the `onProgress` callback connect to the agent loop's streaming architecture. Background task management (`spawnShellTask`, `backgroundExistingForegroundTask`) is part of the broader task system that Lesson 8 will cover.

**Lesson 9+ (Multi-Agent Architecture):** The `agentId` and `isMainThread` parameters in BashTool, and the `preventCwdChanges` flag for subagents, are early signals of the multi-agent architecture where subagents have restricted capabilities compared to the main thread.

---

## 8. Discussion Questions

**Question 1: The Safety-Usability Tradeoff.**
The AST parser classifies any command with an unknown node type as `too-complex`, triggering a permission prompt. This means common patterns like `for f in *.txt; do cat "$f"; done` require user approval even though they are harmless. How would you evaluate whether this level of conservatism is appropriate? What metrics would you track to determine if the system is too aggressive (too many false positives) or not aggressive enough (missed dangerous commands)?

**Question 2: String Replacement vs. Diffs.**
Claude Code chose `old_string/new_string` over unified diffs for FileEditTool. What are the failure modes of this approach? Consider cases where: (a) the model needs to make changes at multiple distant locations in a file, (b) the same string appears in comments and in code, (c) the model needs to insert content at a specific line without replacing anything. How does the `replace_all` flag address some of these? What would a hybrid approach look like?

**Question 3: The Read-Before-Write Invariant.**
FileWriteTool requires the model to read a file before overwriting it, even for a complete replacement. This adds a round-trip to the API. Under what circumstances might this invariant be relaxed? What information would you need to make that decision safely? Consider the case of creating a new file (which does not require a prior read) -- how does the system distinguish creation from overwrite?

**Question 4: Search Tool Token Economy.**
GrepTool defaults to `files_with_matches` mode (returning only file paths) with a `head_limit` of 250. This means a broad search returns at most 250 file paths, and the model must then read individual files. An alternative design would return matching lines by default. What are the tradeoffs? How does the choice interact with the context window size and the cost structure of the API?

**Question 5: The Sandbox Escape Hatch.**
BashTool provides a `dangerouslyDisableSandbox` parameter. The name itself is a warning. Under what circumstances is this parameter necessary? How does the system ensure that prompt-injected instructions cannot set this parameter? What would happen if the sandbox were always mandatory with no escape hatch?

---

## 9. Hands-On Exercise

### Part 1: Trace a Command Through the Safety Pipeline

Pick the command `git log --oneline -n 10 && cat README.md` and trace it through the following stages by reading the actual source code:

1. **Parsing:** How does `splitCommandWithOperators` in `utils/bash/commands.ts` decompose this into subcommands? What does `parseForSecurity` in `utils/bash/ast.ts` return?

2. **Read-Only Classification:** Walk through `checkReadOnlyConstraints` in `tools/BashTool/readOnlyValidation.ts`. Is `git log` in the `COMMAND_ALLOWLIST`? Are `--oneline` and `-n` in its `safeFlags`? What about `cat`?

3. **Permission Matching:** If a user has a permission rule `Bash(git *)`, does this command match? Trace through `preparePermissionMatcher` to find out.

4. **UI Classification:** Is this command search, read, list, or none? Trace through `isSearchOrReadBashCommand` to determine how the result is displayed.

### Part 2: Add a New Read-Only Command

Suppose you want to add `tokei` (a code statistics tool) to the read-only allowlist. Using the patterns in `readOnlyValidation.ts`:

1. Identify the safe flags for `tokei` (consult `tokei --help`).
2. Write a `CommandConfig` entry in the `COMMAND_ALLOWLIST` format.
3. Write an `additionalCommandIsDangerousCallback` that rejects `tokei` invocations with `--output` (which writes to a file).
4. Consider: should `tokei` respect `--` (double dash)? What is the security implication of getting this wrong?

### Part 3: Design a New File Tool

Design a `FileAppendTool` that appends content to a file rather than replacing or editing it. Consider:

1. What should the input schema look like? Does it need an `old_string`?
2. Should it require a prior read? What if the file does not exist yet?
3. How should it handle the `readFileState` -- should it update the timestamp?
4. What is its `maxResultSizeChars`? What should `mapToolResultToToolResultBlockParam` return?
5. Write the `validateInput` method, including at least three error conditions with distinct error codes.

### Part 4: Analyze the Parser Differential

Read the SECURITY comment on `git diff -S` in `readOnlyCommandValidation.ts` (around line 165). Then:

1. Explain the attack: what does `git diff -S -- --output=/tmp/pwned` do when the validator thinks `-S` takes no argument vs. when git knows it requires one?
2. Find another flag in the `GIT_READ_ONLY_COMMANDS` map that has a similar risk profile (a flag whose argument type is critical for security). Hint: look at `-G` and `-O`.
3. Write a test case that would have caught this bug before it was fixed.

---

## 10. Key Takeaways

- **Six tools, not one.** Claude Code decomposes filesystem access into BashTool, FileReadTool, FileEditTool, FileWriteTool, GrepTool, and GlobTool, each with its own permission model and safety constraints. This decomposition is a security architecture, not just an API design choice.

- **The bash parser is the security linchpin.** A pure-TypeScript parser produces tree-sitter-compatible ASTs and operates on an explicit allowlist of node types. Unknown node types cause fail-closed classification. This eliminates the parser-differential vulnerabilities inherent in regex-based command analysis.

- **String replacement beats diffs for LLMs.** The `old_string/new_string` paradigm avoids the line-numbering errors that make LLM-generated unified diffs unreliable. Quote normalization and the `replace_all` flag handle common edge cases.

- **Read-before-write prevents data loss.** The `readFileState` timestamp check ensures the model never overwrites content it has not observed, and detects concurrent modifications by users, linters, or other processes. The critical section between staleness check and write is kept synchronous.

- **Search is a first-class operation.** Dedicated GrepTool and GlobTool with auto-approval, structured output, pagination, and token-efficient path formatting make exploration cheap and safe, reducing the need for shell-based search commands.

- **Large outputs are persisted, not truncated.** When tool output exceeds `maxResultSizeChars`, the full output is saved to disk and the model receives a preview with a file path. This preserves information while staying within token budgets. Each tool declares its own threshold based on its output characteristics.

- **Every safety decision is documented.** Security-critical flag classifications include `// SECURITY:` comments explaining the threat model. Error codes are distinct and meaningful. The codebase is designed to be auditable by security reviewers, not just functional for developers.

---

*Next lesson: [Lesson 7] The Permission System -- how tools negotiate access with users, how allowlists and denylists compose, and how the permission prompt integrates with the tool lifecycle.*
