# Getting Started

## Install and Run

```bash
npx github:shaun-martinak/my-agent-learning-journey
```

Requires Node.js 18+. If you don't have Node.js, see [installation options](../README.md#dont-have-nodejs).

The adaptive lesson features require the [Claude Code CLI](https://claude.ai/code) on your PATH. Without it, lessons display as static content.

## First Run

On first launch you'll see the MY AGENT landing page and be guided through:

1. **Name and email** — used for your learning journal filename
2. **Learning profile** — 3 questions about your learning style, experience level, and goals. These shape how Claude presents every lesson to you.
3. **Color palette** — pick a main palette and a sidequest palette from 10 options
4. **Desktop shortcut** — optional clickable file on your Desktop for quick relaunch

Then you land on the course map and can start any lesson.

## Returning

Run the same command from the same directory. The app finds your journal file and resumes where you left off — same lesson, same section, same palette.

If you created a desktop shortcut, just double-click it. It auto-updates before launching.

## Updating

```bash
npx --force github:shaun-martinak/my-agent-learning-journey
```

The `--force` flag pulls the latest from GitHub. Your journal is never affected by updates.
