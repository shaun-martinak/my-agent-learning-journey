# CLAUDE.md — My Agent Learning Journey

> **Bootstrap**: Read [PROJECT-GENOME.yaml](PROJECT-GENOME.yaml) first for instant project orientation.

## What This Is

An AI-powered learning harness and course generation framework. Teaches technical topics through adaptive, Claude-guided terminal lessons. Generates courses from git repos, codebases, or topics. Ships with two built-in courses (Claude Code Architecture, Autoresearch). Community can create and share more.

## Architecture

- **Runtime**: Node.js 18+ (ESM, no build step, no JSX — uses `React.createElement` directly)
- **UI**: Ink v6 (React for terminal), 10 color palettes via chalk
- **State**: React hooks — no external state library. `restoreFromJournal()` is the single restoration path.
- **Persistence**: Markdown journal files with YAML frontmatter, per-course slug-scoped
- **Courses**: YAML manifests (`course.yaml`) + markdown lesson files, discovered from 3 locations

## Pipeline

1. **Plan** (`src/generate/plan-generator.js`) — Analyze repo or research topic → `course.yaml` + `LESSON-PLAN.md`
2. **Lessons** (`src/generate/lesson-generator.js`) — Generate lesson content with voice/style control, validation, retry
3. **Harness** (`src/app.js`) — Interactive terminal UI with adaptive lessons, guide Q&A, sidequest chat, bookmarks, progress export

## Key Files

| File | Purpose |
|------|---------|
| `src/cli.js` | Entry point. Subcommand router: run, generate, list, info, quickstart, install |
| `src/app.js` | Main component. Phase-based routing, all UI, state management |
| `src/course-loader.js` | Course discovery (built-in, ~/.codelearn, local), manifest loading |
| `src/journal.js` | Journal CRUD: write/read/find/backup, slug-scoped, bookmark support |
| `src/themes.js` | 10 palettes + custom theme builder |
| `src/constants.js` | Brand constants, spinners, section splitter |
| `src/generate/prompts.js` | All prompt templates + voice presets (default, academic, conversational, technical, socratic) |
| `src/generate/repo-analyzer.js` | Filesystem scan + Claude architecture analysis (2000 lines/file) |
| `src/generate/topic-researcher.js` | Claude-driven topic course design |

## Code Conventions

- Plain ESM JavaScript (`.js`, no TypeScript)
- No JSX: `const h = React.createElement` then `h(Component, props, ...children)`
- `useInput` from Ink for keyboard events, one handler per input context
- Color via palette objects: `pal.accent('text')`, `pal.heading('text')`
- Kebab-case filenames, journal naming: `{slug}-journal-{user}.md`

## Common Tasks

```bash
node src/cli.js                              # List courses, pick one
node src/cli.js run claude-code              # Run a specific course
node src/cli.js generate plan --topic "X"    # Generate course plan
node src/cli.js generate lessons ./dir --all # Generate lesson content
node src/cli.js quickstart                   # Interactive: topic → course → run
node src/cli.js install <git-url>            # Install community course
npm test                                     # 94 tests
```

## Important Notes

- Interactive harness requires a TTY
- Generation and adaptive features require `claude` CLI on PATH
- Courses discovered in: `./courses/` (built-in), `~/.codelearn/courses/` (user), `./` (local)
- Legacy `clauding-journal-` files are detected for backward compat (claude-code slug only)
