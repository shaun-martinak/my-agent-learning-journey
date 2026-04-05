# Architecture

## Overview

Single-process Node.js terminal application using Ink (React for the terminal). No build step — runs directly with `node src/cli.js`. All React elements use `React.createElement` (no JSX transpilation).

## System Diagram

```
CLI Entry (cli.js)
  ├── Subcommand routing (list, info, run, generate, install, quickstart)
  ├── Course discovery (course-loader.js)
  │   ├── Built-in: ./courses/
  │   ├── User: ~/.codelearn/courses/
  │   └── Local: ./course.yaml
  └── App render (app.js)
      ├── Landing page (logo, course library)
      ├── Onboarding (name, email, survey, palette)
      ├── Course map (modules, lessons, progress)
      ├── Lesson viewer (Claude-tailored content)
      │   ├── Guide Q&A (context-aware)
      │   ├── Sidequest chat (free-form exploration)
      │   └── Notes
      ├── Settings (10 color palettes)
      ├── Journal browser
      └── Journal persistence (journal.js)
```

## Key Files

| File | Lines | Purpose |
|------|-------|---------|
| `src/cli.js` | ~210 | Entry point, subcommand routing, course resolution |
| `src/app.js` | ~1,500 | Main Ink component — all UI phases, state, rendering |
| `src/constants.js` | ~90 | Brand constants, spinners, section splitter |
| `src/themes.js` | ~140 | 10 color palettes, palette lookup, custom builder |
| `src/course-loader.js` | ~170 | Course discovery, manifest parsing, slug resolution |
| `src/journal.js` | ~155 | Journal CRUD — YAML frontmatter + markdown body |
| `src/generate/plan-generator.js` | — | Stage 1: repo/topic analysis to course.yaml |
| `src/generate/lesson-generator.js` | — | Stage 2: manifest to lesson markdown |
| `src/generate/prompts.js` | — | All generation prompt templates + voice presets |
| `src/generate/repo-analyzer.js` | — | Filesystem scanning + Claude architecture analysis |
| `src/generate/topic-researcher.js` | — | Claude-driven topic course design |

## Phase-Based UI

The app routes through named phases. Each phase renders a distinct screen with its own input handler.

```
landing → onboarding-name → onboarding-email → survey → palette-pick → shortcut-offer → nav
                                                                                         ↕
nav ← → preview → lesson ← → guide ← → guide-response
                    ↕              ↕
                  notes        sidequest-chat → sidequest-takeaway
                    ↕
                 complete
```

Additional phases: `settings`, `exploration-log`, `journal`, `course-picker`

All phase transitions are explicit `setPhase('name')` calls. State is managed with React hooks (`useState`, `useEffect`, `useCallback`).

## State Management

No external state library. All state lives in `useState` hooks inside the `App` component.

Critical state is persisted to the journal file via `writeJournal()`. The `restoreFromJournal()` function is the single source of truth for loading state back — every code path that resumes a course goes through this one function.

Auto-save triggers on: lesson completion, section advancement, sidequest history changes, guide Q&A additions.

## Claude Integration

The app spawns `claude -p` via `child_process.execFile` for:

1. **Lesson tailoring** — each section's content is sent to Claude with the learner profile, and Claude reshapes the presentation
2. **Guide Q&A** — context-aware answers about the current section
3. **Sidequest chat** — free-form conversation with lesson context and conversation threading (last 4 exchanges included)
4. **Sidequest takeaway** — 1-sentence insight generated from the conversation on exit

All prompts include the learner profile (style, experience, goal) and completed lesson history.

## Course Generation Pipeline

Two-stage process, both using Claude:

**Stage 1 (plan-generator.js):** Analyze source material (repo filesystem + architecture analysis, or topic research) and generate a `course.yaml` manifest with modules, lessons, survey questions, and a guide system prompt.

**Stage 2 (lesson-generator.js):** For each lesson in the manifest, generate a structured markdown file with 10 required sections. Includes validation and retry for incomplete output.

## Testing

94 tests across 8 test files using Node.js built-in test runner (`node --test`).

Coverage includes: CLI argument validation, course loading and manifests, journal persistence and backward compatibility, color palettes, theme building, navigation consistency (CUJ tests), and personal path exclusion.

```bash
npm test
```
