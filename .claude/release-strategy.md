# Release Strategy — My Agent Learning Journey v0.1.0

## Positioning

**One-line pitch:** An open-source AI-powered learning harness that adapts to how you learn. Built with Claude Code. Ships with courses on Claude Code architecture and Karpathy's autoresearch. Generate courses on any topic.

**Why this matters now:** The best way to learn how AI agents work is to be taught by one. This project uses Claude to reshape every lesson for each individual learner — adapting to their style, experience, and goals in real time. It started as a deep study of Claude Code's architecture, and has grown into a general-purpose learning platform.

**Differentiator:** This isn't a tutorial or a blog post series. It's a learning harness where the AI agent teaching you IS the subject you're studying. And it's generalized — you can point it at any codebase or topic and generate a full interactive course.

**Target audience:**
- AI application developers building agents, copilots, or tool-use systems
- Senior engineers curious about production AI architecture patterns
- Developers who use Claude Code daily and want to understand what's under the hood
- Anyone who wants an adaptive, interactive way to learn technical topics
- Open-source contributors looking for a well-structured project to join

---

## Launch Day Plan

### Pre-launch (day before)

- [ ] Make the GitHub repo public
- [ ] Verify `npx github:shaun-martinak/my-agent-learning-journey` works from a clean machine
- [ ] Prepare all tweet text (see below) in a notes doc for fast copy-paste
- [ ] Take 2-3 terminal screenshots showing the landing page, a lesson with Claude tailoring, and the sidequest chat
- [ ] Record a 30-second terminal GIF showing: launch → landing page → enter lesson → Claude tailoring in action (use asciinema or similar)

### Launch tweet (the anchor)

Post this as a standalone tweet (not a thread). Threads get less reach than single tweets with a strong hook.

```
I built an AI-powered learning harness that teaches you technical topics by having Claude adapt every lesson to your learning style in real time.

It ships with 2 courses:
- Claude Code architecture (20 lessons)
- Karpathy's autoresearch framework (8 lessons)

You can generate a course on any codebase or topic.

One command to try it:
npx github:shaun-martinak/my-agent-learning-journey

Open source. MIT licensed.
```

Attach: 1 screenshot of the MY AGENT landing page, 1 screenshot of a lesson being tailored.

### Follow-up tweets (same day, spaced 2-3 hours apart)

**Tweet 2 — The technical hook (for engineers)**
```
What makes this different from a blog series:

- Claude reads each lesson section and reshapes it for YOUR learning style
- Press 's' mid-lesson to go on a sidequest — ask anything, get context-aware answers
- Your progress, notes, and Q&A history persist in a markdown journal you own

It's a learning harness that IS the thing it teaches you about.
```

**Tweet 3 — The "how it's built" hook (for builders)**
```
The entire app is 11 files of JavaScript. No build step. No TypeScript. No JSX.

React.createElement calls, Ink for the terminal, and Claude CLI for adaptive content.

If you're building terminal tools with AI, the source is the second thing worth studying.
```

**Tweet 4 — The contribution hook (for community)**
```
The learning engine is generalized — you can generate a course on ANY codebase or topic:

npx github:shaun-martinak/my-agent-learning-journey quickstart

It ships with Claude Code Architecture (20 lessons) and Autoresearch (8 lessons).

Community courses welcome. MIT licensed. PRs open.
```

### Day 2-3 follow-ups

**Tweet 5 — Specific technical insight (earns credibility)**
Pick one surprising architectural insight from the Claude Code lessons and share it as a standalone observation. Examples:
- "Claude Code boots in under 500ms by lazy-loading every tool. The permission system alone has 6 grant levels. Here's how it works..." (link to repo)
- "The compaction pipeline is how Claude Code manages infinite conversations in a finite context window. Lesson 19 traces the entire flow..." (link)

**Tweet 6 — User testimonial / engagement**
Quote-tweet or reply to anyone who tried it with their experience. Amplify early adopters.

**Tweet 7 — The course generation angle**
```
You can also point it at your own codebase and generate a full course:

node src/cli.js generate plan --repo /path/to/your/code --lessons 12

It analyzes the architecture, writes a curriculum, and generates lessons with Claude.

Then you (or your team) can learn it interactively.
```

---

## Week 1 Strategy

### Platforms to post on (in priority order)

1. **X/Twitter** — Primary launch platform. AI developer community is most active here. Post the launch tweet, pin it, engage with every reply.

2. **Hacker News** — Submit as "Show HN: Interactive terminal course on Claude Code's architecture, taught by Claude." Post in morning US Pacific time. Be available to answer comments for the first 2 hours.

3. **Reddit r/MachineLearning, r/LocalLLaMA, r/ClaudeAI** — Short post linking to GitHub. Don't oversell. "I built an open-source interactive course on Claude Code's architecture. It uses Claude to adapt each lesson to your learning style. Feedback welcome."

4. **Dev.to / Hashnode** — Write a short article: "What I learned studying 512,000 lines of Claude Code's source." Focus on 3-4 architectural insights, link to the repo at the end. This is evergreen content that drives ongoing traffic.

5. **LinkedIn** — Post for the professional network. Frame it as "I open-sourced a tool that teaches AI agent architecture through interactive terminal lessons." More formal tone.

### Engagement tactics

- **Reply to every GitHub issue and PR within 24 hours.** Speed of response is the #1 signal that a project is alive and worth contributing to.
- **Label issues with "good first issue" proactively.** Create 5-10 tagged issues before launch (typo fixes, missing exercises, documentation gaps) so new contributors have obvious entry points.
- **Star-count doesn't matter, contributor-count does.** Optimize for PRs, not stars. Every contributor becomes an advocate.

---

## Content Calendar (Weeks 2-4)

### Week 2: Technical deep-dives

- Tweet thread: "5 architecture patterns I found in Claude Code that you can steal for your own agents" (with lesson references)
- Tweet: Highlight one contributor's PR or course suggestion
- Submit to relevant newsletters (TLDR AI, The Batch, AI Weekly)

### Week 3: Course generation showcase

- Tweet: Show a course generated on a popular open-source repo (e.g., "I generated a 12-lesson course on the React source code in 10 minutes")
- Encourage community to share courses they've generated
- Retweet/amplify anyone who builds a course

### Week 4: Community milestone

- Tweet: "X contributors, Y courses generated, Z lessons completed by the community" (whatever the real numbers are)
- Open a GitHub Discussion for "Course Ideas" — let the community vote on what to build next
- If adoption is strong, consider a Discord or community channel

---

## Ongoing Strategy

### Reputation building

The goal is to be known as someone who deeply understands AI agent architecture and shares that knowledge generously. Every piece of content should demonstrate:

1. **Technical depth** — You studied 512k lines of production code. Share specific, surprising findings. Not vibes, not hype.
2. **Builder credibility** — The tool works. One command to install. Clean code. Good tests. This speaks louder than claims.
3. **Generosity** — MIT license, open contributions, community courses. You're not selling anything. You're building in public.

### Content themes that build authority

- "How Claude Code handles X" — recurring series pulling insights from individual lessons
- "I generated a course on Y" — showcasing the course generation pipeline on interesting codebases
- "Contributor spotlight" — amplifying people who contribute lessons or courses
- Architecture comparisons — "How Claude Code's permission system compares to OpenAI's function calling" (positions you as someone who understands the full landscape)

### Metrics to track

- GitHub stars (vanity but signals discovery)
- GitHub forks and PRs (real engagement)
- `npx` install count (npm download stats, even for GitHub installs)
- Community courses generated (the real growth flywheel)
- Twitter impressions and engagement rate on launch tweets
- Hacker News points and comment quality

### Growth flywheel

```
Developer discovers project on Twitter/HN
    → Runs npx command, tries a lesson
    → Impressed by adaptive learning, shares with peers
    → Some generate courses on their own codebases
    → Best courses get contributed back to the registry
    → More courses attract more users
    → Contributors become advocates
```

The course generation pipeline is the growth engine. Every new course is content that attracts new users. The more courses exist, the more valuable the platform becomes.

---

## Pre-launch Checklist

- [x] Repo is clean (no personal data, secrets, or private paths)
- [x] 94 tests passing
- [x] README has one-command quick start
- [x] MIT license, Code of Conduct, Contributing guide
- [x] Fair-use statement for legal clarity
- [x] Version set to 0.1.0
- [x] Single branch (main)
- [ ] Make repo public on GitHub
- [ ] Verify npx install works from clean machine
- [ ] Prepare terminal screenshots (landing page, lesson, sidequest)
- [ ] Record terminal GIF/video
- [ ] Create 5-10 "good first issue" labels on GitHub
- [ ] Draft all tweets in a doc for fast posting
- [ ] Post launch tweet
- [ ] Submit to Hacker News
- [ ] Post on Reddit (r/ClaudeAI, r/MachineLearning)
- [ ] Write Dev.to article within first week

---

## Risk Mitigation

**"Anthropic asks you to take it down"**
Unlikely given MIT license and fair-use position, but if it happens: comply immediately, write a transparent post about it, pivot the tool to community-generated courses only. The learning harness is original software regardless.

**"Nobody cares"**
The AI developer community is hungry for deep technical content about production systems. If the initial launch doesn't get traction, the content (20 detailed lessons on real architecture) has evergreen value. Keep posting technical insights from the lessons — one will hit.

**"Too many issues, can't keep up"**
Good problem. Triage aggressively. Label everything. Write good CONTRIBUTING docs (already done). Promote active contributors to maintainers early.
