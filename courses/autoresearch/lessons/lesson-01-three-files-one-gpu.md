# Lesson 1: Three Files, One GPU — Why This Repo Exists and How It Fits Together

## 1. OPENING HOOK

Imagine you go to bed on a Tuesday night. Before you do, you type a single sentence into a terminal: "Read program.md and kick off a new experiment." You wake up eight hours later to find that an AI agent has run roughly 100 experiments on your GPU — modifying a neural network's architecture, tweaking optimizers, adjusting hyperparameters — keeping what worked, discarding what didn't, and logging everything in a tidy spreadsheet. The model is measurably better than when you fell asleep. Nobody touched a keyboard.

This is not science fiction. This is what Andrej Karpathy's `autoresearch` repo actually does. And the remarkable thing isn't the AI or the GPU — it's the *structure*. The entire system is three files. One you never touch. One only the AI touches. One only you touch. That constraint is the whole point.

Most AI research repos are sprawling. Dozens of config files, distributed training scripts, custom CUDA kernels, Docker setups. `autoresearch` goes the other direction: strip everything down until the bottleneck is *ideas*, not infrastructure. The constraint of a single GPU and a five-minute time budget turns research into a tight feedback loop — more like a video game than a PhD program.

## 2. CONCEPTUAL FOUNDATION

The core insight of `autoresearch` is a separation of concerns that sounds obvious but almost never happens in practice: **humans write the research strategy, machines execute the research experiments.**

In a traditional ML workflow, a researcher does both. They decide "I should try a larger learning rate," then they open `train.py`, change the number, run the script, wait, read the logs, and decide what to try next. Each cycle takes 30 minutes to an hour of human attention, even if the actual compute is only five minutes. The human is the bottleneck — not because they're slow at thinking, but because they eat lunch, get distracted by Slack, and need sleep.

`autoresearch` breaks this by introducing a clean interface between strategy and execution. The human writes `program.md` — a Markdown file that tells an AI agent *how to think about research*. The agent reads it, then enters an autonomous loop: modify code, train, evaluate, keep or discard, repeat. The human doesn't need to be present for any of this.

Three concepts make this work:

**Fixed time budget.** Every experiment runs for exactly five minutes of wall-clock training time. This is non-negotiable — it's baked into `prepare.py`, which the agent cannot modify. Why? Because it makes every experiment directly comparable. Whether the agent tries a tiny model with huge batch size or a deep model with small batches, the question is always the same: what's the best val_bpb you can get in five minutes on *this* GPU?

**Single metric.** The score is `val_bpb` — validation bits per byte. Lower is better. It's vocabulary-size-independent, meaning architectural changes that alter the tokenizer vocabulary don't break the comparison. One number. No ambiguity. The agent doesn't need to make judgment calls about which metric matters.

**Git as experiment log.** Each experiment is a git commit. If the result improves, the commit stays and the branch advances. If it doesn't, the agent does a `git reset` back to the last good state. The branch history *is* the research history — you can `git log` your way through every successful idea the agent had overnight.

## 3. DEEP DIVE

### The Three Files

Let's look at what each file actually does and why the boundaries are drawn where they are.

#### `prepare.py` — The Immovable Foundation

This file handles everything that should be constant across experiments:

- **Data preparation**: Downloads training data, trains a BPE tokenizer, shards the data into binary files cached at `~/.cache/autoresearch/`.
- **Runtime utilities**: The dataloader that feeds batches to the training loop. The `evaluate_bpb` function that computes the validation metric.
- **Fixed constants**: `MAX_SEQ_LEN`, `EVAL_TOKENS`, the time budget — all the parameters that define the rules of the game.

The agent is explicitly forbidden from modifying this file. This is a design choice, not a technical limitation. By locking down the evaluation harness, you guarantee that the agent can't cheat — it can't redefine what "better" means. The metric is the metric.

Think of `prepare.py` as the referee. It doesn't play the game, but it enforces the rules and keeps score.

#### `train.py` — The Agent's Playground

This is the only file the agent modifies, and *everything* in it is fair game:

- **Model architecture**: The GPT model definition, including depth, width, attention patterns (`WINDOW_PATTERN`), activation functions, normalization layers, positional encodings — all of it.
- **Optimizer configuration**: The repo starts with a combination of Muon and AdamW. The agent can change learning rates, schedules, weight decay, or rip out Muon entirely and try something else.
- **Training loop**: Batch size, gradient accumulation, mixed precision settings, compilation flags — every knob is exposed.
- **Hyperparameters**: `DEPTH`, `TOTAL_BATCH_SIZE`, `DEVICE_BATCH_SIZE`, and any derived quantities.

The key design decision: it's a *single file*. Not a model file and an optimizer file and a config file and a training script. One file. This means the agent can see the entire system at once, and any change is a simple diff. It also means a human can review what the agent did by reading one `git diff`.

#### `program.md` — The Human's Lever

This is where it gets interesting. `program.md` is not code. It's prose — a Markdown document that tells the AI agent how to behave. It's described in the README as "a super lightweight skill."

The default `program.md` in the repo covers:

1. **Setup protocol**: How to create a branch, verify data exists, initialize the results log.
2. **Rules of engagement**: What the agent can and cannot modify. The fixed time budget. The single metric.
3. **Output parsing**: How to extract `val_bpb` and `peak_vram_mb` from the training log.
4. **Logging format**: The TSV schema for `results.tsv` — commit hash, val_bpb, memory usage, status (keep/discard/crash), description.
5. **The experiment loop**: The actual algorithm. Modify → commit → run → evaluate → keep or revert → repeat.
6. **Autonomy directive**: The instruction to never stop and never ask for permission. Run until interrupted.

This is the file the human iterates on. Not the model code — the *research strategy*. You might add heuristics: "If you've tried three optimizer changes in a row without improvement, switch to architectural experiments." You might add domain knowledge: "Mixture-of-experts architectures tend to be parameter-efficient; consider trying one." You might add safety rails: "If VRAM exceeds 60GB, revert immediately."

The meta-game of `autoresearch` is writing better `program.md` files. The code is the agent's job. The strategy is yours.

### The Experiment Loop in Detail

The loop described in `program.md` is deceptively simple. Let's trace through one iteration:

**Step 1: Assess state.** The agent looks at the current branch and commit. It reads `results.tsv` to understand what's been tried and what the current best val_bpb is.

**Step 2: Form a hypothesis.** Based on the code, the results history, and whatever reasoning the LLM can bring to bear, the agent decides on a change. Maybe: "The learning rate is 0.03; let's try 0.04."

**Step 3: Modify `train.py`.** The agent edits the file directly. This is normal code editing — the same thing you'd do in a text editor.

**Step 4: Commit.** `git commit` with a message describing the change. This creates a checkpoint the agent can revert to if the experiment fails.

**Step 5: Run.** `uv run train.py > run.log 2>&1`. The output is redirected to a file — critically, it does *not* stream into the agent's context window. Five minutes of training output would consume enormous amounts of context for no benefit.

**Step 6: Evaluate.** `grep "^val_bpb:" run.log` extracts the result. If the grep returns nothing, the run crashed.

**Step 7: Decide.** If val_bpb improved: keep the commit, log it as `keep` in the TSV, and advance. If it didn't improve: `git reset` to the previous good commit, log it as `discard`. If it crashed: check the stack trace, maybe fix a typo and retry, or log `crash` and move on.

**Step 8: Loop.** Go back to step 1. Forever.

The "forever" part is not hyperbole. The `program.md` explicitly says: "NEVER STOP. The human might be asleep." The expected throughput is about 12 experiments per hour — roughly 100 overnight.

### The Dependency Stack

The `pyproject.toml` is deliberately minimal:

```toml
dependencies = [
    "kernels>=0.11.7",
    "matplotlib>=3.10.8",
    "numpy>=2.2.6",
    "pandas>=2.3.3",
    "pyarrow>=21.0.0",
    "requests>=2.32.0",
    "rustbpe>=0.1.0",
    "tiktoken>=0.11.0",
    "torch==2.9.1",
]
```

PyTorch is pinned to an exact version (`2.9.1`) from the CUDA 12.8 wheel index. Everything else is standard numerical/data tooling. No Hugging Face Transformers, no DeepSpeed, no FSDP, no Weights & Biases. The agent is forbidden from adding new packages — it has to work with what's here.

This constraint is load-bearing. If the agent could `pip install` anything, the search space explodes in unproductive ways. You'd get experiments that pull in exotic libraries instead of experiments that find better architectures within a fixed framework.

### The Metric: val_bpb

Bits per byte (bpb) deserves a moment. Most language model training uses cross-entropy loss, which depends on vocabulary size — a model with 50,000 tokens and a model with 8,000 tokens can't be directly compared by loss alone. BPB normalizes this: it measures how many bits the model needs to encode each byte of text, regardless of how the tokenizer carves up that text.

Lower bpb means the model is better at predicting text. A bpb of 1.0 means the model needs 1 bit per byte — which is quite good for a small model trained in five minutes. The baseline in the repo is around 0.998, and improvements from there are measured in thousandths.

This matters because the agent is free to change vocabulary size or tokenizer behavior (indirectly, through model architecture). If the metric were raw cross-entropy loss, the agent could "improve" the score by shrinking the vocabulary — a meaningless change. BPB prevents that game.

## 4. DESIGN PATTERNS CATALOG

### Pattern: Constraint-Driven Search
**Where it applies**: Any optimization problem where the search space is too large to explore exhaustively.
**Why it works**: By fixing time budget, metric, and allowed dependencies, the creative search is channeled into the space that actually matters — model architecture and training dynamics.
**When to use it**: When you want autonomous agents to explore a design space without going off the rails.
**When NOT to use it**: When you genuinely need the agent to explore infrastructure changes (different hardware, distributed training, new libraries).

### Pattern: Git as Experiment Database
**Where it applies**: Any iterative experimentation workflow.
**Why it works**: Git already handles branching, diffing, reverting, and history. Using it as the experiment log means no custom infrastructure — `git log` and `git diff` give you everything.
**When to use it**: When experiments are small, self-contained changes to a single codebase.
**When NOT to use it**: When experiments involve large binary artifacts (datasets, model checkpoints) that don't belong in git.

### Pattern: Strategy/Execution Separation
**Where it applies**: Human-AI collaboration on complex tasks.
**Why it works**: Humans are good at strategy and evaluation. AI agents are good at rapid iteration and tireless execution. Putting strategy in a Markdown file and execution in a code loop plays to both strengths.
**When to use it**: When the task has a clear objective function and the iteration cycle is short enough for many attempts.
**When NOT to use it**: When the objective function itself needs human judgment on every iteration (e.g., "does this look good?").

### Pattern: Single-File Scope
**Where it applies**: Any system where an autonomous agent modifies code.
**Why it works**: Reduces the blast radius of changes. Makes diffs readable. Prevents the agent from creating sprawling, hard-to-review modifications across many files.
**When to use it**: When the system can be meaningfully expressed in one file without becoming unreadable.
**When NOT to use it**: When the system is genuinely complex enough that single-file organization would be worse than the multi-file alternative.

### Pattern: Fixed-Budget Evaluation
**Where it applies**: Comparing experiments that vary in computational cost.
**Why it works**: If one experiment uses a small model and another uses a large model, wall-clock time normalization makes the comparison fair. The question becomes "what's best in five minutes?" not "what's best given unlimited time?"
**When to use it**: When you want to compare heterogeneous approaches on a level playing field.
**When NOT to use it**: When you care about asymptotic performance regardless of training cost.

## 5. BEST PRACTICES DERIVED

**1. Lock down what shouldn't change.**
The decision to make `prepare.py` read-only is the foundation of the entire system's integrity. When an autonomous agent is modifying code, immutable boundaries prevent metric gaming, evaluation corruption, and scope creep. Apply this anywhere you give an AI agent editing power.

**2. One metric, no ambiguity.**
val_bpb is the score. Not val_bpb *and* training speed *and* memory efficiency *and* code elegance. Multi-objective optimization is hard for humans and nearly impossible for autonomous agents to navigate without human judgment. Pick one number.

**3. Make experiments comparable by default.**
The fixed five-minute time budget means every experiment is automatically an apples-to-apples comparison. You don't need to normalize, adjust, or caveat. Design your evaluation so that the raw numbers are directly comparable.

**4. Keep the search space focused.**
No new packages. One file to edit. A single GPU. These aren't limitations — they're the reason the system works. An agent with unlimited freedom will waste cycles on infrastructure changes instead of algorithmic improvements.

**5. Use prose for strategy, code for execution.**
`program.md` is a Markdown file that an AI reads. This is a radical design choice: the human's primary artifact is *natural language*, not code. It works because strategy is better expressed in prose than in configuration files.

**6. Design for overnight autonomy.**
The "never stop" directive assumes the human is gone for hours. This shapes every other decision: redirect output to files (don't flood the context), handle crashes gracefully, log everything to a TSV. Build for the case where nobody is watching.

**7. Revert fast, commit often.**
Every experiment is a commit. Every failure is a revert. The cost of trying something that doesn't work is nearly zero — just a `git reset`. This encourages aggressive experimentation.

**8. Redirect, don't stream.**
`uv run train.py > run.log 2>&1` — the agent never sees raw training output in its context window. It reads the summary with `grep`. This is essential for long-running processes: streaming output would consume context budget on meaningless noise.

## 6. NON-TECHNICAL TRANSLATION

Imagine you run a restaurant kitchen. You have three things written down:

The **recipe book** (`prepare.py`) — this contains how to prep ingredients, the standard measurements, and the tasting criteria. Nobody changes this. The recipe book is the recipe book.

The **daily specials board** (`train.py`) — this is where the chef writes today's dish. They can change anything: the protein, the sauce, the cooking time, the plating. But it has to use ingredients already in the pantry, and the dish has to be ready in five minutes.

The **chef's brief** (`program.md`) — this is a note you leave for the chef before going home for the night. "Try something with the new mushrooms. If it doesn't work, go back to what worked yesterday. Keep trying new things until I come back in the morning. Write down what you tried and whether it was good."

You come back in the morning. The specials board has the best dish the chef found overnight. The notebook has a log of everything they tried — what worked, what didn't, what caught fire. You read the log, learn from it, maybe update the brief for the next night, and the cycle continues.

The insight is that you don't need to stand in the kitchen all night. You just need to write a good brief and trust the process. The constraints — fixed time, fixed ingredients, one board — are what make it possible for the chef to run autonomously without burning the place down.

## 7. CONNECTIONS

This is Lesson 1, so there's no prior context — but everything here sets up what follows.

In **Lesson 2**, we'll crack open `prepare.py` and understand the data pipeline, tokenizer, and evaluation harness in detail. You'll see exactly why these pieces are locked down and how they establish the rules of the game.

**Lesson 3** takes us into `train.py` — the actual GPT architecture, the Muon optimizer, and the training loop. That's where the real action happens, and understanding it is prerequisite to understanding what kinds of experiments the agent can run.

The patterns here — constraint-driven search, strategy/execution separation, git-as-database — show up far beyond ML research. CI/CD pipelines use fixed-budget test suites. Genetic algorithms use immutable fitness functions. Even business management separates strategy (the board) from execution (the team). `autoresearch` is a specific instance of a very general idea: define the rules tightly, then let the player be creative within them.

The comparison to evolutionary algorithms is particularly apt. Each experiment is a "generation." Successful mutations (lower val_bpb) survive; unsuccessful ones are discarded. The `program.md` is the selection pressure. Over time, the codebase evolves toward better performance — which is exactly the metaphor Karpathy invokes in the README's opening quote about "the 10,205th generation of the code base."

## 8. DISCUSSION QUESTIONS

1. The `program.md` is described as "the file the human iterates on." What kinds of strategic guidance would you add to make the agent more effective — and where's the line between helpful guidance and over-constraining the search?

2. The fixed five-minute time budget means experiments are comparable on a single machine but *not* across different machines. An H100 will get different results than an RTX 4090. Is this a feature or a limitation? What would you lose if you normalized by FLOPs instead of wall-clock time?

3. The agent is told to "never stop" and "think harder" if it runs out of ideas. In practice, what failure modes would you expect from a system running 100+ experiments overnight with no human oversight? How would you detect them from the `results.tsv` the next morning?

4. `autoresearch` constrains the agent to a single file and no new dependencies. How would you adapt this framework for a research problem that genuinely requires multi-file changes or new libraries — without losing the benefits of the constrained design?

5. Karpathy's opening quote imagines a future where "the code is a self-modifying binary grown beyond human comprehension." The current system keeps humans in the loop via `program.md` and readable git diffs. At what point does the gap between human strategy and machine execution become too wide for this model to work?

## 9. HANDS-ON EXERCISE

**Goal**: Understand the system by simulating it manually.

You don't need a GPU for this exercise. You're going to play the role of the AI agent, by hand.

1. **Clone the repo**: `git clone https://github.com/karpathy/autoresearch && cd autoresearch`

2. **Read the three files**: Spend 10 minutes reading `prepare.py`, `train.py`, and `program.md`. Don't skim — read them like the agent would. Note the constants in `prepare.py` that constrain the game. Note the knobs in `train.py` that are available to turn.

3. **Create a results plan**: Without running anything, write down five experiments you'd try, in order. For each one, write:
   - What you'd change in `train.py`
   - Why you think it might improve val_bpb
   - What could go wrong (OOM, training instability, no improvement)

4. **Trace the loop**: Walk through the experiment loop in `program.md` for your first hypothetical experiment. Write out the exact git and shell commands you'd run at each step.

5. **Write a better `program.md`**: Take the default `program.md` and add three strategic directives that you think would make the agent more effective. Be specific — not "try different architectures" but "if the last three experiments all modified the optimizer, force the next experiment to change the model architecture instead."

6. **Reflect**: Which of your five experiments do you think the agent would also try? Which require the kind of intuition or background knowledge that an LLM might not have? What does that tell you about the limits of this approach?

## 10. KEY TAKEAWAYS

- **`autoresearch` is three files**: `prepare.py` (immutable rules), `train.py` (agent's canvas), and `program.md` (human's strategy). The boundaries between them are the architecture.

- **Constraints enable autonomy.** A fixed time budget, single metric, single file, and no new dependencies keep the agent productive instead of lost in an infinite search space.

- **The human writes strategy in prose, not code.** `program.md` is natural language that shapes agent behavior — a fundamentally different interface than config files or CLI flags.

- **Git is the experiment database.** Each experiment is a commit. Successes advance the branch. Failures revert. The full research history is a `git log`.

- **val_bpb is the single source of truth.** One vocabulary-independent metric eliminates ambiguity and prevents the agent from gaming the evaluation.

- **The system is designed for overnight autonomy.** Output redirection, crash handling, TSV logging, and the "never stop" directive assume no human is watching for hours at a time.

- **The meta-game is writing better `program.md` files.** The agent optimizes the model. You optimize the agent. The leverage is in the strategy, not the code.