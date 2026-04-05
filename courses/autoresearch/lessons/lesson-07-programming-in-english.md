# Lesson 7: Programming in English — How program.md Controls an AI Researcher

## 1. OPENING HOOK

Here's something that would have sounded absurd five years ago: the most important "source code" controlling a sophisticated research system isn't written in Python, Rust, or JavaScript. It's a markdown file. Plain English sentences, structured with headers and bullet points, that an AI agent reads and executes like a program.

This isn't a metaphor. When you write a `program.md` for an autoresearch agent, you're writing instructions that get parsed, interpreted, and followed with a fidelity that rivals compiled code — except your "compiler" understands nuance, context, and intent. The file says things like "Search for recent papers on mechanistic interpretability, prioritize empirical results over theoretical frameworks, and if you find conflicting claims, investigate both sides before drawing conclusions." And the agent does exactly that.

The catch? English is a terrible programming language. It's ambiguous, context-dependent, and full of edge cases that make JavaScript's type coercion look principled. So how do you write natural language that actually works as reliable control flow? That's what this lesson is about — the craft of programming in prose.

## 2. CONCEPTUAL FOUNDATION

Traditional programs tell a computer *how* to do something, step by step. A `program.md` tells an AI agent *what* to do and *why*, then trusts the agent to figure out the how. This is declarative programming taken to its logical extreme — you're declaring intent in the same language you'd use to brief a human research assistant.

The core abstraction is the **instruction document**: a structured natural-language file that serves as both specification and runtime configuration. It defines the research objective, the methodology constraints, the output format, quality criteria, and behavioral guardrails. The agent reads this document at the start of execution and refers back to it throughout the research process, much like a developer checking a spec.

Why markdown specifically? Three reasons. First, it's human-readable and human-writable without any tooling. Second, its heading structure creates natural hierarchy — H1 for the mission, H2 for major sections, H3 for specific instructions. Third, every LLM on the market has been trained on mountains of markdown, so they parse its structure intuitively. You get a document format that's simultaneously comfortable for humans to author and for AI agents to interpret.

The problem this solves is the brittleness of traditional automation. A Python script that scrapes papers and extracts findings breaks the moment a website changes its HTML structure or a paper uses an unexpected format. A `program.md`-driven agent adapts because its instructions are about goals, not mechanisms. "Find the methodology section" works whether the paper labels it "Methods," "Methodology," "Experimental Setup," or buries it in section 3.2 without a header.

But natural language control introduces its own class of bugs — ambiguity bugs, scope bugs, and what we might call "vibes bugs" where the agent interprets your tone rather than your intent. Understanding these failure modes is half the skill of writing effective program documents.

## 3. DEEP DIVE

### The Anatomy of a program.md

A well-structured `program.md` typically has five major sections, each serving a distinct purpose in the agent's execution:

```markdown
# Research Mission

Investigate the current state of retrieval-augmented generation (RAG) 
architectures, focusing on production deployments at scale (>1M documents). 
Produce a technical report suitable for an engineering team evaluating 
RAG vs. fine-tuning for their knowledge base product.

## Scope & Boundaries

### In Scope
- Chunking strategies and their impact on retrieval quality
- Embedding model selection (open-source vs. proprietary)
- Vector database performance characteristics at scale
- Hybrid search approaches (dense + sparse retrieval)

### Out of Scope
- Theoretical advances not yet validated in production
- Cost analysis (separate workstream)
- Comparison with non-RAG approaches (covered in prior research)

## Methodology

1. Survey published benchmarks and technical blog posts from 2024-2025
2. Prioritize sources from teams with documented production deployments
3. For each major architectural decision, collect at least 3 perspectives
4. When sources conflict, note the disagreement explicitly rather than 
   picking a winner
5. Test key claims against the MTEB leaderboard where applicable

## Output Format

### Structure
- Executive summary (300 words max)
- Per-topic sections with findings, evidence, and open questions
- Comparison tables where quantitative data exists
- Annotated bibliography of top 20 sources

### Quality Criteria
- Every claim must link to a source
- Distinguish between "widely accepted," "emerging consensus," 
  and "actively debated"
- Flag areas where your confidence is low

## Behavioral Guidelines

- When you hit a dead end, document what you tried before moving on
- If a source seems authoritative but you can't verify its claims, 
  include it with a caveat rather than dropping it
- Prefer primary sources over summaries
- If you find yourself spending more than 20% of effort on any 
  single subtopic, check whether it's proportionally important
```

Every section here is doing real work. Let's break down why each one matters.

### The Mission Statement as Entry Point

The first section — the research mission — functions like a `main()` function. It's the first thing the agent reads, and it establishes the frame for everything that follows. Notice how the example doesn't just say "research RAG." It specifies:

- **The subject**: RAG architectures
- **The constraint**: production deployments at scale
- **The audience**: an engineering team
- **The decision context**: evaluating RAG vs. fine-tuning
- **The deliverable**: a technical report

Each of these narrows the agent's search space enormously. Without the audience specification, the agent might produce an academic survey. Without the decision context, it might catalog everything about RAG rather than focusing on the information that helps someone choose.

This is your first lesson in programming with English: **specificity is your type system.** In Python, a type annotation like `def search(query: str, max_results: int) -> list[Paper]` constrains what goes in and what comes out. In a program.md, a sentence like "suitable for an engineering team evaluating RAG vs. fine-tuning" does the same job.

### Scope as Access Control

The In Scope / Out of Scope sections function like access control lists. They tell the agent which areas of investigation to enter and which doors to keep closed. This matters because LLM agents are enthusiastic by nature — they'll happily chase interesting tangents into irrelevance.

The "Out of Scope" section is arguably more important than "In Scope." Without it, the agent will follow whatever looks interesting. With it, the agent has explicit permission to ignore entire categories of potentially relevant information. Think of it as a `.gitignore` for research — not because the excluded topics are bad, but because they're handled elsewhere.

A common mistake is writing scope boundaries that are too vague:

```markdown
### Out of Scope
- Things that aren't relevant
- Overly theoretical material
```

This is like writing `if (not_relevant) { skip(); }` — technically correct, entirely useless. The agent has to decide what's relevant, which is the judgment you were trying to constrain. Better:

```markdown
### Out of Scope
- Papers published before 2023 unless they're foundational references
- RAG implementations for code generation (separate project)
- Anything requiring >$10K infrastructure to reproduce
```

Now the boundaries are testable. The agent can look at a paper and determine, mechanically, whether it falls inside or outside scope.

### Methodology as Control Flow

The methodology section is where your program.md comes closest to traditional programming. It defines the sequence of operations, priorities, and decision rules. But unlike code, it leaves room for judgment.

Look at instruction #4: "When sources conflict, note the disagreement explicitly rather than picking a winner." This is a control flow instruction — it's saying "if X then Y" — but it also encodes a research philosophy. A different program.md might say "When sources conflict, weight the one with stronger empirical evidence." Same structure, different research output.

The numbered list implies sequence but doesn't enforce it rigidly. The agent might discover in step 3 that it needs to revisit step 1's search terms. A Python script would need explicit loop logic for this. The program.md handles it implicitly because the agent understands that research is iterative.

Step 5 — "Test key claims against the MTEB leaderboard" — is a grounding instruction. It ties abstract claims to a concrete, verifiable data source. These grounding instructions are some of the most valuable things you can put in a program.md because they prevent the agent from drifting into unsupported speculation.

### Output Format as a Contract

The output format section defines the shape of the deliverable. This is your return type. Without it, you might get a sprawling narrative essay when you wanted a structured report with comparison tables.

The quality criteria subsection is particularly important. "Every claim must link to a source" is an enforceable constraint — the agent can check its own output against this rule. "Distinguish between widely accepted, emerging consensus, and actively debated" teaches the agent a classification scheme it should apply throughout.

These quality criteria function like test assertions. They give the agent (and you) a way to evaluate whether the output meets the spec.

### Behavioral Guidelines as Runtime Configuration

The final section handles edge cases and emergent situations. "When you hit a dead end, document what you tried before moving on" is error handling. "If you find yourself spending more than 20% of effort on any single subtopic" is a performance budget.

These guidelines work because they anticipate the kinds of decisions the agent will face during execution and pre-load your preferences. Without them, the agent makes reasonable default choices — but "reasonable" might not match what you need.

### The Precision-Flexibility Tradeoff

Here's the central tension of programming in English: too precise and you lose the adaptive advantage of using an AI agent. Too flexible and the agent wanders.

Consider this over-specified instruction:

```markdown
Search Google Scholar for "retrieval augmented generation" AND "production" 
with date range 2024-2025. Take the first 30 results. For each result, 
extract the title, abstract, methodology section, and results section. 
Compile into a spreadsheet with columns: title, year, method, 
key_finding, limitation.
```

This is a Python script wearing a markdown costume. You could write this in 20 lines of code and it would be more reliable. The instruction wastes the agent's ability to exercise judgment — to recognize that a blog post from Pinecone's engineering team might be more valuable than a marginal academic paper, or that a key result is buried in the appendix.

Now compare with the under-specified version:

```markdown
Research RAG and write something useful.
```

The agent will produce *something*, but it'll reflect the agent's priors rather than your needs. You'll get a generic overview when you needed a decision-support document.

The sweet spot looks like the full example above: clear objectives, explicit constraints, room for the agent to choose tactics within a defined strategy.

### Version Control and Iteration

Your program.md should evolve. After the first research run, you'll discover that your scope was too broad, your methodology missed a key source type, or your output format doesn't serve the downstream consumer.

A productive workflow looks like:

1. Write v1 of program.md with your best understanding of the research question
2. Run the agent
3. Review the output — not just for content quality, but for signs that your instructions were misinterpreted
4. Revise program.md based on what you learned
5. Run again, potentially on a subset of the original scope

This is debugging. You're finding and fixing bugs in your natural-language program. Common bugs include:

- **Ambiguity bugs**: "Recent papers" — how recent? The agent chose 2020-2025 when you meant 2024-2025.
- **Scope leaks**: The agent found a fascinating tangent and followed it because your out-of-scope section didn't explicitly exclude it.
- **Tone drift**: You asked for "accessible language" and got dumbed-down summaries that stripped away necessary technical precision.
- **Priority inversion**: The agent spent 60% of its effort on the least important subtopic because you listed it first.

Each of these has a fix, and the fixes teach you to write better program.md files over time.

### Composing Multiple program.md Files

For complex research projects, a single program.md becomes unwieldy. The pattern that emerges is a hierarchy:

```
research-project/
├── program.md              # Master: objectives, timeline, how pieces fit together
├── literature-review.md    # Sub-program: survey existing work
├── data-collection.md      # Sub-program: gather primary data
├── analysis.md             # Sub-program: synthesize findings
└── report.md               # Sub-program: structure the final deliverable
```

The master `program.md` references the sub-programs and defines how their outputs feed into each other. Each sub-program is self-contained enough to run independently but references the master for context.

This is modular programming. Same principles, different syntax.

## 4. DESIGN PATTERNS CATALOG

### The Constraint Sandwich

**What it is**: Surround every open-ended instruction with constraints above and below.

**Example**:
```markdown
Focus only on peer-reviewed sources and established engineering blogs.
Investigate how embedding dimension affects retrieval latency at scale.
Ignore theoretical bounds — we need empirical measurements only.
```

**Why it works**: The agent processes instructions sequentially. Placing constraints around the open-ended directive means both are in the immediate context window when the agent interprets the instruction.

**When to use**: Any time your instruction could be interpreted too broadly.

**When NOT to use**: When you genuinely want the agent to explore freely — early-stage research where you don't yet know what matters.

### The Negative Example

**What it is**: Show the agent what bad output looks like, then state what you want instead.

**Example**:
```markdown
DO NOT write: "RAG is a powerful technique that has revolutionized..."
DO write: "RAG reduces hallucination rates by 40-60% in benchmarks (Lewis et al., 2024), 
though production numbers vary."
```

**Why it works**: LLMs are trained on pattern matching. A concrete negative example is more effective than an abstract prohibition because it gives the model a specific pattern to avoid.

**When to use**: When you've seen the agent produce a specific failure mode you want to eliminate.

**When NOT to use**: Don't overload your program.md with dozens of negative examples — it shifts the agent's attention toward what not to do rather than what to do.

### The Decision Tree

**What it is**: Write explicit if/then rules for situations where the agent's default judgment might diverge from yours.

**Example**:
```markdown
When evaluating a source:
- If it's a peer-reviewed paper with reproducible results → high confidence, cite directly
- If it's a company blog post with benchmarks → medium confidence, note the potential bias
- If it's a forum discussion or tweet → low confidence, use only to identify leads 
  for higher-quality sources
- If it's an AI-generated summary → do not use as a source (find the original)
```

**Why it works**: It removes ambiguity from high-stakes decisions by pre-computing your judgment.

**When to use**: For any recurring decision where you have strong preferences about the outcome.

**When NOT to use**: When the decision genuinely requires case-by-case judgment that you can't anticipate in advance.

### The Checkpoint Pattern

**What it is**: Insert explicit self-review points where the agent should pause and evaluate its own progress.

**Example**:
```markdown
After completing the literature survey:
- Review: Do you have at least 3 sources per subtopic?
- Review: Are any subtopics dominated by a single author or organization?
- Review: Have you checked sources from outside the English-language literature?
- If any review fails, expand your search before proceeding.
```

**Why it works**: LLM agents can drift over long tasks. Checkpoints force re-grounding against your original criteria.

**When to use**: At natural phase boundaries in multi-step research.

**When NOT to use**: Too-frequent checkpoints slow execution and can make the agent overly cautious.

### The Persona Frame

**What it is**: Define a role or perspective the agent should adopt, which implicitly constrains hundreds of micro-decisions.

**Example**:
```markdown
Approach this as a senior engineer doing due diligence before committing 
to a 6-month infrastructure project. You're skeptical of vendor claims, 
interested in failure modes, and want to know what the second-best 
option looks like.
```

**Why it works**: A persona carries implicit heuristics. "Senior engineer doing due diligence" naturally produces different research than "graduate student writing a survey paper" — different source preferences, different depth, different skepticism levels.

**When to use**: When the overall tone and judgment style matter as much as the content.

**When NOT to use**: When you need narrow, specific instructions. A persona is a broad brush; don't use it when you need fine control.

## 5. BEST PRACTICES DERIVED

**1. Start with the output, then work backwards.**
Describe what the final deliverable looks like before describing how to produce it. This anchors every upstream decision. If you know you need comparison tables, the research process must collect comparable data points.

**2. Make every constraint testable.**
"Be thorough" is not testable. "Include at least 3 sources per claim" is. If you can't evaluate whether the constraint was met by reading the output, the agent can't evaluate it either.

**3. Specify the audience explicitly.**
The same research, framed for a CTO vs. a junior developer vs. an investor, looks completely different. The agent needs to know who's reading because audience determines depth, jargon level, and emphasis.

**4. Use scope exclusions aggressively.**
For every topic you include, there are five adjacent topics the agent might wander into. Explicit exclusions save more time than explicit inclusions. Name the attractive nuisances.

**5. Include a "when stuck" protocol.**
Agents encounter dead ends — broken links, paywalled papers, contradictory sources. Without instructions for these cases, the agent either halts or invents workarounds you didn't approve. Write the protocol: "If you can't access a paper, note it as inaccessible and move on. If two authoritative sources directly contradict each other, present both positions."

**6. Version your program.md alongside your output.**
When you revise your instructions and re-run, you need to know what changed. Keep program.md in version control. The diff between v1 and v2 of your instructions often reveals more about what you learned than the research output itself.

**7. Separate the persistent from the volatile.**
Methodology, voice, and quality criteria change rarely. Research questions and scope change often. Structure your document so you can update the volatile parts without touching the stable foundation.

**8. Write instructions you'd give a competent stranger.**
Not a friend who shares your context. Not an idiot who needs every step spelled out. A skilled person who doesn't know your specific situation. This calibration naturally produces the right level of detail.

## 6. NON-TECHNICAL TRANSLATION

Imagine you're hiring a private investigator. You don't tell them how to drive to the courthouse, which database to query, or what search terms to type. You tell them what you need to know, why it matters, where to focus, what to ignore, and how to report back.

A `program.md` is your briefing document for an AI investigator.

The mission statement is like telling the PI: "I need to know if this company's environmental claims are legitimate, because I'm deciding whether to invest." That single sentence shapes everything — which records to pull, who to interview, what counts as evidence.

Scope boundaries are like saying: "Look at their operations in Ohio and Pennsylvania. Don't bother with their European subsidiaries — that's someone else's job." You're telling the investigator where to dig and where not to waste time.

The methodology section is your preference for *how* they work: "Start with public filings. Then check local news archives. Talk to industry people only after you've done the desk research so you know the right questions to ask."

Output format is how you want the report delivered: "Give me a one-page summary up front. Then the details organized by facility. Include photos if you find them. I need this in a format I can hand to my lawyer."

And behavioral guidelines are the judgment calls you want to pre-make: "If something looks like it might be criminal, stop and call me before you keep digging. If a source won't talk, note that — sometimes who won't talk tells me as much as who will."

The reason this works is the same in both cases: you're directing an intelligent agent that can handle ambiguity and make reasonable decisions, but only if it understands your goals. Bad instructions produce bad investigations — whether your investigator is a person or an AI.

## 7. CONNECTIONS

In Lesson 5, we explored how autoresearch systems decompose complex questions into searchable sub-queries. The `program.md` is where that decomposition gets its marching orders — the methodology section determines *how* questions break down, and the scope section determines *which* questions are worth asking at all.

Lesson 6 covered source evaluation and evidence synthesis. The quality criteria in your program.md directly configure that evaluation pipeline. When you write "distinguish between widely accepted and actively debated," you're setting the sensitivity of the source evaluation system we studied.

Looking ahead to Lesson 8, we'll examine how research outputs get validated and refined. The checkpoint pattern and quality criteria we discussed here form the input to that validation process — they're the test suite that the research output is evaluated against.

The broader pattern here — controlling complex behavior through declarative natural-language specifications — appears across the AI tooling landscape. Claude's `CLAUDE.md` project files, cursor rules, and system prompts for API-based agents all follow the same fundamental structure: tell the AI what you want, constrain the space of acceptable approaches, define what good output looks like. If you master program.md authoring for research agents, you've learned a transferable skill for working with AI systems generally.

There's also a deep connection to software requirements engineering. Writing a good program.md is writing a good spec — the same skills that make a senior engineer effective at writing design documents make them effective at programming AI agents in English.

## 8. DISCUSSION QUESTIONS

1. **Where's the line between a program.md that's usefully specific and one that micromanages the agent into being a worse version of a Python script?** What signals tell you that you've crossed that line?

2. **If two people write program.md files for the same research question but with different methodologies, should we expect different conclusions?** What does that imply about "objectivity" in AI-assisted research?

3. **How should you handle the case where the agent discovers, mid-research, that your program.md's assumptions were wrong?** For example, you scoped out a topic that turns out to be central to the question. Should the agent deviate from instructions or flag and wait?

4. **Traditional code has well-understood testing and debugging practices. What would a "test suite" for a program.md look like?** How would you verify that your instructions produce the behavior you intend without running the full research pipeline?

5. **As LLM capabilities improve, should program.md files get shorter (because the agent needs less guidance) or longer (because the agent can handle more complex instructions)?** What's the likely equilibrium?

## 9. HANDS-ON EXERCISE

**Build a program.md for a topic you actually care about.**

Pick a research question you've been meaning to investigate — something professional or personal where you genuinely want the answer, not a toy example.

**Step 1**: Write the mission statement. One paragraph, under 100 words. Include the subject, constraint, audience, decision context, and deliverable. Time yourself — you should spend no more than 5 minutes on this.

**Step 2**: Write scope boundaries. List 3-5 in-scope items and 3-5 out-of-scope items. For each out-of-scope item, write one sentence explaining why you're excluding it (this forces you to think about whether the exclusion is actually justified).

**Step 3**: Write the methodology. 5-7 numbered steps. Include at least one grounding instruction (a specific, verifiable data source the agent should check claims against).

**Step 4**: Write the output format. Specify the structure, length constraints, and at least 3 testable quality criteria.

**Step 5**: Write 3 behavioral guidelines for edge cases you think the agent might encounter.

**Step 6**: Review your document. For each instruction, ask: "If a competent stranger read this, would they interpret it the way I intend?" Revise anything ambiguous.

**Step 7** (optional but valuable): Run your program.md through an AI agent. Compare the output to your expectations. Where did the output diverge? Was the fault in your instructions or the agent's interpretation? Revise and re-run.

The goal isn't a perfect document — it's developing your intuition for what natural language needs to contain to function as reliable instructions.

## 10. KEY TAKEAWAYS

- A `program.md` is executable natural language — structured English that an AI agent interprets and follows like a program, but with the flexibility to handle ambiguity and novel situations.

- Specificity is your type system: every detail you include in the mission, scope, and methodology narrows the space of possible outputs and reduces the chance of misinterpretation.

- The most valuable instructions constrain judgment rather than replacing it — tell the agent how to decide, not what to decide, and you get the adaptive benefits of AI without losing control.

- Scope exclusions prevent more wasted effort than scope inclusions — explicitly naming what to ignore is often more important than describing what to investigate.

- Every constraint in your program.md should be testable: if you can't evaluate whether the agent followed it by reading the output, the agent can't evaluate it either during execution.

- Programming in English is a skill that improves with iteration — version your instructions, diff them, and treat misinterpreted instructions as bugs in your code, not failures of the agent.

- This skill transfers: the principles of writing effective program.md files apply to system prompts, project configuration files, and any context where you're directing AI behavior through natural language.