# Lesson 14: Keyboard & Input -- Vim Mode, Keybindings, and Voice

**Module IV: User Experience & Interface**
**Core Question:** How do you build an input system that serves both beginners and power users?

---

## 1. OPENING HOOK

There is an ancient divide in software that no amount of clever design has ever fully bridged: the gap between the user who wants to press Enter and move on, and the user who wants to press `ctrl+x ctrl+k` to kill all background agents without touching the mouse. Every sufficiently complex developer tool must eventually confront this divide. Text editors resolved it by bifurcating into camps -- Notepad for the first user, Vim for the second. IDEs resolved it by burying power features behind preference panes that most users never open. Neither solution is satisfying. The first user should not be punished with complexity they did not ask for. The second user should not be punished with a ceiling they cannot break through.

Claude Code's answer is a layered input architecture with three distinct subsystems, each targeting a different point on the novice-to-expert spectrum. At the base layer, a **configurable keybinding system** maps physical keystrokes to semantic actions through a resolver that supports single-key shortcuts, multi-key chord sequences, and context-sensitive bindings that change meaning depending on what the user is looking at. Above that, an optional **Vim emulation layer** implements a complete modal editing grammar with motions, operators, text objects, and a state machine that tracks which mode the user is in and what partial command they have entered. And at the frontier, a **voice input system** enables users to speak their prompts rather than type them, gated behind feature flags, authentication checks, and runtime dependency verification.

What makes this architecture worth studying is not any single subsystem in isolation, but how the three layers compose without interfering. The keybinding system does not know about Vim mode. Vim mode does not know about voice input. Voice input does not know about chord sequences. Yet all three share the same terminal input stream, the same React rendering pipeline, and the same action dispatch mechanism. The engineering challenge is not building any one of these features -- it is building all three on the same stdin without them stepping on each other.

---

## 2. CONCEPTUAL FOUNDATION

### The Three Layers of Input

Terminal input arrives as a stream of bytes. A single keystroke might produce one byte (`a`), two bytes (escape followed by a character for Alt-modified keys), or an arbitrary-length escape sequence (for arrow keys, function keys, and the kitty keyboard protocol). Before any of Claude Code's input systems can do their work, the Ink framework (the terminal React renderer covered in earlier lessons) must parse these bytes into structured `Key` objects with boolean flags for modifiers like `ctrl`, `shift`, `meta`, and `super`. This parsing happens in the `input-event.ts` layer, which fires `useInput` callbacks with a character string and a `Key` object. Everything in this lesson operates on those parsed objects, not on raw bytes.

The keybinding system sits at the first decision point: given a keystroke and a set of active UI contexts (is the user in the chat input? a confirmation dialog? the transcript viewer?), should this keystroke trigger a named action, begin a multi-key chord, or pass through to the text buffer? This is a pure matching problem -- no state mutation, no side effects, just a lookup that returns `match`, `chord_started`, `chord_cancelled`, `unbound`, or `none`. The system loads default bindings from code and optionally merges them with user-defined bindings from `~/.claude/keybindings.json`, with hot-reload support so changes take effect without restarting.

The Vim layer is structurally different. Where the keybinding system maps individual keystrokes to actions, Vim mode implements a *grammar* -- a composable language where `d` (delete) is an operator, `w` (word) is a motion, and `dw` means "delete to the next word." This grammar requires a state machine that remembers partial input: after the user presses `d`, the system enters an "operator pending" state where the next keystroke is interpreted as a motion, a text object scope, or a count. The state machine has eleven distinct states (`idle`, `count`, `operator`, `operatorCount`, `operatorFind`, `operatorTextObj`, `find`, `g`, `operatorG`, `replace`, `indent`) and transitions between them based on the next character. This is fundamentally more complex than a keybinding lookup -- it is a parser for a domain-specific language.

Voice input occupies a third architectural niche. It is not triggered by keyboard parsing at all in the traditional sense -- the user holds down the Space key (registered as the `voice:pushToTalk` action through the keybinding system), which activates a microphone recording session. Audio is streamed to a speech-to-text service, and the transcribed text is injected into the prompt input as if the user had typed it. The voice system must coordinate with the keybinding system (Space is both "push to talk" and "type a space character"), the authentication system (voice requires OAuth tokens), the platform (microphone access requires OS permissions), and a GrowthBook feature flag that can serve as an emergency kill switch.

### Context-Sensitive Binding

One of the most important design decisions in the keybinding system is *context sensitivity*. The same physical key can mean different things depending on the active UI state. In the `Chat` context, `escape` triggers `chat:cancel`. In the `Transcript` context, `escape` triggers `transcript:exit`. In the `Confirmation` context, `escape` triggers `confirm:no`. The system maintains a set of active contexts, and when resolving a keystroke, it filters bindings to only those whose context is currently active. This is how a single-key binding like `y` can mean "confirm yes" in a permission dialog without hijacking the letter `y` during normal text input -- the `Confirmation` context is only active when a dialog is showing.

### The Principle of Last Wins

Both the keybinding system and the Vim emulation follow a "last definition wins" override strategy. Default bindings are loaded first, then user bindings are appended. When resolving a keystroke, the system scans all bindings and keeps the last match. This means a user can override any default binding simply by defining the same key in the same context with a different action. They can also *unbind* a default by setting the action to `null`. This approach avoids the complexity of explicit priority numbers or inheritance chains -- the merge semantics are just array concatenation, and the resolution semantics are just "last match wins."

---

## 3. DEEP DIVE -- CODE WALKTHROUGH

### 3.1 The Parser: From Strings to Structured Keystrokes

Every keybinding begins life as a string like `"ctrl+shift+k"` or `"ctrl+x ctrl+e"`. The parser in `keybindings/parser.ts` transforms these strings into structured `ParsedKeystroke` objects:

```typescript
// keybindings/parser.ts
export function parseKeystroke(input: string): ParsedKeystroke {
  const parts = input.split('+')
  const keystroke: ParsedKeystroke = {
    key: '',
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
    super: false,
  }
  for (const part of parts) {
    const lower = part.toLowerCase()
    switch (lower) {
      case 'ctrl':
      case 'control':
        keystroke.ctrl = true
        break
      case 'alt':
      case 'opt':
      case 'option':
        keystroke.alt = true
        break
      case 'shift':
        keystroke.shift = true
        break
      case 'meta':
        keystroke.meta = true
        break
      case 'cmd':
      case 'command':
      case 'super':
      case 'win':
        keystroke.super = true
        break
      // ... special key aliases: esc -> escape, return -> enter, etc.
      default:
        keystroke.key = lower
        break
    }
  }
  return keystroke
}
```

Several design choices are worth noting. First, the parser accepts *multiple aliases* for the same modifier: `ctrl` and `control`, `alt` and `opt` and `option`, `cmd` and `command` and `super` and `win`. This is a usability decision -- users from macOS think "cmd," users from Windows think "win," and the parser accepts both. Second, special key names are normalized: `esc` becomes `escape`, `return` becomes `enter`, Unicode arrows like `↑` become `up`. This canonicalization ensures that the matching logic downstream never has to worry about variant spellings.

Chord parsing builds on keystroke parsing. A chord string like `"ctrl+x ctrl+e"` is split on whitespace and each segment is parsed independently:

```typescript
export function parseChord(input: string): Chord {
  // A lone space character IS the space key binding, not a separator
  if (input === ' ') return [parseKeystroke('space')]
  return input.trim().split(/\s+/).map(parseKeystroke)
}
```

The special case for a bare space character is a subtle but important edge case -- without it, the Space key could never be bound because the whitespace-splitting regex would consume it.

### 3.2 The Default Bindings: A Map of the Application

The `defaultBindings.ts` file is effectively a declarative specification of the entire application's keyboard interface. It defines bindings grouped by context:

```typescript
// keybindings/defaultBindings.ts (abbreviated)
export const DEFAULT_BINDINGS: KeybindingBlock[] = [
  {
    context: 'Global',
    bindings: {
      'ctrl+c': 'app:interrupt',
      'ctrl+d': 'app:exit',
      'ctrl+l': 'app:redraw',
      'ctrl+t': 'app:toggleTodos',
      'ctrl+o': 'app:toggleTranscript',
      'ctrl+r': 'history:search',
    },
  },
  {
    context: 'Chat',
    bindings: {
      escape: 'chat:cancel',
      'ctrl+x ctrl+k': 'chat:killAgents',  // A chord binding!
      enter: 'chat:submit',
      up: 'history:previous',
      down: 'history:next',
      'ctrl+x ctrl+e': 'chat:externalEditor',
      'ctrl+s': 'chat:stash',
    },
  },
  // ... Autocomplete, Settings, Confirmation, Tabs, Transcript,
  //     HistorySearch, Task, ThemePicker, Scroll contexts
]
```

The file also handles platform-specific bindings. Image paste is `ctrl+v` on most platforms but `alt+v` on Windows (where `ctrl+v` is intercepted by the system for clipboard paste). The mode-cycle key is `shift+tab` on platforms that support VT mode but `meta+m` on older Windows Terminal builds where modifier-only chords fail:

```typescript
const IMAGE_PASTE_KEY = getPlatform() === 'windows' ? 'alt+v' : 'ctrl+v'

const SUPPORTS_TERMINAL_VT_MODE =
  getPlatform() !== 'windows' ||
  (isRunningWithBun()
    ? satisfies(process.versions.bun, '>=1.2.23')
    : satisfies(process.versions.node, '>=22.17.0 <23.0.0 || >=24.2.0'))

const MODE_CYCLE_KEY = SUPPORTS_TERMINAL_VT_MODE ? 'shift+tab' : 'meta+m'
```

Feature-gated bindings use the `feature()` function from the bundler. Bindings for experimental features like `VOICE_MODE`, `QUICK_SEARCH`, `TERMINAL_PANEL`, and `KAIROS` are conditionally spread into the binding map, which means they are entirely absent from the binding list when the feature is disabled -- not just unreachable, but non-existent.

### 3.3 The Resolver: Matching Keystrokes to Actions

The resolver in `keybindings/resolver.ts` is the runtime heart of the keybinding system. It implements two levels of resolution: simple single-keystroke matching and chord-aware matching with state.

The simple resolver scans all bindings, filtering by active context, and returns the last match:

```typescript
export function resolveKey(
  input: string, key: Key,
  activeContexts: KeybindingContextName[],
  bindings: ParsedBinding[],
): ResolveResult {
  let match: ParsedBinding | undefined
  const ctxSet = new Set(activeContexts)
  for (const binding of bindings) {
    if (binding.chord.length !== 1) continue
    if (!ctxSet.has(binding.context)) continue
    if (matchesBinding(input, key, binding)) {
      match = binding  // last match wins
    }
  }
  if (!match) return { type: 'none' }
  if (match.action === null) return { type: 'unbound' }
  return { type: 'match', action: match.action }
}
```

The chord-aware resolver is more complex. It must handle five possible outcomes:

```typescript
export type ChordResolveResult =
  | { type: 'match'; action: string }       // Complete binding found
  | { type: 'none' }                        // No match, pass through
  | { type: 'unbound' }                     // Explicitly unbound (null action)
  | { type: 'chord_started'; pending: ParsedKeystroke[] }  // Prefix of a chord
  | { type: 'chord_cancelled' }             // Chord abandoned
```

The critical logic is the prefix check. When the user presses `ctrl+x`, the resolver must determine whether this is a complete single-key binding or the beginning of a chord like `ctrl+x ctrl+k`. It does this by checking whether any multi-keystroke binding starts with the current sequence. If so, it returns `chord_started` and the system enters a waiting state with a 1-second timeout. A subtle refinement handles null-unbinding: if a user unbinds `ctrl+x ctrl+k` by setting it to `null`, the system must not enter chord-wait on `ctrl+x` -- otherwise `ctrl+x` would become a dead key that swallows input for a second before timing out.

### 3.4 The Keybinding Hook: React Integration

The `useKeybinding` hook bridges the resolver into React components:

```typescript
// keybindings/useKeybinding.ts
export function useKeybinding(
  action: string,
  handler: () => void | false | Promise<void>,
  options: Options = {},
): void {
  const { context = 'Global', isActive = true } = options
  const keybindingContext = useOptionalKeybindingContext()

  // Register handler with the context for ChordInterceptor to invoke
  useEffect(() => {
    if (!keybindingContext || !isActive) return
    return keybindingContext.registerHandler({ action, context, handler })
  }, [action, context, handler, keybindingContext, isActive])

  const handleInput = useCallback(
    (input: string, key: Key, event: InputEvent) => {
      if (!keybindingContext) return
      const result = keybindingContext.resolve(input, key, uniqueContexts)
      switch (result.type) {
        case 'match':
          keybindingContext.setPendingChord(null)
          if (result.action === action) {
            if (handler() !== false) {
              event.stopImmediatePropagation()
            }
          }
          break
        case 'chord_started':
          keybindingContext.setPendingChord(result.pending)
          event.stopImmediatePropagation()
          break
        // ... chord_cancelled, unbound, none
      }
    },
    [action, context, handler, keybindingContext],
  )
  useInput(handleInput, { isActive })
}
```

Two important patterns emerge. First, the hook uses `event.stopImmediatePropagation()` to prevent other `useInput` handlers from firing once a binding is matched. This is how the keybinding system claims ownership of a keystroke -- downstream handlers never see it. Second, the handler can return `false` to indicate "not consumed," allowing the event to fall through. This is used by scroll handlers that return `false` when content fits on screen, letting a child component handle the wheel event for list navigation instead.

The companion `useKeybindings` (plural) hook accepts a map of action-to-handler pairs, reducing the number of `useInput` registrations when a component handles multiple actions:

```typescript
useKeybindings({
  'chat:submit': () => handleSubmit(),
  'chat:cancel': () => handleCancel(),
  'chat:stash': () => handleStash(),
}, { context: 'Chat' })
```

### 3.5 User Customization and Hot Reload

The `loadUserBindings.ts` module implements the full lifecycle for user-defined keybindings. User bindings live in `~/.claude/keybindings.json` and follow a specific format:

```json
{
  "$schema": "https://www.schemastore.org/claude-code-keybindings.json",
  "$docs": "https://code.claude.com/docs/en/keybindings",
  "bindings": [
    {
      "context": "Chat",
      "bindings": {
        "ctrl+shift+k": "chat:killAgents",
        "ctrl+x ctrl+k": null
      }
    }
  ]
}
```

The loading process has both synchronous and asynchronous paths. The synchronous path (`loadKeybindingsSyncWithWarnings`) is used during initial render -- React's `useState` initializer requires synchronous execution. The asynchronous path (`loadKeybindings`) is used during hot-reload. Both paths follow the same logic: parse the JSON, validate the structure, merge user bindings after defaults, and run validation:

```typescript
const userParsed = parseBindings(userBlocks)
// User bindings come after defaults, so they override
const mergedBindings = [...defaultBindings, ...userParsed]

// Run validation on user config
const duplicateKeyWarnings = checkDuplicateKeysInJson(content)
const warnings = [
  ...duplicateKeyWarnings,
  ...validateBindings(userBlocks, mergedBindings),
]
```

Hot-reload is powered by chokidar, which watches the keybindings file for changes. When the file is modified, the system reloads bindings and emits a signal through a pub-sub system (`createSignal`), which the React provider subscribes to. The watcher uses `awaitWriteFinish` with a 500ms stability threshold to avoid reloading mid-save when editors perform atomic writes.

Keybinding customization is currently gated behind a GrowthBook feature flag (`tengu_keybinding_customization_release`). External users receive only the default bindings -- the user config file is not even read, and the file watcher is not initialized.

### 3.6 Validation and Reserved Shortcuts

The validation system catches several classes of user errors. The validator in `keybindings/validate.ts` checks for:

- **Invalid context names**: Each block's `context` must be one of 17 valid values (`Global`, `Chat`, `Autocomplete`, `Confirmation`, `Help`, `Transcript`, `HistorySearch`, `Task`, `ThemePicker`, `Settings`, `Tabs`, `Attachments`, `Footer`, `MessageSelector`, `DiffDialog`, `ModelPicker`, `Select`, `Plugin`)
- **Malformed keystroke strings**: Empty key parts, unparseable combinations
- **Reserved shortcuts**: Keys that cannot be rebound because they are hardcoded or intercepted by the terminal

The reserved shortcuts system in `reservedShortcuts.ts` defines three categories:

```typescript
// Cannot be rebound -- hardcoded in Claude Code
export const NON_REBINDABLE: ReservedShortcut[] = [
  { key: 'ctrl+c', reason: 'Cannot be rebound - used for interrupt/exit (hardcoded)', severity: 'error' },
  { key: 'ctrl+d', reason: 'Cannot be rebound - used for exit (hardcoded)', severity: 'error' },
  { key: 'ctrl+m', reason: 'Cannot be rebound - identical to Enter in terminals (both send CR)', severity: 'error' },
]

// Intercepted by the terminal/OS
export const TERMINAL_RESERVED: ReservedShortcut[] = [
  { key: 'ctrl+z', reason: 'Unix process suspend (SIGTSTP)', severity: 'warning' },
  { key: 'ctrl+\\', reason: 'Terminal quit signal (SIGQUIT)', severity: 'error' },
]

// macOS-specific OS interceptions
export const MACOS_RESERVED: ReservedShortcut[] = [
  { key: 'cmd+c', reason: 'macOS system copy', severity: 'error' },
  { key: 'cmd+v', reason: 'macOS system paste', severity: 'error' },
  // ... cmd+x, cmd+q, cmd+w, cmd+tab, cmd+space
]
```

The `ctrl+m` reservation is a terminal archaeology detail worth noting: in terminals, `ctrl+m` produces the same byte (0x0D, carriage return) as the Enter key. No amount of keybinding configuration can distinguish them. Reserving `ctrl+m` prevents users from creating bindings that would either shadow Enter or silently fail.

### 3.7 Vim Mode: The State Machine

The Vim emulation is implemented as a pure state machine in four files: `types.ts` (state definitions), `transitions.ts` (state transitions), `motions.ts` (cursor movement), and `operators.ts` (text manipulation). The types file contains an ASCII art state diagram that serves as both documentation and specification:

```typescript
// vim/types.ts
export type VimState =
  | { mode: 'INSERT'; insertedText: string }
  | { mode: 'NORMAL'; command: CommandState }

export type CommandState =
  | { type: 'idle' }
  | { type: 'count'; digits: string }
  | { type: 'operator'; op: Operator; count: number }
  | { type: 'operatorCount'; op: Operator; count: number; digits: string }
  | { type: 'operatorFind'; op: Operator; count: number; find: FindType }
  | { type: 'operatorTextObj'; op: Operator; count: number; scope: TextObjScope }
  | { type: 'find'; find: FindType; count: number }
  | { type: 'g'; count: number }
  | { type: 'operatorG'; op: Operator; count: number }
  | { type: 'replace'; count: number }
  | { type: 'indent'; dir: '>' | '<'; count: number }
```

This is a textbook application of TypeScript's discriminated union pattern. Each state variant carries exactly the data needed for the next transition, and TypeScript's exhaustiveness checking ensures that the transition function handles every state. The `CommandState` type IS the state machine specification -- reading the type tells you what states exist and what data each state carries.

The transition function dispatches based on the current state type:

```typescript
// vim/transitions.ts
export function transition(
  state: CommandState, input: string, ctx: TransitionContext,
): TransitionResult {
  switch (state.type) {
    case 'idle':       return fromIdle(input, ctx)
    case 'count':      return fromCount(state, input, ctx)
    case 'operator':   return fromOperator(state, input, ctx)
    case 'operatorCount': return fromOperatorCount(state, input, ctx)
    // ... 7 more states
  }
}
```

Each `from*` function returns either a `next` state (continue parsing) or an `execute` callback (perform the action). For example, from the `idle` state, pressing `d` transitions to `{ type: 'operator', op: 'delete', count: 1 }`. From the `operator` state, pressing `w` produces an `execute` callback that calls `executeOperatorMotion('delete', 'w', 1, ctx)`. Pressing `d` again (in the operator state) triggers `executeLineOp('delete', count, ctx)` -- the classic `dd` for deleting a line.

### 3.8 Vim Motions, Operators, and Text Objects

The Vim grammar decomposes into three orthogonal concepts:

**Motions** are pure cursor-movement functions. The `resolveMotion` function takes a key, a `Cursor` object, and a count, and returns a new `Cursor` position without modifying anything:

```typescript
// vim/motions.ts
function applySingleMotion(key: string, cursor: Cursor): Cursor {
  switch (key) {
    case 'h': return cursor.left()
    case 'l': return cursor.right()
    case 'j': return cursor.downLogicalLine()
    case 'k': return cursor.upLogicalLine()
    case 'w': return cursor.nextVimWord()
    case 'b': return cursor.prevVimWord()
    case 'e': return cursor.endOfVimWord()
    case '0': return cursor.startOfLogicalLine()
    case '^': return cursor.firstNonBlankInLogicalLine()
    case '$': return cursor.endOfLogicalLine()
    case 'G': return cursor.startOfLastLine()
    // ...
  }
}
```

Motions are classified as *inclusive* (the character at the destination is affected by operators) or *exclusive*, and as *characterwise* or *linewise* (operating on full lines when combined with operators). These classifications determine how the operator range is calculated.

**Operators** (`delete`, `change`, `yank`) act on a range determined by a motion or text object. The `executeOperatorMotion` function computes the range from the current cursor to the motion target, then applies the operation:

```typescript
// vim/operators.ts
export function executeOperatorMotion(
  op: Operator, motion: string, count: number, ctx: OperatorContext,
): void {
  const target = resolveMotion(motion, ctx.cursor, count)
  if (target.equals(ctx.cursor)) return
  const range = getOperatorRange(ctx.cursor, target, motion, op, count)
  applyOperator(op, range.from, range.to, ctx, range.linewise)
  ctx.recordChange({ type: 'operator', op, motion, count })
}
```

Every operator records its change for dot-repeat (`ctx.recordChange`), enabling the `.` command to replay the last edit.

**Text objects** define ranges by structure rather than movement. The `findTextObject` function supports word objects (`iw`, `aw`), WORD objects (`iW`, `aW`), and delimiter-pair objects (`i"`, `a(`, `i{`, etc.):

```typescript
// vim/textObjects.ts
const PAIRS: Record<string, [string, string]> = {
  '(': ['(', ')'], ')': ['(', ')'], b: ['(', ')'],
  '[': ['[', ']'], ']': ['[', ']'],
  '{': ['{', '}'], '}': ['{', '}'], B: ['{', '}'],
  '<': ['<', '>'], '>': ['<', '>'],
  '"': ['"', '"'], "'": ["'", "'"], '`': ['`', '`'],
}
```

Word objects use grapheme-aware iteration through the `Intl.Segmenter` API, which correctly handles Unicode characters, emoji, and combining marks. This is not merely academic correctness -- developers working with internationalized codebases or emoji-laden comments need cursor movement to respect grapheme boundaries, not byte boundaries.

### 3.9 Voice Input: Feature-Gated Multimodal Input

The voice input system is the most lightly integrated of the three input layers. Its entry point is `voice/voiceModeEnabled.ts`, which defines a three-check gate:

```typescript
// voice/voiceModeEnabled.ts
export function isVoiceModeEnabled(): boolean {
  return hasVoiceAuth() && isVoiceGrowthBookEnabled()
}
```

`hasVoiceAuth()` verifies that the user has a valid Anthropic OAuth token (voice uses the `voice_stream` endpoint on claude.ai, which is not available with API keys, Bedrock, Vertex, or Foundry). `isVoiceGrowthBookEnabled()` checks a kill-switch flag (`tengu_amber_quartz_disabled`) that can be flipped remotely to disable voice mode in an emergency.

The `/voice` command in `commands/voice/voice.ts` performs a thorough preflight sequence before enabling voice mode:

1. Check authentication (OAuth token exists)
2. Check kill-switch (GrowthBook flag)
3. Check voice stream API availability
4. Check recording tool availability (SoX or equivalent)
5. Request microphone permission from the OS
6. Enable voice mode in user settings
7. Display activation message with the configured push-to-talk key

The push-to-talk key is registered through the standard keybinding system. In `defaultBindings.ts`, when the `VOICE_MODE` feature is enabled, `space` is bound to `voice:pushToTalk` in the `Chat` context. This creates an interesting tension: the Space key must serve double duty as both a text input character and a voice activation trigger. The resolution is that the voice system uses hold-to-talk semantics (press and hold starts recording, release stops it), while normal space produces a character on keyup.

### 3.10 Typeahead: Intelligent Command Completion

The `useTypeahead` hook in `hooks/useTypeahead.tsx` is a large and complex module that handles command suggestion, file path completion, shell history completion, and inline ghost text. While a full walkthrough exceeds this lesson's scope, its integration with the keybinding system is worth noting.

Typeahead registers its own keybindings through the `useKeybindings` hook for actions like `autocomplete:accept`, `autocomplete:dismiss`, `autocomplete:previous`, and `autocomplete:next`. It also uses `useRegisterKeybindingContext` to declare when the `Autocomplete` context is active (when suggestions are visible), which enables context-sensitive binding resolution -- the `tab` key means "accept suggestion" when autocomplete is visible, but "cycle tabs" when a tab navigator is focused.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: Discriminated Union State Machine (Vim Types)

The `CommandState` type is a discriminated union where each variant carries exactly the data needed for the next transition. TypeScript's exhaustiveness checking in `switch` statements ensures that every state is handled. This eliminates an entire class of bugs where a state machine enters an unhandled state.

**Where it appears:** `vim/types.ts` -- `CommandState` with 11 variants.

### Pattern 2: Last-Wins Override (Binding Resolution)

Default bindings are loaded first, user bindings are appended after. Resolution scans forward and keeps the last match. This turns configuration merging into simple array concatenation and avoids explicit priority systems.

**Where it appears:** `loadUserBindings.ts` -- `[...defaultBindings, ...userParsed]`; `resolver.ts` -- forward scan with `match = binding`.

### Pattern 3: Context-Scoped Activation (Keybinding Contexts)

Components register and unregister their context on mount/unmount. The resolver only considers bindings whose context is in the active set. This prevents bindings from leaking across UI states without requiring explicit enable/disable logic.

**Where it appears:** `KeybindingContext.tsx` -- `registerActiveContext`/`unregisterActiveContext`; all `useKeybinding` calls specify a `context` option.

### Pattern 4: Ref-and-State Parallel (Chord State)

The chord pending state is maintained in both a React ref (for immediate synchronous access during input handling) and React state (for triggering re-renders when the UI needs to update). This dual-track approach acknowledges that React's asynchronous state updates are too slow for keyboard input processing.

**Where it appears:** `KeybindingProviderSetup.tsx` -- `pendingChordRef` for synchronous access, `pendingChordState` for re-renders.

### Pattern 5: Pure Functions with Context Injection (Vim Operations)

All Vim operations receive an `OperatorContext` parameter that provides the functions they need (`setText`, `setOffset`, `enterInsert`, `getRegister`, `setRegister`, `recordChange`). The operations themselves are pure in the sense that they have no hidden dependencies -- everything they need is passed in through the context.

**Where it appears:** `vim/operators.ts` -- every `execute*` function takes an `OperatorContext`.

### Pattern 6: Event Stopping as Ownership Claim (stopImmediatePropagation)

When a keybinding matches, the handler calls `event.stopImmediatePropagation()` to prevent downstream handlers from seeing the keystroke. This establishes a clear ownership model: the first matching handler claims the event, and no other handler can respond to it.

**Where it appears:** `useKeybinding.ts` -- called on `match`, `chord_started`, and `unbound` results.

### Pattern 7: Platform-Aware Defaults (Conditional Bindings)

Platform detection at import time produces different binding constants for different environments. Windows gets `alt+v` for image paste; macOS gets `ctrl+v`. Older Windows Terminal gets `meta+m` for mode cycle; everything else gets `shift+tab`. This keeps platform awareness in the configuration layer rather than scattering it through handler code.

**Where it appears:** `defaultBindings.ts` -- `IMAGE_PASTE_KEY`, `MODE_CYCLE_KEY`, `SUPPORTS_TERMINAL_VT_MODE`.

### Pattern 8: Multi-Gate Feature Enablement (Voice Mode)

Voice mode checks three independent gates: feature flag (build-time), GrowthBook kill-switch (runtime remote), and OAuth authentication (user-specific). Each gate is a separate function that can be checked independently, and the top-level `isVoiceModeEnabled()` composes them. This allows different parts of the system to check different subsets of the gates depending on their needs.

**Where it appears:** `voice/voiceModeEnabled.ts` -- `isVoiceGrowthBookEnabled()`, `hasVoiceAuth()`, `isVoiceModeEnabled()`.

### Pattern 9: Telemetry-Driven Migration (Fallback Tracking)

The `useShortcutDisplay` hook and `getShortcutDisplay` function both accept a `fallback` parameter and log a telemetry event when the fallback is used. This creates an observability signal that tells the team exactly which components have not yet been migrated to the keybinding system. Once no fallback events are logged, the migration is complete and the fallback parameter can be removed.

**Where it appears:** `keybindings/shortcutFormat.ts`, `keybindings/useShortcutDisplay.ts` -- `keybinding_fallback_used` events.

### Pattern 10: Grapheme-Safe Text Processing (Unicode Correctness)

The Vim text object implementation iterates through text using `Intl.Segmenter` to correctly handle multi-byte Unicode characters, combining marks, and emoji. This prevents cursor movement from landing in the middle of a grapheme cluster.

**Where it appears:** `vim/textObjects.ts` -- `getGraphemeSegmenter().segment(text)` in `findWordObject`.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Separate Configuration from Execution

The keybinding system maintains a strict separation between the *what* (which key maps to which action) and the *how* (what happens when an action fires). The resolver knows nothing about what `chat:submit` does -- it only knows that `enter` in the `Chat` context maps to that action string. The handler that calls `handleSubmit()` knows nothing about which key triggered it. This separation is what makes the system configurable: users can change the mapping without touching handler code, and developers can change handler behavior without touching bindings.

### Principle 2: Make Invalid States Unrepresentable

The Vim `CommandState` type makes it impossible to construct nonsensical states. You cannot have an `operatorFind` state without an operator. You cannot have an `operatorTextObj` state without a scope. The type system enforces the invariant that every state carries exactly the data needed for the next transition. This eliminates runtime checks for "is the operator set?" because the compiler already guarantees it.

### Principle 3: Use Multiple Storage Mechanisms for Different Access Patterns

The chord state is stored in both a ref (synchronous access) and state (React re-renders). The active context set is stored in a ref rather than state because input handlers need to see the current value immediately, not after a React render cycle. This is a pragmatic acknowledgment that React's concurrent rendering model is fundamentally at odds with the synchronous nature of keyboard input processing.

### Principle 4: Reserve Escape Hatches for the Platform

The reserved shortcuts system explicitly documents which keys the application cannot claim because the operating system or terminal intercepts them first. Rather than letting users discover this through silent failure, the validator warns them upfront. The `ctrl+m = Enter` reservation is particularly instructive -- it documents a terminal behavior that most developers have never encountered.

### Principle 5: Gate Progressive Complexity Behind Feature Flags

Voice mode, chord bindings, and keybinding customization are all gated behind feature flags. A user who never enables voice mode pays zero cognitive or runtime cost for its existence. A user who never creates `keybindings.json` never triggers the file watcher. The system adds complexity only when the user opts in.

### Principle 6: Design for Observability During Migration

The keybinding migration uses telemetry-driven fallback tracking to monitor progress. Every component that still uses a hardcoded shortcut string logs a `keybinding_fallback_used` event. This transforms a potentially invisible migration (did we migrate everything?) into a measurable one (are any fallback events still being logged?).

### Principle 7: Normalize Early, Match Late

The parser normalizes modifier aliases, key names, and platform-specific variations at parse time. By the time a binding reaches the resolver, all variations have been collapsed into a canonical form. This means the matching logic can be a simple equality check rather than a case-insensitive, alias-aware comparison.

---

## 6. NON-TECHNICAL TRANSLATION

Imagine you are designing the control panel for a spaceship. The ship has hundreds of functions: navigation, life support, weapons, communications, docking. You need a control system that works for three kinds of crew members.

**The first crew member** just completed basic training. They know that the big red button fires thrusters and the green button opens comms. They do not want to learn anything else right now. They need a panel where the most important controls are clearly labeled, always in the same place, and impossible to confuse with each other. This is Claude Code's default keybinding system: `ctrl+c` interrupts, `Enter` submits, `Escape` cancels. No configuration needed, no surprises.

**The second crew member** is a veteran pilot who has flown seventeen different ship models. They have muscle memory for specific control sequences and find the default layout inefficient. They want to remap the weapons to the left panel and comms to the right, and they want to create macro sequences -- press the nav button, then the star chart button, to jump directly to a saved route. This is the keybinding customization system: users edit `~/.claude/keybindings.json` to remap keys, create chord sequences, and unbind defaults they do not use.

**The third crew member** speaks a different language entirely. They do not think in terms of buttons and panels -- they think in *verbs* and *objects*. "Rotate the ship 30 degrees starboard" is not a button press; it is a composition of an action (rotate), a target (the ship), and a parameter (30 degrees starboard). In vim terms: `30l` means "move right 30 positions" -- a count (30), a motion (l). `d2w` means "delete 2 words" -- an operator (d), a count (2), a motion (w). This crew member does not press buttons; they speak a grammar.

The spaceship's control system must accommodate all three. The default panel cannot be cluttered with the veteran's custom macros. The veteran's remappings cannot break the beginner's labeled buttons. The grammar system cannot interfere with either -- it is an alternative control language, not a replacement for the button panel. And when a crew member needs to give a voice command instead of pressing a button, the ship's computer must understand the spoken instruction and translate it into the same internal command that a button press would produce.

This is exactly the architecture of Claude Code's input system: defaults for beginners, customization for power users, a modal grammar for experts, and voice for everyone -- all feeding into the same action dispatch pipeline.

---

## 7. CONNECTIONS

### Backward Connections

- **Lesson 1 (The 30,000-Foot View)**: The keybinding system's context sensitivity is a local manifestation of the application's overall component architecture. Each context corresponds to a UI component or overlay from the component tree.

- **Lesson 2 (Startup & Initialization)**: The `earlyInput.ts` module (covered in Lesson 2) captures keystrokes typed before the REPL initializes. The keybinding system inherits these buffered keystrokes -- they are replayed through the same `useInput` pipeline once the provider is mounted, ensuring no early input is lost.

- **Lesson 3 (State Management)**: The Vim state machine is a local state machine (React `useState`) that sits alongside the global state managed by `AppState`. The keybinding context uses React context providers, connecting to the same React state propagation patterns discussed in Lesson 3.

- **Lesson 4 (The Type System)**: The `CommandState` discriminated union is one of the most elegant type system applications in the codebase, demonstrating how TypeScript's algebraic data types can encode a complete state machine with compiler-enforced exhaustiveness.

- **Lesson 7 (The Permission System)**: Confirmation dialogs use the `Confirmation` keybinding context, where `y` means `confirm:yes` and `n` means `confirm:no`. This context activation is how the permission system's UI integrates with the keybinding system without special-casing.

- **Lesson 9 (The Query Loop)**: The `chat:submit` action, triggered by pressing `Enter` in the `Chat` context, is the entry point that initiates a query loop iteration. The keybinding system is the bridge between physical keystrokes and the orchestration logic.

- **Lesson 12 (Skills & Commands)**: The `/vim` command toggles between normal and vim editing modes by persisting an `editorMode` preference. The `/voice` command toggles voice mode. Both are `LocalCommand` instances that modify configuration state, demonstrating the same command architecture covered in Lesson 12.

### Forward Connections

- **Lesson 15+ (Terminal Rendering)**: The keybinding display system (`keystrokeToDisplayString`) must know the platform to show "opt" on macOS vs "alt" on Linux. This connects to the terminal rendering layer's platform detection and the ink framework's layout engine.

- **Future lessons on testing**: The keybinding system is highly testable because the resolver and parser are pure functions. The Vim state machine's `transition` function is a pure function from `(state, input, context)` to `(nextState, execute?)`. Both can be unit-tested without any React rendering.

---

## 8. DISCUSSION QUESTIONS

**Question 1:** The keybinding system uses "last match wins" for override semantics, meaning user bindings simply appended after defaults take precedence. What are the tradeoffs of this approach compared to an explicit priority system where each binding has a numeric priority? When would the simpler approach break down?

**Question 2:** The Vim `CommandState` type has 11 variants, each carrying different data. An alternative design might use a single state object with optional fields (e.g., `{ operator?: Operator; count?: number; find?: FindType }`). What bugs would the optional-fields approach enable that the discriminated union prevents? Could you construct a concrete example of an invalid state that the union type makes unrepresentable?

**Question 3:** The chord timeout is hardcoded at 1000ms. What user experience problems would arise if this timeout were too short (200ms) or too long (5000ms)? Should this be user-configurable? What are the risks of making it configurable?

**Question 4:** Voice mode is gated behind three independent checks: a build-time feature flag, a runtime GrowthBook kill-switch, and an authentication check. Why is a single gate insufficient? What failure modes does each additional gate protect against? Could you design a scenario where the kill-switch is essential but the feature flag alone would not have helped?

**Question 5:** The keybinding system prevents users from rebinding `ctrl+c`, `ctrl+d`, and `ctrl+m`. But it only *warns* about `ctrl+z` (process suspend) rather than preventing it. What is the reasoning behind this asymmetry? Under what circumstances might a user legitimately want to rebind `ctrl+z` in a terminal application?

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace a Chord Binding

Starting from `defaultBindings.ts`, trace the complete lifecycle of the chord binding `ctrl+x ctrl+e` (external editor) when a user presses `ctrl+x` followed by `ctrl+e`:

1. How does `parseChord('ctrl+x ctrl+e')` produce a two-element `Chord` array?
2. When the user presses `ctrl+x`, walk through `resolveKeyWithChordState`. What does it return? Why does it check for longer chords before checking for exact matches?
3. What happens to the `pendingChordRef` and `pendingChordState`? Why are both needed?
4. When `ctrl+e` is pressed within the 1000ms timeout, walk through the second call to `resolveKeyWithChordState`. How does it construct `testChord` from the pending state plus the new keystroke?
5. What happens if the user presses `ctrl+e` *after* the timeout expires?

### Part 2: Add a Custom Keybinding

Without modifying any source code, write a `keybindings.json` file that:

1. Rebinds `chat:submit` from `Enter` to `ctrl+Enter` (hint: you need to use `ctrl+return` or check how Enter is represented)
2. Adds a chord binding `ctrl+k ctrl+c` that triggers `chat:cancel` in the Chat context
3. Unbinds the default `ctrl+s` stash shortcut
4. Run through the validation logic mentally: which of your bindings would generate warnings? Which would be accepted?

### Part 3: Extend the Vim State Machine

The current Vim implementation does not support the `gU` (uppercase) or `gu` (lowercase) operator motions. Design the type additions needed to support them:

1. What new `CommandState` variant would you add?
2. What would the transition from `g` state look like for `U` and `u`?
3. Write the `executeCase` operator function signature, following the pattern of `executeOperatorMotion`.
4. How would you handle `gUU` (uppercase the entire line), analogous to how `dd` is handled?

### Part 4: Analyze the Context System

Draw a diagram showing which keybinding contexts are active in each of the following UI states:

1. The user is typing a prompt with no suggestions visible
2. The user has typed `/` and autocomplete suggestions are showing
3. A file permission dialog is displayed
4. The user has pressed `ctrl+o` and is viewing the transcript

For each state, identify which bindings would match if the user pressed `escape`, and explain why context priority determines the outcome.

---

## 10. KEY TAKEAWAYS

- **The keybinding system decouples physical keys from semantic actions.** A keystroke like `ctrl+t` maps to an action name like `app:toggleTodos`, and components register handlers by action name, not by key. This separation enables user customization without touching handler code.

- **Chord support turns a flat key-to-action map into a tree.** Multi-key sequences like `ctrl+x ctrl+k` require the resolver to maintain pending state, check for longer chord prefixes before committing to a match, and time out incomplete sequences. The 1-second chord timeout balances responsiveness with usability.

- **Context-sensitive bindings prevent key collisions across UI states.** The same physical key (`escape`, `y`, `tab`) can trigger different actions depending on which contexts are active. Components register and unregister contexts on mount/unmount, creating a dynamic resolution scope.

- **The Vim state machine demonstrates the power of discriminated unions.** Eleven state variants with TypeScript exhaustiveness checking eliminate an entire class of "invalid state" bugs. The state type IS the documentation -- reading the type definition tells you how the system works.

- **Vim's grammar is compositional:** operators (`d`, `c`, `y`) combine with motions (`w`, `b`, `$`) and text objects (`iw`, `a"`) to create commands. This compositionality is what gives Vim its power -- a small number of operators and motions produce a combinatorial explosion of editing commands.

- **Voice input is the most heavily gated feature in the input system.** Three independent checks (build-time feature flag, runtime kill-switch, authentication) must all pass before voice mode activates. The `/voice` command performs five additional runtime checks (API availability, recording tools, microphone permission) before enabling the feature.

- **Hot-reload with validation feedback creates a fast iteration loop for customization.** Users can edit `keybindings.json` and see changes take effect within 500ms, with validation warnings surfaced through the notification system and detailed diagnostics available through `/doctor`.
