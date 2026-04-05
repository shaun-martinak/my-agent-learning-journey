# Course Authoring Guide

## Quick Path: Generate from a Topic

```bash
codelearn quickstart
```

Follow the prompts. You'll have a runnable course in minutes.

## Full Control: Two-Stage Pipeline

### Stage 1: Generate the Plan

```bash
# From a local repository
codelearn generate plan --repo /path/to/code --lessons 15 --voice conversational

# From a git URL (cloned automatically, cleaned up after)
codelearn generate plan --git https://github.com/user/repo --lessons 12

# From a topic (no codebase needed)
codelearn generate plan --topic "Distributed Systems" --lessons 12
```

**What happens:**

1. **Repo-based:** The pipeline scans the filesystem (up to 6 levels deep, ignoring `node_modules`, `.git`, build artifacts, binaries), reads the README and config file (package.json, Cargo.toml, etc.), and sends a condensed tree to Claude for architecture analysis. Claude identifies subsystems, learning order, and key patterns.

2. **Topic-based:** Claude researches the topic and designs a curriculum structure directly.

3. **In both cases:** Claude produces a complete `course.yaml` manifest — modules, lessons with metadata, survey questions tailored to the topic, learner context mappings, and a guide system prompt. A refinement pass checks pedagogical quality (logical progression, distinct core questions, actionable learner context).

4. **Validation:** The manifest is validated for required fields before writing. If validation fails, you'll see specific errors and can retry.

**Output:** `courses/{slug}/course.yaml` + `courses/{slug}/LESSON-PLAN.md` + empty `lessons/` directory.

Review the plan. Edit `course.yaml` to adjust lesson titles, reorder modules, change survey questions, or add `key_files` arrays pointing to important source files. This is your chance to shape the curriculum before content generation.

### Stage 2: Generate the Lessons

```bash
codelearn generate lessons ./courses/my-course --all
```

**What happens:**

1. For each lesson, the generator reads any `key_files` referenced in the manifest (up to 2,000 lines per file for repo-based courses).
2. Claude generates a 3,000-5,000 word lesson with all 10 required sections, using the configured voice style.
3. Each lesson is validated — Claude checks for all required sections, engaging hooks, sufficient depth, and absence of filler language.
4. If validation fails, Claude retries with a focused prompt targeting the missing sections.
5. The generated markdown is written to `lessons/`.

**Resume-safe:** If generation is interrupted, re-run the same command. Existing lesson files are skipped. Use `--force` to regenerate.

```bash
# Regenerate a specific lesson
codelearn generate lessons ./courses/my-course --lesson 5 --force

# Regenerate all lessons (overwrites existing)
codelearn generate lessons ./courses/my-course --all --force
```

**Timing:** Each lesson takes 1-3 minutes (1 generation call + 1 validation call + 0-1 retry). A 12-lesson course takes roughly 15-30 minutes.

### Stage 3: Run It

```bash
codelearn run my-course-slug
```

## How the Pipeline Uses Claude

| Stage | Claude Calls | Timeout | Purpose |
|-------|-------------|---------|---------|
| Repo analysis | 1 | 3 min | Identify architecture, subsystems, patterns |
| Plan generation | 1 | 3 min | Design curriculum from analysis or topic |
| Plan refinement | 1 | 3 min | Check pedagogical quality, fix issues |
| Per lesson: generation | 1 | 5 min | Write full lesson content |
| Per lesson: validation | 1 | 1 min | Check structure and quality |
| Per lesson: retry | 0-1 | 5 min | Fix missing sections (if validation fails) |

**Total for a 12-lesson course:** ~16-20 Claude calls, 15-30 minutes.

The pipeline requires the `claude` CLI on your PATH. All calls use `claude -p` (piped prompt mode).

## Course Package Structure

```
courses/my-course/
  course.yaml          # Manifest (required)
  LESSON-PLAN.md       # Human-readable curriculum overview
  lessons/
    lesson-01-topic.md  # Lesson content files
    lesson-02-topic.md
    ...
```

## Course Manifest (course.yaml)

```yaml
version: 1

meta:
  title: "Course Title"
  subtitle: "One-line description"
  slug: "course-slug"              # URL-safe, lowercase, hyphens only
  description: "Longer description"
  author: "Your Name"
  created: "2026-04-04T00:00:00Z"
  source_type: "repo"              # "repo" or "topic"
  source_path: "/path/to/repo"     # for repo-based courses
  source_topic: "Topic Name"       # for topic-based courses

theme:
  primary: [225, 105, 120]         # RGB accent color
  secondary: [100, 130, 235]       # RGB subheading color
  progress: [44, 122, 57]          # RGB progress bar color

voice:
  style: "default"                 # or academic, conversational, technical, socratic
  custom_voice: null               # or any custom style text

survey:
  - question: "How do you learn best?"
    key: "style"
    choices:
      - label: "Show me the code"
        value: "code-first"
      - label: "Give me the big picture"
        value: "big-picture"
      - label: "Challenge me with questions"
        value: "socratic"
  # ... 2 more survey questions (3 total, each with 3 choices)

learner_context:
  style:
    code-first: "Lead with code examples and execution traces."
    big-picture: "Start with architecture, then zoom in."
    socratic: "Pose follow-up questions after concepts. Encourage using guide and sidequest features."
  # ... mappings for each survey key/value pair

modules:
  - numeral: "I"
    name: "FOUNDATIONS"
    lessons: [1, 2, 3, 4]
  # ... more modules

lessons:
  - number: 1
    title: "Introduction"
    subtitle: "What this is about"
    module: 1
    file: "lesson-01-introduction.md"
    key_files: []                  # source files for repo-based courses
  # ... more lessons

guide_system_prompt: |
  You are an expert educator teaching {title}. {subtitle}.
  Be clear, concise, and detailed. Never promotional.
  # {title} and {subtitle} are replaced at runtime with actual values
```

**Required fields:** `meta.title`, `meta.slug`, `modules` (non-empty array), `lessons` (non-empty array with `number`, `title`, `file` for each), `survey`, `guide_system_prompt`.

## Lesson Structure

Each lesson markdown file should contain these 10 sections (in order):

1. **Opening Hook** — A scenario or question that makes the reader care
2. **Conceptual Foundation** — The "what" and "why" at a high level
3. **Deep Dive** — Detailed walkthrough with code or architecture analysis
4. **Design Patterns** — Patterns observed, with rationale and applicability
5. **Best Practices** — Actionable principles backed by evidence
6. **Non-Technical Translation** — Extended analogy for accessibility
7. **Connections** — How this topic links to other lessons and systems
8. **Discussion Questions** — Open-ended questions for deeper thinking
9. **Hands-On Exercise** — Concrete task to internalize concepts
10. **Key Takeaways** — The essential points, distilled

Each section is delimited by `## Section Title` in the markdown.

## Voice Presets

| Preset | Tone |
|--------|------|
| `default` | Like a brilliant friend explaining over coffee — concrete, precise, honest |
| `academic` | Formal, rigorous, university-level, cites prior work |
| `conversational` | Podcast host, storytelling, casual, short paragraphs |
| `technical` | Dense, reference-style, deep expertise assumed, code-heavy |
| `socratic` | Question-driven, exploratory, guides reasoning through dialogue |

Custom styles: `--voice "Write like Richard Feynman"` — any text is passed directly as a style directive.

## Troubleshooting

**"YAML parse failed"** — Claude returned commentary mixed with YAML. The pipeline strips common patterns, but if it persists, try again (Claude output varies between runs).

**"Course manifest validation failed"** — The generated YAML is missing required fields. Check the specific errors listed. Common cause: Claude didn't follow the schema exactly. Re-run the command.

**Lesson generation times out** — The default timeout is 5 minutes per lesson. For very large or complex topics, the generation may take longer. Failed lessons are logged at the end with a suggested retry command.

**Lessons are shallow or repetitive** — Edit `course.yaml` to add more specific `key_files`, distinct `core_question` values per lesson, or richer `topics` arrays. Then regenerate with `--force`.

**Key files not found** — For repo-based courses, `key_files` paths in the manifest must be relative to the repo root. If the repo has moved, update `meta.source_path` or copy key files into the course directory.

## Sharing Your Course

### Option A: Add to the community registry

1. Push your course directory to its own GitHub repo
2. Open a PR to add it to [COURSES.md](../COURSES.md)

### Option B: Direct install

Others can install your course with:

```bash
codelearn install https://github.com/you/codelearn-course-your-topic
```

## Course Discovery

The app discovers courses from three locations (checked in order):

1. `./courses/` — Built-in courses shipped with the app
2. `~/.codelearn/courses/` — User-installed courses (via `codelearn install`)
3. `./` — A `course.yaml` in the current working directory
