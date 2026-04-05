# Lesson 13: Terminal UI -- Building a Rich Interface in the Console

**Module IV: User Experience & Interface**
**Core Question:** How do you create a sophisticated, interactive UI inside a terminal?

---

## 1. OPENING HOOK

When most developers think of terminal applications, they imagine green text on a black background -- static, line-oriented, and fundamentally limited. The terminal is where you type commands and read output. It is not where you build a scrollable viewport with mouse-aware text selection, bidirectional text rendering, double-buffered screen updates, and a component model that supports focus management, hit testing, and keyboard event bubbling. And yet that is precisely what Claude Code does. The application you interact with when you run `claude` is not a simple readline wrapper around an API call. It is a full React application, rendered not to a browser DOM but to a grid of terminal cells, with a custom reconciler bridging React's virtual tree to ANSI escape sequences.

This is not Ink as the open-source community knows it. The original Ink library provided a React-like framework for terminal UIs, but Claude Code's fork has diverged so far that it constitutes a complete terminal rendering engine. The codebase includes its own screen buffer abstraction with interned style pools, a double-buffered frame system that diffs cell-by-cell to produce minimal terminal updates, a scroll system with adaptive drain rates for smooth animation, SGR mouse tracking with hit testing and event bubbling, text selection with clipboard integration, bidirectional text reordering for RTL scripts, and hardware-accelerated scroll regions via DECSTBM. This is a GPU-less browser engine that paints to a character grid at 60fps.

The engineering challenge is formidable. A browser has pixels and a GPU compositor. A terminal has a character grid, ANSI escape codes for styling, and a cursor that moves sequentially. There is no z-index, no CSS grid, no hardware compositing. Every visual effect -- color, bold, underline, selection highlighting, search match indication -- must be achieved through SGR (Select Graphic Rendition) codes applied to individual cells. Every layout decision must be computed by a flexbox engine (Yoga) and then projected onto integer character coordinates. Every screen update must be diffed against the previous frame and serialized into the minimal set of cursor moves and character writes that transform one screen state into another. This lesson examines how all of that works.

---

## 2. CONCEPTUAL FOUNDATION

### The Browser Analogy, Made Real

The architecture of Claude Code's terminal UI maps almost one-to-one onto a web browser's rendering pipeline. Understanding this mapping is the key to understanding the entire system. In a browser, you have: a DOM tree (the document structure), a style system (CSS), a layout engine (the box model), a paint step (rasterizing to pixels), and a compositor (managing layers and screen updates). Claude Code replicates each of these layers for the terminal:

- **DOM tree**: `dom.ts` defines a tree of `DOMElement` and `TextNode` objects with familiar operations -- `appendChild`, `insertBefore`, `removeChild`, `setAttribute`. Nodes have types like `ink-root`, `ink-box`, `ink-text`, `ink-virtual-text`, `ink-link`, and `ink-raw-ansi`.
- **Style system**: `styles.ts` defines a CSS-like `Styles` type with flexbox properties (flexDirection, flexGrow, flexShrink, gap, margin, padding), positioning (position: absolute/relative, top/left/bottom/right), overflow handling, and border configuration.
- **Layout engine**: Yoga (Facebook's cross-platform flexbox engine) computes the position and size of every node, producing integer coordinates suitable for terminal cell placement.
- **Paint step**: `render-node-to-output.ts` walks the DOM tree, reads Yoga-computed positions, and writes styled characters into a `Screen` buffer -- a 2D grid of cells, each storing a character, a style ID, a width classification, and a hyperlink reference.
- **Compositor**: `log-update.ts` diffs the current screen against the previous frame, produces a `Diff` (an array of `Patch` objects), optimizes it, and writes it to stdout wrapped in synchronized-output sequences (BSU/ESU) to prevent tearing.

### React as the Programming Model

The choice to use React as the programming model is not incidental -- it is the architectural linchpin. React's declarative component model means that application developers (the Claude Code team) never think about cursor positioning, ANSI escape codes, or screen diffing. They write components like `<Box flexDirection="column"><Text bold>Hello</Text></Box>` and the rendering pipeline handles everything downstream. The reconciler (`reconciler.ts`) bridges React's fiber tree to the Ink DOM using the `react-reconciler` package. When React decides that a `<Box>` needs updating, the reconciler calls `setStyle()` and `markDirty()` on the corresponding `DOMElement`. When React commits, `resetAfterCommit` triggers Yoga layout and then schedules a render.

This separation of concerns is what makes the system manageable despite its complexity. The REPL screen (`screens/REPL.tsx`) is a 100-import, feature-dense React component that manages conversation history, permission dialogs, prompt input, background tasks, voice integration, and team coordination. It does not contain a single ANSI escape code. All of the terminal complexity is encapsulated below the component layer.

### Double Buffering and Frame Management

The system maintains two `Frame` objects -- `frontFrame` and `backFrame` -- following the classic double-buffer pattern from computer graphics. Each frame contains a `Screen` (the cell grid), a viewport size, and a cursor position. The renderer writes into the back buffer; the diff engine compares back against front; after the diff is written to the terminal, the buffers swap. This prevents tearing and enables the system to detect exactly which cells changed between frames.

A `Screen` is not merely a 2D array of characters. It is a typed-array-backed structure with interned pools for memory efficiency. Characters are interned in a `CharPool` (with an ASCII fast-path using a direct `Int32Array` lookup), styles are interned in a `StylePool` (with a single-bit flag encoding whether a style has a visible effect on space characters), and hyperlinks are interned in a `HyperlinkPool`. This interning means that comparing two cells for equality is an integer comparison, not a string comparison -- critical when diffing a screen of 80x50 = 4,000 cells at 60fps.

### The Alternate Screen

Terminals support two screen buffers: the main screen (where scrollback lives) and the alternate screen (a fixed viewport with no scrollback, used by programs like vim and less). Claude Code uses the alternate screen for its full interactive mode. The `AlternateScreen` component enters the alternate screen via DEC private mode 1049, constrains its children to the terminal height, and optionally enables SGR mouse tracking. On unmount, it restores the main screen, preserving the user's scrollback. This is why you can run `claude`, interact with it, and find your previous terminal history intact when you exit.

---

## 3. DEEP DIVE -- CODE WALKTHROUGH

### 3.1 The DOM: A Terminal Document Model

The DOM layer (`ink/dom.ts`) provides the structural foundation. Every visual element is either a `DOMElement` (a container with children, attributes, styles, and an optional Yoga layout node) or a `TextNode` (a leaf containing a string value). The element types are:

```typescript
// ink/dom.ts:19-27
export type ElementNames =
  | 'ink-root'
  | 'ink-box'
  | 'ink-text'
  | 'ink-virtual-text'
  | 'ink-link'
  | 'ink-progress'
  | 'ink-raw-ansi'
```

Node creation (`dom.ts:110-131`) conditionally attaches a Yoga layout node. `ink-virtual-text`, `ink-link`, and `ink-progress` do not get their own Yoga nodes -- they are inline elements whose layout is determined by their parent `ink-text`. Text nodes (`ink-text`) receive a custom Yoga measure function that computes the width and height of their text content, accounting for wrapping, ANSI codes, and grapheme clustering:

```typescript
// ink/dom.ts:125-129
if (nodeName === 'ink-text') {
  node.yogaNode?.setMeasureFunc(measureTextNode.bind(null, node))
} else if (nodeName === 'ink-raw-ansi') {
  node.yogaNode?.setMeasureFunc(measureRawAnsiNode.bind(null, node))
}
```

The `DOMElement` type carries rich state beyond what a browser DOM node would have. It includes scroll state (`scrollTop`, `pendingScrollDelta`, `scrollHeight`, `scrollViewportHeight`, `stickyScroll`), scroll anchor references for deferred position computation, a `dirty` flag for incremental rendering, an `isHidden` flag for Suspense-like hide/unhide, and an `_eventHandlers` record that stores click, focus, blur, keydown, mouseenter, and mouseleave handlers. The separation of event handlers from attributes is deliberate: handler identity changes (new closure on re-render) should not trigger a repaint, so they are stored outside the attribute-equality path that controls the blit optimization.

### 3.2 The Reconciler: Bridging React and the Terminal DOM

The reconciler (`ink/reconciler.ts`) is a `react-reconciler` host configuration -- the same interface React Native uses to target mobile platforms. It maps React's tree operations to Ink's DOM:

```typescript
// ink/reconciler.ts:224-239
const reconciler = createReconciler<
  ElementNames, Props, DOMElement, DOMElement, TextNode,
  DOMElement, unknown, unknown, DOMElement, HostContext,
  null, NodeJS.Timeout, -1, null
>({
  getRootHostContext: () => ({ isInsideText: false }),
  prepareForCommit: () => { ... },
  resetAfterCommit(rootNode) {
    // 1. Record commit timing
    // 2. Trigger Yoga layout via onComputeLayout
    // 3. Trigger render via onRender (production) or onImmediateRender (test)
  },
  ...
})
```

The `resetAfterCommit` callback is the heartbeat of the rendering pipeline. After React finishes reconciling the fiber tree and mutating the Ink DOM, `resetAfterCommit` fires. It first calls `onComputeLayout()`, which sets the root width to the terminal column count and runs `yogaNode.calculateLayout()`. Then it calls `onRender()` (production) or `onImmediateRender()` (test), which triggers the screen painting pipeline.

The reconciler's `createInstance` method translates React element types to DOM node types. It enforces structural constraints -- a `<Box>` nested inside a `<Text>` throws an error, because block-level elements cannot appear inside inline text. Text elements nested inside other text elements are automatically promoted to `ink-virtual-text`, which participates in text layout without creating a separate Yoga node.

A subtle detail: the `HostContext` tracks whether we are inside a text container (`isInsideText`). This context propagates through `getChildHostContext`, allowing the reconciler to make the `ink-text` to `ink-virtual-text` promotion decision without walking the tree. This is the same pattern React DOM uses to enforce that `<p>` cannot contain `<div>`.

### 3.3 The Screen Buffer: A Cell Grid with Interned Pools

The `Screen` abstraction (`ink/screen.ts`) is the single most performance-critical data structure in the rendering pipeline. It represents the terminal as a flat grid of cells, where each cell is a packed representation of a character, a style, a width classification, and a hyperlink reference.

Characters and styles are interned in shared pools to enable integer-equality comparisons during diffing:

```typescript
// ink/screen.ts:21-53
export class CharPool {
  private strings: string[] = [' ', ''] // Index 0 = space, 1 = empty
  private ascii: Int32Array = initCharAscii()

  intern(char: string): number {
    // ASCII fast-path: direct array lookup
    if (char.length === 1) {
      const code = char.charCodeAt(0)
      if (code < 128) {
        const cached = this.ascii[code]!
        if (cached !== -1) return cached
        const index = this.strings.length
        this.strings.push(char)
        this.ascii[code] = index
        return index
      }
    }
    // Unicode slow path: Map lookup
    const existing = this.stringMap.get(char)
    if (existing !== undefined) return existing
    ...
  }
}
```

The `StylePool` is even more clever. It interns arrays of `AnsiCode` objects and returns an integer ID where **bit 0 encodes whether the style has a visible effect on space characters**:

```typescript
// ink/screen.ts:129-141
intern(styles: AnsiCode[]): number {
  const key = styles.length === 0 ? '' : styles.map(s => s.code).join('\0')
  let id = this.ids.get(key)
  if (id === undefined) {
    const rawId = this.styles.length
    this.styles.push(styles.length === 0 ? [] : styles)
    id = (rawId << 1) |
      (styles.length > 0 && hasVisibleSpaceEffect(styles) ? 1 : 0)
    this.ids.set(key, id)
  }
  return id
}
```

This single-bit flag allows the renderer to skip space characters that have no visible styling with a bitwise AND -- no function call, no array lookup. When you are iterating over 4,000+ cells per frame, this matters.

The `StylePool` also caches style transitions. Converting from style A to style B requires computing the ANSI diff (which codes to reset, which to add). The `transition()` method caches this by a composite key of `(fromId, toId)`, achieving zero allocations after the first occurrence of each style pair:

```typescript
// ink/screen.ts:153-162
transition(fromId: number, toId: number): string {
  if (fromId === toId) return ''
  const key = fromId * 0x100000 + toId
  let str = this.transitionCache.get(key)
  if (str === undefined) {
    str = ansiCodesToString(diffAnsiCodes(this.get(fromId), this.get(toId)))
    this.transitionCache.set(key, str)
  }
  return str
}
```

The `CellWidth` enum handles the perennial terminal headache of wide characters (CJK, emoji). A wide character occupies two terminal columns but is stored as a single `Wide` cell followed by a `SpacerTail` cell. The renderer skips spacer tails during output. Additional width types handle soft-wrap boundaries for wide characters (`SpacerHead`) -- a wide character at the end of a line that would overflow gets a spacer at the line end and the actual character wraps to the next line:

```typescript
// ink/screen.ts:289-298
export const enum CellWidth {
  Narrow = 0,      // Normal character, width 1
  Wide = 1,        // CJK/emoji, width 2 (this cell has the character)
  SpacerTail = 2,  // Second column of a wide character (skip during render)
  SpacerHead = 3,  // End-of-line spacer when wide char wraps to next line
}
```

### 3.4 The Render Pipeline: From DOM Tree to Screen Buffer

The rendering pipeline begins in `render-node-to-output.ts`, which walks the Ink DOM tree and writes characters into the `Screen` via an `Output` abstraction. The `Output` object (`ink/output.ts`) collects write, blit, clear, and clip operations and applies them to the screen buffer.

A critical optimization is **blit-based incremental rendering**. When a DOM node's position and size have not changed since the previous frame, the renderer can copy (blit) that region from the previous screen buffer instead of re-rendering it:

```typescript
// ink/render-node-to-output.ts:29-42
// Per-frame scratch: set when any node's yoga position/size differs from
// its cached value, or a child was removed. Read by ink.tsx to decide
// whether the full-damage sledgehammer is needed this frame.
let layoutShifted = false
```

The `nodeCache` stores the screen-coordinate rectangle of each node after rendering. On the next frame, if a node's Yoga-computed position and size match its cached rectangle, the renderer blits the region from the previous screen instead of re-rendering the node's subtree. This is the terminal equivalent of a browser's "damage rectangles" optimization -- only re-paint what actually changed.

Text rendering involves several stages. First, text nodes are "squashed" -- adjacent text and virtual-text nodes are merged into styled segments. Then the text is wrapped according to the `textWrap` style property (wrap, truncate-end, truncate-middle, truncate-start). The wrapping is ANSI-aware: it understands escape codes and does not break in the middle of an escape sequence. After wrapping, the text is run through bidirectional text reordering (`bidi.ts`) on platforms that lack native bidi support (Windows Terminal, VS Code's xterm.js):

```typescript
// ink/bidi.ts:29-37
function needsBidi(): boolean {
  if (needsSoftwareBidi === undefined) {
    needsSoftwareBidi =
      process.platform === 'win32' ||
      typeof process.env['WT_SESSION'] === 'string' ||
      process.env['TERM_PROGRAM'] === 'vscode'
  }
  return needsSoftwareBidi
}
```

Finally, the styled, wrapped, bidi-reordered text is decomposed into grapheme clusters (via `Intl.Segmenter`), each cluster's terminal width is computed, and the results are written cell-by-cell into the screen buffer.

### 3.5 The Diff Engine: Minimal Terminal Updates

The `LogUpdate` class (`ink/log-update.ts`) is responsible for the final and most latency-sensitive step: converting a screen buffer into terminal output. It compares the back buffer (new frame) against the front buffer (what the terminal currently shows) and produces a `Diff` -- an array of `Patch` objects representing cursor moves, style changes, character writes, hyperlink transitions, and screen clears.

The diff engine operates at the cell level. For each row, it walks left-to-right comparing cells between the two screens. When it encounters a changed cell, it emits a cursor move to that position, transitions to the new style, and writes the character. Unchanged cells are skipped entirely -- no cursor move, no write. This is why a frame where only a spinner character changes produces a diff of approximately 3 patches (cursor-move, style-transition, character) instead of rewriting all 4,000 cells.

The `optimize()` function (`ink/optimizer.ts`) applies a single-pass optimization over the diff array:

```typescript
// ink/optimizer.ts:6-15
// Rules applied:
// - Remove empty stdout patches
// - Merge consecutive cursorMove patches
// - Remove no-op cursorMove (0,0) patches
// - Concat adjacent style patches
// - Dedupe consecutive hyperlinks with same URI
// - Cancel cursor hide/show pairs
// - Remove clear patches with count 0
```

A particularly important optimization is **hardware scroll regions**. When a `ScrollBox` scrolls its content, the diff engine can detect that the screen content shifted vertically by N rows. Instead of rewriting every row, it emits a DECSTBM (Set Top and Bottom Margins) sequence to define a scroll region, then a CSI S/T (Scroll Up/Down) to shift the content in hardware. The terminal moves the existing character data in its buffer, and the diff engine only needs to fill in the newly exposed rows:

```typescript
// ink/render-node-to-output.ts:49
export type ScrollHint = { top: number; bottom: number; delta: number }
```

### 3.6 Keyboard Input: From Raw Bytes to Semantic Events

Keyboard input arrives as raw bytes on stdin. The `parse-keypress.ts` module transforms these bytes into structured `ParsedKey` objects. This is harder than it sounds, because terminal input is a historical mess of overlapping, ambiguous escape sequences.

The parser handles multiple keyboard protocols:

1. **Legacy sequences**: Arrow keys, function keys, and modifier combinations encoded as VT100/xterm escape sequences (e.g., `\x1b[A` for up arrow).
2. **CSI u (Kitty keyboard protocol)**: A modern unambiguous encoding where `ESC [ codepoint ; modifier u` represents any key with any modifier (e.g., `ESC[13;2u` for Shift+Enter).
3. **modifyOtherKeys**: An xterm extension using `ESC [ 27 ; modifier ; keycode ~` (note: modifier and keycode are in reverse order compared to CSI u).
4. **SGR mouse events**: `ESC [ < button ; col ; row M/m` for mouse press/release/motion, including wheel events (button codes 64/65).
5. **Bracketed paste**: Text between `ESC[200~` and `ESC[201~` markers is delivered as a single paste event, not as individual keystrokes.

The parser also recognizes **terminal responses** -- sequences that are answers to queries, not user input:

```typescript
// ink/parse-keypress.ts:96-111
export type TerminalResponse =
  | { type: 'decrpm'; mode: number; status: number }
  | { type: 'da1'; params: number[] }
  | { type: 'da2'; params: number[] }
  | { type: 'kittyKeyboard'; flags: number }
  | { type: 'cursorPosition'; row: number; col: number }
  | { type: 'osc'; code: number; data: string }
  | { type: 'xtversion'; name: string }
```

These are syntactically distinguishable from keyboard input and are routed to a terminal querier that probes for capabilities at startup (XTVERSION for terminal identification, DECRQM for mode support, DA1/DA2 for device attributes).

Once parsed, key events are dispatched through two parallel paths: the legacy `EventEmitter` path (for `useInput` hooks) and the DOM event dispatcher (for `onKeyDown`/`onKeyDownCapture` handlers). The DOM path implements full capture/bubble semantics matching the browser model:

```typescript
// ink/events/dispatcher.ts:46-79
function collectListeners(target, event): DispatchListener[] {
  // Walk from target to root
  // Capture handlers prepended (root-first)
  // Bubble handlers appended (target-first)
  // Result: [root-cap, ..., parent-cap, target-cap, target-bub, ...]
}
```

### 3.7 Focus Management: A Terminal Tab Order

The `FocusManager` class (`ink/focus.ts`) implements a DOM-like focus system. It tracks an `activeElement` and a focus stack (capped at 32 entries to prevent unbounded growth). Focus changes dispatch `FocusEvent` objects through the capture/bubble event system, enabling components to respond to focus transitions.

Focus can be acquired through three mechanisms:
1. **Auto-focus**: A component with `autoFocus` receives focus when it mounts (`commitMount` in the reconciler).
2. **Tab cycling**: Tab/Shift+Tab cycle through nodes with `tabIndex >= 0`, matching the HTML tab order.
3. **Click-to-focus**: Mouse clicks on a node with a numeric `tabIndex` attribute focus that node.

When a focused node is removed from the tree, the focus manager restores focus to the most recently focused still-mounted node from the stack -- similar to how a browser restores focus when a focused element is removed:

```typescript
// ink/focus.ts:57-82
handleNodeRemoved(node: DOMElement, root: DOMElement): void {
  this.focusStack = this.focusStack.filter(
    n => n !== node && isInTree(n, root),
  )
  if (!this.activeElement) return
  if (this.activeElement !== node && isInTree(this.activeElement, root)) return

  const removed = this.activeElement
  this.activeElement = null
  this.dispatchFocusEvent(removed, new FocusEvent('blur', null))

  while (this.focusStack.length > 0) {
    const candidate = this.focusStack.pop()!
    if (isInTree(candidate, root)) {
      this.activeElement = candidate
      this.dispatchFocusEvent(candidate, new FocusEvent('focus', removed))
      return
    }
  }
}
```

### 3.8 Hit Testing and Mouse Events

Claude Code supports mouse interaction when running in the alternate screen with SGR mouse tracking enabled. The `hit-test.ts` module translates mouse coordinates to DOM elements by walking the render tree and checking each node's screen-coordinate rectangle (stored in `nodeCache` during rendering):

```typescript
// ink/hit-test.ts:18-41
export function hitTest(node, col, row): DOMElement | null {
  const rect = nodeCache.get(node)
  if (!rect) return null
  if (col < rect.x || col >= rect.x + rect.width ||
      row < rect.y || row >= rect.y + rect.height) return null
  // Later siblings paint on top; reverse traversal returns topmost hit
  for (let i = node.childNodes.length - 1; i >= 0; i--) {
    const child = node.childNodes[i]!
    if (child.nodeName === '#text') continue
    const hit = hitTest(child, col, row)
    if (hit) return hit
  }
  return node
}
```

Click events bubble up from the hit node through `parentNode`, matching browser semantics. The `dispatchClick` function also handles click-to-focus by finding the nearest ancestor with a numeric `tabIndex`. Hover events (`onMouseEnter`/`onMouseLeave`) implement the non-bubbling enter/leave semantics of the browser -- moving between children does not re-fire on the parent.

Text selection is a separate system (`ink/selection.ts`) that operates on screen-buffer coordinates rather than DOM coordinates. Selection tracks an anchor (where the mouse went down) and a focus (where the mouse currently is), supporting character, word, and line selection modes. Word boundaries use a character-class system that matches iTerm2's defaults (letters, digits, and path-separator characters like `/`, `.`, `-`, `~` form words). Selection state is applied as a post-render overlay: after the screen buffer is populated, `applySelectionOverlay` walks the selected range and replaces each cell's style with its `withSelectionBg` variant, applying a solid background color that preserves the cell's foreground styling.

---

## 4. DESIGN PATTERNS CATALOG

### Pattern 1: The Custom Host Reconciler

**Where**: `ink/reconciler.ts`
**What**: Using `react-reconciler` to target a non-browser host environment.
**Why**: Enables React's component model, hooks, Suspense, and concurrent features for terminal rendering without reimplementing any of React's core algorithms. The reconciler is a thin translation layer (~400 lines) that maps React's tree operations to Ink's DOM operations.

### Pattern 2: Interned Object Pools

**Where**: `ink/screen.ts` -- `CharPool`, `StylePool`, `HyperlinkPool`
**What**: Interning strings and style arrays into integer IDs so that equality checks become integer comparisons.
**Why**: The diff engine compares 4,000+ cells per frame. String equality is O(n) in string length; integer equality is O(1). The ASCII fast-path in `CharPool` (direct `Int32Array` index) avoids even the `Map.get` overhead for the most common characters.

### Pattern 3: Double Buffering with Dirty Tracking

**Where**: `ink/ink.tsx` (frontFrame/backFrame), `ink/dom.ts` (dirty flag), `ink/renderer.ts`
**What**: Maintaining two screen buffers and a per-node dirty flag. The renderer writes into the back buffer; the diff engine compares back vs. front; after writing the diff, buffers swap.
**Why**: Prevents tearing (the terminal never shows a half-updated frame) and enables incremental rendering (clean nodes can blit from the previous frame instead of re-rendering).

### Pattern 4: Blit-Based Incremental Rendering

**Where**: `ink/render-node-to-output.ts`, `ink/node-cache.ts`
**What**: Caching each node's screen-coordinate rectangle and, when the position/size is unchanged, copying the region from the previous frame's screen buffer instead of re-rendering.
**Why**: Most frames change very little (a spinner ticks, a character appears in the input). Blitting unchanged regions reduces rendering from O(total cells) to O(changed cells).

### Pattern 5: Bit-Packed Style Metadata

**Where**: `ink/screen.ts:129` -- the `intern` method's bit-0 flag
**What**: Encoding a boolean property (whether a style has a visible effect on space characters) directly into the least significant bit of the style ID.
**Why**: The renderer can skip unstyled spaces with `if (!(styleId & 1))` -- a single bitwise AND, no memory access, no function call. This eliminates the most common cells (empty space) from the render path.

### Pattern 6: Hardware Scroll Regions (DECSTBM)

**Where**: `ink/render-node-to-output.ts` (ScrollHint), `ink/log-update.ts` (scroll region emission)
**What**: When content scrolls vertically, emitting DEC Set Top and Bottom Margins + scroll commands instead of rewriting every row.
**Why**: Hardware scroll moves character data inside the terminal's buffer, which is faster than rewriting rows over the wire. The diff engine only needs to fill the newly exposed rows, reducing a full-viewport rewrite to a partial one.

### Pattern 7: Adaptive Scroll Drain

**Where**: `ink/render-node-to-output.ts:124-176` -- `drainAdaptive` and `drainProportional`
**What**: Accumulating scroll deltas and draining them across multiple frames at a capped rate, with different strategies for xterm.js (fixed-step) and native terminals (proportional).
**Why**: Fast mouse wheel flicks can accumulate dozens of scroll-row deltas. Applying them all at once produces a jarring jump. Draining them across frames creates smooth animation. The dual strategy accounts for xterm.js's different wheel event characteristics (fewer, larger deltas) vs. native terminals (many small deltas).

### Pattern 8: Synchronized Output (DEC 2026)

**Where**: `ink/terminal.ts:70-100`, frame writing in `ink/ink.tsx`
**What**: Wrapping frame updates in BSU (Begin Synchronized Update) / ESU (End Synchronized Update) sequences.
**Why**: Without synchronized output, the terminal may display intermediate states as the cursor moves and characters are written. BSU tells the terminal to buffer all output until ESU, then display the complete frame atomically. This eliminates visible flicker on supported terminals.

### Pattern 9: Capture/Bubble Event Dispatch

**Where**: `ink/events/dispatcher.ts`
**What**: Collecting event listeners from target to root in two phases (capture: root-first prepend; bubble: target-first append) and dispatching through the collected list.
**Why**: Matches browser semantics exactly, enabling components to intercept events at the capture phase (e.g., a dialog capturing Escape before inner components see it) and to stop propagation at any point.

### Pattern 10: Post-Render Overlay Composition

**Where**: `ink/selection.ts` (applySelectionOverlay), `ink/searchHighlight.ts` (applySearchHighlight), `ink/render-to-screen.ts` (applyPositionedHighlight)
**What**: Applying selection highlighting, search match highlighting, and position-based highlights as cell-style mutations after the main render pass, rather than during it.
**Why**: These visual effects cross component boundaries (a selection can span multiple messages, a search match can span multiple text nodes). Post-render overlay avoids threading highlight state through every component and keeps the render pass clean. The `StylePool.withSelectionBg()` and `withCurrentMatch()` methods compose new styles from existing ones by manipulating ANSI code arrays.

---

## 5. BEST PRACTICES DERIVED

### Principle 1: Intern Everything You Compare Repeatedly

The `CharPool`, `StylePool`, and `HyperlinkPool` demonstrate that when you compare objects thousands of times per second, the cost of comparison dominates. Interning converts O(n) string comparisons to O(1) integer comparisons. The corollary: design your hot-path data structures for comparison speed, not for human readability.

### Principle 2: Separate the Declarative Model from the Imperative Output

React components never emit ANSI codes. The reconciler never computes terminal positions. The screen buffer never knows about React. Each layer has one job and communicates through well-defined interfaces (DOM nodes, Screen objects, Diff arrays). This separation enabled the team to rewrite the diff engine without touching a single component, and to add mouse support without modifying the layout engine.

### Principle 3: Make the Common Case Free

Most cells in most frames are unchanged. The blit optimization makes unchanged cells cost nothing. Most cells are spaces with no styling. The bit-0 flag makes them cost one bitwise AND. Most style transitions between adjacent cells are identity transitions. The `transition()` cache returns an empty string in O(1). Identify your common case and engineer it to near-zero cost.

### Principle 4: Match Platform Conventions Exactly

The selection system matches iTerm2's word-boundary rules. The keyboard event system matches browser `KeyboardEvent` semantics. The focus system matches HTML tabIndex behavior. The event dispatcher matches DOM capture/bubble order. By matching existing conventions, the system is immediately familiar to developers who know either terminal conventions or web conventions -- and Claude Code's developers know both.

### Principle 5: Use Synchronized Output to Hide Complexity

Without BSU/ESU, every cursor move and character write is visible to the user as it happens, producing flicker. With synchronized output, the terminal buffers everything and paints atomically. This is the terminal equivalent of `requestAnimationFrame` -- it lets you write your rendering code as a sequential series of operations without worrying about when the user sees intermediate states.

### Principle 6: Degrade Gracefully Across Terminal Diversity

The codebase is littered with terminal detection: `isXtermJs()`, `process.env.TERM_PROGRAM`, XTVERSION probing, DECRPM mode queries. Each feature (synchronized output, extended key reporting, mouse tracking, hyperlinks, progress reporting) has a runtime capability check. The UI works on every terminal -- it just works *better* on terminals that support modern features.

### Principle 7: Profile-Driven Optimization with Instrumentation

The `FrameEvent` type captures per-frame timing for every phase (renderer, diff, optimize, write, yoga, commit) plus Yoga-specific counters (visited nodes, measured nodes, cache hits, live nodes). The `CLAUDE_CODE_DEBUG_REPAINTS` and `CLAUDE_CODE_COMMIT_LOG` environment variables enable detailed render-time logging. This instrumentation is not afterthought debugging -- it is the feedback loop that drove the blit optimization, the hardware scroll optimization, and the adaptive drain tuning.

---

## 6. NON-TECHNICAL TRANSLATION

### The Theater Stage Analogy

Imagine a theater where the stage is a grid of tiles, each tile capable of displaying one letter in one color. The audience (the terminal emulator) can only see the stage from the front -- there is no depth, no transparency, no overlapping layers. The director (React) works from a script (the component tree) and tells the stage manager (the reconciler) what scenes to set up. The stage manager communicates with the set designers (the DOM and Yoga layout engine), who figure out where every piece of scenery goes on the tile grid.

But here is the constraint that makes it interesting: changing a tile is expensive. You cannot just repaint the whole stage between scenes -- the audience would see stagehands running around. Instead, you have two identical stages side by side, hidden behind curtains (double buffering). The set designers paint the new scene on the hidden stage. Then an inspector (the diff engine) walks both stages tile by tile, noting which tiles differ. The stagehands change only those specific tiles on the visible stage, doing it all during a single blackout (synchronized output).

The prompt input is like an actor's spotlight (the declared cursor position) -- it tells the audience where to look, and the subtitling system (IME) knows to display its text there. When the audience clicks on a tile (mouse click), ushers (the hit-test system) figure out which part of the set was clicked, walk through the backstage hierarchy (event bubbling) to find the relevant scene director, and relay the message.

The scroll system is like a set on rollers. Instead of repainting every tile when the scenery shifts up, the stagehands physically slide the set (hardware scroll via DECSTBM) and only paint the newly revealed strip at the bottom. For fast scene changes, they do not try to slide the whole thing at once -- they move it a few tiles at a time across several blackouts (adaptive drain), creating the illusion of smooth motion.

---

## 7. CONNECTIONS

### To Previous Lessons

- **Lesson 1 (30,000-Foot View)**: The Ink rendering engine is one of the three major subsystems identified in the architectural overview, alongside the query loop and the tool system. This lesson fills in the "how does the user actually see anything?" gap.
- **Lesson 2 (Startup & Initialization)**: Startup creates the `Ink` instance, which initializes the double buffer, the style pools, the focus manager, and the reconciler container. The `Ink` constructor at `ink.tsx:180` is the birth of the rendering engine.
- **Lesson 3 (State Management)**: React state management (useState, useRef, context) is the mechanism by which UI components communicate with the rendering engine. The `ScrollBox` component's imperative handle (scrollTo, scrollBy) bridges React state with direct DOM mutation for performance-critical scroll updates.
- **Lesson 9 (The Query Loop)**: The query loop's streaming responses are rendered through this UI pipeline. Each token from the LLM triggers a React state update, which triggers reconciliation, which triggers Yoga layout, which triggers screen painting, which triggers diffing, which writes to the terminal. The entire pipeline must execute in under 16ms to maintain 60fps during streaming.
- **Lesson 12 (Skills & Commands)**: The `LocalJSXCommand` command type (commands that return React nodes) renders through this same Ink pipeline. The `/help` screen, `/config` editor, and transcript viewer are all Ink components.

### To Future Lessons

- **Lesson 14 (Output Styling & Theming)**: Will examine the theme system that provides color values to components, building on the `Color` type and `TextStyles` system introduced here.
- **Lesson 15 (Testing)**: The reconciler's test mode (`onImmediateRender` instead of `onRender`, synchronous instead of throttled) enables deterministic snapshot testing of terminal output.
- **Lesson 16 (Performance)**: The frame-timing instrumentation, blit optimization, hardware scroll, and adaptive drain are all performance engineering stories that build on the rendering architecture described here.

---

## 8. DISCUSSION QUESTIONS

**Question 1: The Reconciler Trade-off**

Claude Code uses React's reconciler to bridge the component model to the terminal. What are the costs of this approach? React's reconciler is designed for environments with cheap tree operations and expensive DOM operations (browsers). In the terminal, tree operations (Yoga layout) can be expensive while "DOM operations" (writing characters to a buffer) are cheap. Does the React model impose unnecessary overhead, or does the developer productivity gain outweigh the performance cost? Consider the `CLAUDE_CODE_COMMIT_LOG` instrumentation data: reconcile time is tracked separately from render time.

**Question 2: Interning Limits**

The `CharPool` and `StylePool` grow monotonically -- they never shrink. In a long-running session where the user views many code files with diverse syntax highlighting, the pools accumulate thousands of entries. What are the memory implications? The `HyperlinkPool` resets every 5 minutes (noted in `output.ts:37`), but the others do not. Design a generational pool reset strategy that preserves the performance benefits of interning without unbounded memory growth.

**Question 3: The Selection Overlay Problem**

Text selection is applied as a post-render overlay that mutates the screen buffer's style IDs. This means the front buffer is "contaminated" after selection is applied -- it can no longer be used as a reliable reference for the next frame's diff. The code sets `prevFrameContaminated = true` to handle this. What alternative designs could avoid this contamination? Consider: a separate selection layer composited at diff time, a copy-on-write screen buffer, or selection encoded in the diff output rather than the screen buffer.

**Question 4: Terminal Fragmentation**

The codebase contains extensive terminal detection logic for synchronized output, extended keys, mouse tracking, hyperlinks, and progress reporting. As terminal diversity increases (xterm.js in VS Code, Ghostty, kitty, iTerm2, Windows Terminal, foot, WezTerm, Alacritty), how should a terminal UI framework approach capability detection? Should it query the terminal at runtime (as the `TerminalQuerier` does via XTVERSION/DECRQM), use environment variable heuristics, or negotiate capabilities through a formal protocol?

**Question 5: The Yoga Dependency**

Claude Code uses Facebook's Yoga engine for flexbox layout. Yoga is a C++ library compiled to WASM, which adds binary size and initialization cost. The `FrameEvent` type tracks Yoga-specific metrics (visited, measured, cacheHits, live nodes). Under what conditions would Yoga become a bottleneck? Could the team replace Yoga with a simpler layout algorithm (e.g., one that only supports column layout and fixed widths) for the terminal's constrained environment, or is full flexbox necessary for the complexity of Claude Code's UI?

---

## 9. HANDS-ON EXERCISE

### Part 1: Trace a Character from Keystroke to Screen

Pick a single character -- say, the letter `a` typed into the prompt input. Trace its journey through the codebase:

1. Find where raw stdin bytes arrive in `App.tsx` (`handleStdinData`).
2. Follow the bytes through `parseMultipleKeypresses` in `parse-keypress.ts`. What `ParsedKey` object is produced for the letter `a`?
3. Trace the parsed key through the event dispatch system: both the `EventEmitter` path (`useInput`) and the DOM dispatch path (`KeyboardEvent` + `dispatchKeyboardEvent`).
4. Find where the prompt input component receives the key and updates its internal state.
5. Follow the React state change through reconciliation: `resetAfterCommit` -> `onComputeLayout` -> `onRender`.
6. In `onRender`, trace through `renderer()` -> `renderNodeToOutput()` -> `Output.write()` -> `Screen.setCellAt()`.
7. Find where `LogUpdate.render()` diffs the new screen against the old and produces the `Patch` array.
8. Trace the patch array through `optimize()` and `writeDiffToTerminal()` to the final `stdout.write()`.

Deliverable: A diagram showing the path with file names, function names, and the data representation at each stage (raw bytes -> ParsedKey -> KeyboardEvent -> React state -> DOM mutation -> Yoga layout -> Screen cells -> Diff patches -> ANSI string).

### Part 2: Implement a Progress Bar Component

Using only the primitives you have learned about, implement a `<ProgressBar>` component:

```typescript
type Props = {
  value: number      // 0 to 1
  width: number      // character width
  label?: string
  color?: Color
}
```

Requirements:
- Use `<Box>` for layout and `<Text>` for rendering
- The filled portion should use the `inverse` text style to create a solid block
- The unfilled portion should use the `dim` text style
- The label should be centered within the bar (use `textWrap: 'truncate-middle'` if it overflows)
- Ensure the component works correctly with wide characters in the label

### Part 3: Analyze the Blit Optimization

Add instrumentation to measure the effectiveness of the blit optimization in your Claude Code installation:

1. Set `CLAUDE_CODE_DEBUG_REPAINTS=1` and observe the output.
2. For a typical conversation frame (assistant is streaming text), estimate what percentage of screen cells are blitted vs. re-rendered.
3. For a scroll frame (user scrolls through history), estimate the same.
4. Calculate the theoretical speedup: if blitting takes O(1) per cell (a memcpy) and re-rendering takes O(n) per cell (text wrapping, style computation, grapheme clustering), what is the effective frame-time reduction for each scenario?

### Part 4: Design a Widget Toolkit Extension

Design (but do not implement) a `<Table>` component for the Ink framework. Consider:

- How would column widths be computed? (Auto-sizing to content, fixed widths, percentage widths?)
- How would horizontal scrolling work within the `overflow: scroll` system?
- How would cell selection interact with the text selection system?
- How would sorting by column header interact with the focus and click event systems?

Write a design document (500 words) covering the component API, the layout strategy, and the integration points with the existing Ink infrastructure.

---

## 10. KEY TAKEAWAYS

- **Claude Code's terminal UI is a full rendering engine** -- it implements the same pipeline as a web browser (DOM, styles, layout, paint, composite) targeting a character grid instead of a pixel framebuffer. The `ink/` directory contains over 80 files totaling thousands of lines of rendering infrastructure.

- **React's reconciler abstraction enables terminal rendering without terminal thinking.** Application components never emit ANSI codes. The reconciler maps React's tree operations to an Ink DOM, which feeds into Yoga layout, which feeds into a screen buffer, which feeds into a diff engine. Each layer communicates through typed interfaces, not implementation details.

- **Interned pools convert the O(n) comparison problem into O(1).** Characters, styles, and hyperlinks are interned into integer IDs. The `StylePool` encodes a visibility flag in bit 0 of the ID, enabling a single bitwise AND to skip invisible spaces. The transition cache eliminates all allocations for repeated style changes.

- **Double buffering, dirty tracking, and blit-based incremental rendering make 60fps possible.** Most cells in most frames are unchanged. The renderer skips clean subtrees by copying from the previous frame's buffer. The diff engine skips unchanged cells. Hardware scroll regions (DECSTBM) shift content without rewriting rows. Adaptive drain spreads scroll animation across frames.

- **The event system faithfully reproduces browser semantics.** Keyboard events support capture and bubble phases. Focus management implements tab order, auto-focus, and click-to-focus with a restoration stack. Hit testing walks the render tree in reverse child order (for z-order correctness). Mouse events support click, drag, hover, and multi-click word/line selection.

- **Terminal diversity is managed through runtime capability detection.** Synchronized output, extended key reporting, hardware scroll, hyperlinks, and progress reporting are all gated on terminal detection. The system probes capabilities via XTVERSION, DECRQM, and environment variables, degrading gracefully when features are unavailable.

- **The selection and search systems use post-render overlay composition** -- mutating cell styles in the screen buffer after the main render pass rather than threading highlight state through components. This is pragmatic (highlights cross component boundaries) but introduces a "contamination" problem that requires the `prevFrameContaminated` flag to maintain diff correctness.
