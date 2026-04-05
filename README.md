# My Agent Learning Journey

**An AI-powered learning harness that adapts to how you learn. Built with Claude Code. Runs in your terminal.**

## Quick Start

```bash
npx github:shaun-martinak/my-agent-learning-journey
```

One command. You'll be at the startup screen in under a minute.

### Staying up to date

```bash
npx --force github:shaun-martinak/my-agent-learning-journey
```

The `--force` flag pulls the latest version. Your learning journal is never affected by updates.

### Don't have Node.js?

The command above requires Node.js 18+. If you don't have it yet:

**macOS** (Homebrew): `brew install node`

**macOS/Linux** (nvm): `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22`

**Windows**: Download the installer from [nodejs.org](https://nodejs.org/) (LTS version).

---

## What This Is

A learning harness that pairs you with an AI tutor. It teaches technical topics through structured courses, with Claude adapting every lesson to your learning style, experience level, and goals in real time.

Ask questions mid-lesson. Go on sidequests to explore tangents. Bookmark sections. Your progress, notes, Q&A history, and bookmarks persist in a markdown journal you own.

It's also a framework for creating courses. Point it at any git repo, codebase, or topic and it generates a full interactive curriculum — structured lessons, survey questions, learner profiles, and a guide prompt. The community can build and contribute to a growing library of educational content.

The platform was built with Claude Code. Its first course was a deep study of Claude Code's own architecture. Its second was Andrej Karpathy's autoresearch framework. Any codebase or topic can be next.

### Features

- **Adaptive lessons** — A brief survey captures your learning style, experience, and goals. Every lesson section is tailored to you by Claude in real time.
- **Guide Q&A** — Press `a` during any section to ask questions. The guide knows what you're reading and answers in context.
- **Sidequest mode** — Press `s` to explore freely. Multi-turn conversation with full lesson context. A takeaway is generated when you return.
- **Bookmarks** — Press `b` to mark any section. Persisted across sessions, visible in your journal.
- **Learning journal** — Progress, notes, bookmarks, sidequests, and Q&A history are persisted to a markdown file you own.
- **Progress export** — Press `e` to generate a shareable progress report with completion stats and takeaways.
- **Multiple courses** — Switch between courses from the landing page. Each course has its own journal, palette, and learning profile.
- **Course generation** — Generate a course from any git repo, codebase, or topic. Community courses welcome.
- **10 color palettes** — Choose a visual theme for each course. Change anytime with `p`.
- **Terminal-native** — Built with Ink (React for the terminal). Runs anywhere Node.js runs.

## Built-in Courses

### Claude Code Architecture — 20 lessons, 5 modules

When Claude Code's source became public, it revealed one of the most sophisticated AI agent architectures in production — 512,000 lines of TypeScript solving security, concurrency, context management, and real-time UI simultaneously. This course turns that architecture into transferable principles.

| Module | Lessons | Focus |
|--------|---------|-------|
| I: Foundation & Entry | 1-4 | Startup, state management, type system |
| II: The Tool System | 5-8 | Tool abstraction, permissions, sub-agents |
| III: The Query Engine | 9-12 | Conversation loop, context assembly, API client |
| IV: User Experience | 13-16 | Terminal UI, keybindings, session management |
| V: Advanced Patterns | 17-20 | MCP protocol, performance, compaction, synthesis |

### Autoresearch — 8 lessons, 3 modules

Based on Andrej Karpathy's autonomous research framework. Covers how to build systems that run AI research experiments autonomously on a single GPU.

| Module | Lessons | Focus |
|--------|---------|-------|
| I: The Infrastructure | 1-3 | Project structure, configuration, experiment pipeline |
| II: The Training Engine | 4-5 | Training loops, evaluation, optimization |
| III: The Research Agent | 6-8 | Autonomous experimentation, analysis, scaling |

## Generate Your Own Course

The learning harness is generalized. Point it at any codebase or topic and get a full interactive course.

### How the Pipeline Works

**Stage 1 — Plan:** Analyze a repo (filesystem scan + Claude architecture analysis) or research a topic. Produces a `course.yaml` manifest with modules, lessons, survey questions, and a guide prompt. A refinement pass checks pedagogical quality. Output is validated before writing.

**Stage 2 — Lessons:** For each lesson, Claude generates a 3,000-5,000 word structured lesson using the manifest metadata and source files (up to 2,000 lines per file for repo-based courses). Each lesson is validated and retried if sections are missing. Resume-safe — interrupted runs pick up where they left off.

### Quick Examples

```bash
# Zero-friction: topic → course → run (interactive prompts)
codelearn quickstart

# From a local repository
codelearn generate plan --repo /path/to/code --lessons 15
codelearn generate lessons ~/.codelearn/courses/your-slug --all
codelearn run your-slug

# From a git URL (auto-cloned, cleaned up after)
codelearn generate plan --git https://github.com/user/repo --lessons 12

# From a topic (no codebase needed)
codelearn generate plan --topic "Rust ownership model" --lessons 12 --voice socratic
```

Choose a writing style with `--voice`: `default`, `academic`, `conversational`, `technical`, `socratic`, or any custom text.

See [Course Authoring Guide](docs/COURSE-AUTHORING.md) for the full pipeline reference, manifest format, troubleshooting, and sharing instructions.

## Alternate Setup

```bash
git clone https://github.com/shaun-martinak/my-agent-learning-journey.git
cd my-agent-learning-journey
npm install
npm start
```

### Guide features

The adaptive lesson delivery and sidequest conversations require [Claude Code](https://claude.ai/code) to be installed (the `claude` CLI must be on your PATH). Without it, lessons display as static content.

## Documentation

| Doc | What's in it |
|-----|-------------|
| [Getting Started](docs/GETTING-STARTED.md) | Install, first run walkthrough, resuming, updating |
| [CLI Reference](docs/CLI-REFERENCE.md) | Every command and flag with examples |
| [Keyboard Shortcuts](docs/KEYBOARD-SHORTCUTS.md) | Complete key bindings for all screens |
| [Course Authoring](docs/COURSE-AUTHORING.md) | Full pipeline reference: plan generation, lesson generation, manifest format, voice presets, validation, troubleshooting, sharing |
| [Color Palettes](docs/THEMES.md) | 10 built-in themes, per-course settings, custom course themes |
| [Learning Journal](docs/LEARNING-JOURNAL.md) | What's saved, file format, multi-course, portability |
| [Architecture](docs/ARCHITECTURE.md) | System design, key files, phase routing, Claude integration |
| [Fair Use Statement](docs/FAIR-USE-STATEMENT.md) | Legal position on educational use of source code |

## Contributing

Corrections, improvements, new lessons, and new courses are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

Community courses on any topic can be shared via the [COURSES.md](COURSES.md) registry.

## Legal

This is an educational project providing original analysis and commentary about software architecture. The built-in courses contain original lessons about publicly available code. The project is not affiliated with, endorsed by, or authorized by Anthropic or any other organization whose code is studied. Short code snippets are used under fair use for educational commentary. See [docs/FAIR-USE-STATEMENT.md](docs/FAIR-USE-STATEMENT.md) for the full legal position.

Licensed under [MIT](LICENSE).

## Author

Built by [Shaun Martinak](https://www.linkedin.com/in/shaunmartinak/). This project started as a deep study of Claude Code's architecture and grew into a general-purpose AI learning harness. The tool that teaches you about AI agents is itself an AI agent — built with Claude Code, running Claude for every lesson.
