# CLI Reference

The CLI is installed as `codelearn` (or run directly with `node src/cli.js`).

## Running Courses

### `codelearn`

No arguments. Lists all available courses. If only one course exists, launches it directly.

### `codelearn run <slug>`

Run a specific course interactively.

```bash
codelearn run claude-code
codelearn run autoresearch
```

**Flags:**
- `--user "Name"` — Override the detected username

### `codelearn list`

List all available courses with metadata.

```
  [built-in] claude-code
    The Anatomy of an AI Programming Harness — 20 lessons, 5 modules

  [user] my-course
    My Custom Course — 12 lessons, 3 modules
```

Source badges: `[built-in]` (shipped with app), `[user]` (installed via `codelearn install`), `[local]` (found in current directory).

### `codelearn info <slug>`

Show detailed course information: title, subtitle, module breakdown, and full lesson roster.

## Generating Courses

### `codelearn generate plan`

Stage 1: Analyze a source and generate a course manifest.

```bash
# From a local repository
codelearn generate plan --repo /path/to/codebase --lessons 15

# From a git URL (auto-clones)
codelearn generate plan --git https://github.com/user/repo

# From a topic (no codebase needed)
codelearn generate plan --topic "Rust ownership model" --lessons 12
```

**Flags:**

| Flag | Description | Default |
|------|-------------|---------|
| `--repo <path>` | Local repository path | — |
| `--git <url>` | Git URL to clone and analyze | — |
| `--topic <text>` | Topic name (no repo needed) | — |
| `--lessons N` | Target lesson count | 12 |
| `--modules N` | Target module count | auto |
| `--output <dir>` | Output directory | `./courses/{slug}` |
| `--title <text>` | Course title | auto-generated |
| `--voice <preset>` | Writing style | `default` |

One of `--repo`, `--git`, or `--topic` is required.

**Output:** Creates `courses/{slug}/` with `course.yaml` and `LESSON-PLAN.md`.

### `codelearn generate lessons <course-dir>`

Stage 2: Generate lesson content from a course manifest.

```bash
# Generate all lessons
codelearn generate lessons ./courses/my-course --all

# Generate a specific lesson
codelearn generate lessons ./courses/my-course --lesson 3

# Regenerate (overwrite existing)
codelearn generate lessons ./courses/my-course --all --force
```

**Flags:**

| Flag | Description |
|------|-------------|
| `--all` | Generate all lessons |
| `--lesson N` | Generate only lesson N |
| `--force` | Overwrite existing lesson files |

### `codelearn quickstart`

Zero-friction interactive flow. Prompts for a topic, lesson count, and writing style, then generates and runs the course.

```bash
codelearn quickstart
```

## Installing Community Courses

### `codelearn install <git-url>`

Clone a community course repository into `~/.codelearn/courses/`.

```bash
codelearn install https://github.com/someone/codelearn-course-react
```

After installing, the course appears in `codelearn list` and can be run with `codelearn run <slug>`.

## Voice Presets

The `--voice` flag controls the writing style of generated lesson content.

| Preset | Tone |
|--------|------|
| `default` | Balanced, clear, professional |
| `academic` | Formal, thesis-like, rigorous |
| `conversational` | Friendly, accessible, casual |
| `technical` | Precise, implementation-focused, dense |
| `socratic` | Question-driven, exploratory, dialogue-style |

Custom styles are also accepted:

```bash
codelearn generate plan --topic "Networking" --voice "Write like Richard Feynman"
```
