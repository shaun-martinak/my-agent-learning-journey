# Contributing to My Agent Learning Journey

Thanks for your interest in contributing. This project grows through corrections, new courses, better exercises, and community engagement.

## Ways to Contribute

### Fix and Improve Existing Content
If you find an error, unclear explanation, or broken example — open an issue or submit a PR directly. Small fixes don't need an issue first.

### Add Exercises or Discussion Questions
Each lesson has an exercise and discussion questions section. If you have a better exercise idea or a question that would spark deeper thinking, submit a PR.

### Create a New Course
This is the highest-impact contribution. The platform can generate courses from any codebase or topic:

```bash
# From a git repo
codelearn generate plan --git https://github.com/user/interesting-project --lessons 12

# From a topic
codelearn generate plan --topic "Database Internals" --lessons 10 --voice technical

# Generate the lesson content
codelearn generate lessons ./courses/your-course --all
```

To share your course:
1. Review and refine the generated content
2. Push the course directory to its own GitHub repo (see [Course Authoring Guide](docs/COURSE-AUTHORING.md) for the package structure)
3. Open a PR to add it to [COURSES.md](COURSES.md)
4. Or publish independently and let us know

### Extend a Built-in Course
The Claude Code Architecture course has 20 lessons. Community-authored lessons starting at 21 are welcome. The Autoresearch course has 8 lessons and can also be extended. Before writing, open an issue with your proposed topic so we can discuss fit.

## Lesson Structure

Each lesson markdown file contains 10 sections:

1. **Opening Hook** — A compelling scenario or question
2. **Conceptual Foundation** — High-level concepts and abstractions
3. **Deep Dive** — Detailed walkthrough with code or architecture analysis
4. **Design Patterns** — Patterns observed, with rationale
5. **Best Practices** — Actionable principles with evidence
6. **Non-Technical Translation** — Extended analogy for accessibility
7. **Connections** — Links to other lessons and systems
8. **Discussion Questions** — 5 open-ended questions
9. **Exercise** — A concrete task to internalize concepts
10. **Key Takeaways** — 5-7 bullet summary

## Writing Tone

Direct, specific, technically precise. No promotional language, no AI-sounding filler ("Let's dive in", "incredibly powerful"). Write like you're explaining something interesting to a colleague.

## Code Snippets

Keep snippets short (under 20 lines). Every snippet needs commentary explaining what it demonstrates and why it matters. For repo-based courses, include file path references so readers can find the full context.

## Developer Certificate of Origin

By submitting a pull request, you certify that you have the right to submit the work under this project's MIT license. Please sign off your commits:

```bash
git commit -s -m "your commit message"
```

## Code of Conduct

This project follows the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md). Be respectful and constructive.
