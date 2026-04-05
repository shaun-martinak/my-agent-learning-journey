# Learning Journal

Every course you take creates a markdown journal file in your working directory. This is your personal learning artifact — it persists across sessions and is yours to keep.

## Journal File

**Filename:** `{course-slug}-journal-{your-name}.md`

Example: `claude-code-journal-alice.md`

The file is plain markdown with YAML frontmatter. You can open it in any text editor or markdown viewer.

## What's Saved

### Automatically tracked
- **Progress** — which lessons are completed, which is in progress, current section
- **Time spent** — minutes accumulated across sessions
- **Sidequest log** — every sidequest with timestamp, origin lesson, and generated takeaway
- **Learning profile** — your survey answers (learning style, experience, goal)
- **Palette choices** — main and sidequest color palettes

### Created by you
- **Notes** — anything you type when pressing `2` during a lesson
- **Guide Q&A** — every question you ask the guide and Claude's response

## Browsing Your Journal

From the course map, press `j` to open the journal browser. It shows:
- Your notes organized by lesson
- Guide Q&A history with questions and answers
- Sidequest takeaways with dates

The journal file path is displayed at the bottom of this screen.

## Multi-Course Journals

Each course gets its own journal file. If you take both the Claude Code course and the Autoresearch course from the same directory, you'll have:

```
claude-code-journal-alice.md
autoresearch-journal-alice.md
```

Each journal stores its own progress, notes, palette, and learning profile independently.

## Journal Format

```markdown
---
student: Alice
email: alice@example.com
started: 2026-04-04T10:00:00Z
last-session: 2026-04-04T12:30:00Z
completed-lessons: [1, 2, 3]
current-lesson: 4
current-section: 2
total-sidequests: 1
total-notes: 5
time-spent-minutes: 45
learning-style: code-first
experience-level: intermediate
course-goal: build-agents
main-palette: Midnight
sidequest-palette: Neon
---

# Course Title Journal: Alice

## Progress
- [x] Lesson 1: Introduction *(completed)*
- [x] Lesson 2: Foundations *(completed)*
- [ ] Lesson 3: Deep Dive *(in progress — section 2)*
...

## Sidequests
- **2026-04-04 11:15** — From Lesson 2 → free exploration *(exploration)*
  > **Takeaway:** Explored how context windows relate to database indexing strategies.

## Notes
### Lesson 1: Introduction
- Key concept: the harness bridges reasoning and action
- Remember: permission system has 6 grant levels

## Guide Q&A
### Lesson 2: Foundations
- **Q:** How does lazy loading affect startup time?
  **A:** Claude Code loads tools on demand rather than at boot...
```

## Backups

When you reset progress (press `r` from the course map), your current journal is renamed to `{slug}-journal-{name}-backup-{timestamp}.md` before creating a fresh one. Backups are never deleted automatically.

## Portability

Journal files are standalone markdown. You can:
- Move them between machines (run the app from the directory containing the journal)
- Version-control them in your own repo
- Share them with teammates to show learning progress
- Read them without the app — they're just markdown
