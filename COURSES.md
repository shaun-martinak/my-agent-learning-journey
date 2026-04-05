# Course Registry

Courses available for My Agent Learning Journey — both built-in and community-contributed.

## Built-in Courses

These ship with the platform and are available immediately.

| Course | Slug | Lessons | Source | Description |
|--------|------|---------|--------|-------------|
| The Anatomy of an AI Programming Harness | `claude-code` | 20 | Claude Code source | Architecture deep dive: tool system, query engine, permissions, terminal UI, MCP, compaction |
| Autoresearch | `autoresearch` | 8 | Karpathy's autoresearch repo | Autonomous AI research on a single GPU: infrastructure, training engine, research agent |

## Community Courses

*No community courses yet. Be the first!*

Courses can be generated from any codebase, git repo, or topic. See below for how to create and share one.

## Creating a Course

```bash
# From a topic
codelearn generate plan --topic "Your Topic" --lessons 12
codelearn generate lessons ~/.codelearn/courses/your-topic --all

# From a git repo
codelearn generate plan --git https://github.com/user/repo --lessons 15
codelearn generate lessons ~/.codelearn/courses/repo-slug --all

# Or use the interactive quickstart
codelearn quickstart
```

See the [Course Authoring Guide](docs/COURSE-AUTHORING.md) for the full pipeline reference, manifest format, voice presets, and troubleshooting.

## Sharing a Course

1. Review and refine the generated content
2. Push the course directory to a GitHub repo with this structure:

```
your-course/
  course.yaml          # Manifest (required)
  LESSON-PLAN.md       # Curriculum overview
  lessons/             # Lesson markdown files
  README.md            # Description for your repo
  LICENSE              # MIT recommended
```

3. Open a PR to add your course to this registry

## Installing a Community Course

```bash
codelearn install https://github.com/user/their-course-repo
```

Or manually:

```bash
git clone https://github.com/user/their-course-repo ~/.codelearn/courses/course-slug
codelearn run course-slug
```

Installed courses appear alongside built-in courses on the landing page and in `codelearn list`.
