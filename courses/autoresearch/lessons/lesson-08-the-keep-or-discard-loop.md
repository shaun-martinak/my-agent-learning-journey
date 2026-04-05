# Lesson 8: The Keep-or-Discard Loop — Autonomous Experimentation as Evolutionary Search

## 1. OPENING HOOK

Every hour, somewhere in a cluster you'll never see, an AI system generates a candidate solution — a new molecule, a modified neural architecture, a tweaked hyperparameter config — evaluates it against a fitness function, and makes a binary decision: keep or discard. No human reviews it. No Slack message gets sent. The loop just runs, thousands of times, until something useful emerges from the noise.

This is the core rhythm of autonomous experimentation, and it looks almost nothing like how we traditionally think about research. There's no hypothesis written on a whiteboard. No graduate student pipetting at 2am. Instead, there's a loop — generate, evaluate, select — repeating with mechanical patience that no human team can match. The real question isn't whether this works (it does, spectacularly in some domains). The question is: how do you design the loop so it actually converges on something good, rather than spinning forever in mediocrity?

The keep-or-discard decision is deceptively simple. A coin flip is a binary decision too, but nobody calls that research. What separates an autonomous experimentation loop from random search is the intelligence embedded in three places: how candidates are generated, how they're evaluated, and how the keep/discard threshold adapts over time. Get any one of these wrong and you've built an expensive random number generator.

## 2. CONCEPTUAL FOUNDATION

The keep-or-discard loop is evolutionary search stripped to its bones. In biological evolution, organisms are "evaluated" by their environment and either reproduce (keep) or die (discard). In autonomous experimentation, candidate solutions are evaluated by a fitness function and either enter the next generation or get deleted. The analogy isn't poetic — it's structural. The same mathematical frameworks (population genetics, selection theory, fitness landscapes) apply directly.

The core abstraction has four components. First, a **generator** produces candidate solutions — this could be a language model proposing code edits, a molecular design algorithm suggesting compounds, or a Bayesian optimizer picking the next hyperparameter configuration. Second, an **executor** actually runs the experiment — trains the model, synthesizes the molecule in simulation, or deploys the A/B test. Third, an **evaluator** scores the result against one or more objectives. Fourth, a **selector** makes the keep-or-discard decision based on those scores and the history of previous candidates.

Why frame it this way? Because most autonomous systems that fail do so at the boundaries between these components, not within them. The generator might be creative but the evaluator too noisy. The evaluator might be precise but the selector too greedy. Thinking in terms of the loop — rather than any single component — forces you to reason about the system dynamics that actually determine whether you converge.

The term "evolutionary search" also carries a specific technical meaning worth being precise about. It doesn't require a literal genetic algorithm with crossover and mutation operators (though it can). It means any iterative process where: (1) a population of candidates exists, (2) candidates are evaluated, (3) better candidates are preferentially retained, and (4) new candidates are generated with some reference to previously successful ones. This covers everything from Bayesian optimization to neural architecture search to LLM-driven code generation with unit test feedback.

One more concept to pin down: the **fitness landscape**. Imagine plotting every possible candidate solution on a vast multi-dimensional surface, where height represents quality. The keep-or-discard loop is navigating this landscape. Some landscapes are smooth — small changes lead to small improvements, and gradient-like methods work fine. Others are rugged, full of local optima separated by valleys of terrible performance. The character of your fitness landscape determines which loop design works and which one gets stuck.

## 3. DEEP DIVE

### The Anatomy of a Single Iteration

Let's make this concrete. Here's a minimal keep-or-discard loop for autonomous hyperparameter tuning:

```python
import random
import math

class KeepOrDiscardLoop:
    def __init__(self, evaluate_fn, generate_fn, threshold_fn):
        self.evaluate = evaluate_fn
        self.generate = generate_fn
        self.threshold = threshold_fn
        self.archive = []        # kept candidates
        self.history = []        # all evaluations (kept + discarded)
        self.generation = 0

    def step(self):
        candidate = self.generate(self.archive, self.history)
        score = self.evaluate(candidate)
        self.history.append((candidate, score))
        
        cutoff = self.threshold(self.archive, self.history, self.generation)
        
        if score >= cutoff:
            self.archive.append((candidate, score))
            self.generation += 1
            return ("keep", candidate, score)
        else:
            return ("discard", candidate, score)

    def run(self, max_iterations=1000, target_score=None):
        for i in range(max_iterations):
            action, candidate, score = self.step()
            if target_score and score >= target_score:
                return self.archive[-1]
        return max(self.archive, key=lambda x: x[1]) if self.archive else None
```

Notice what's parameterized: the generator, the evaluator, and the threshold function. This is the minimum viable loop. Everything interesting happens inside those three callables and in how they interact.

### Generation Strategies: Where Candidates Come From

The generator is doing the creative work. A naïve generator picks candidates uniformly at random from the search space. This is fine for small spaces but catastrophic for large ones — the probability of randomly landing on a good neural architecture configuration is approximately zero.

Smarter generators use the archive of kept candidates to inform proposals:

```python
def informed_generator(archive, history, noise_scale=0.1):
    if not archive:
        # Cold start: sample randomly
        return {
            "learning_rate": 10 ** random.uniform(-5, -1),
            "batch_size": random.choice([16, 32, 64, 128, 256]),
            "hidden_dim": random.choice([64, 128, 256, 512, 1024]),
            "dropout": random.uniform(0.0, 0.5),
        }
    
    # Pick a parent from the archive, biased toward recent/better ones
    weights = [score for _, score in archive]
    parent_config, parent_score = random.choices(archive, weights=weights, k=1)[0]
    
    # Perturb it
    child = {}
    for key, value in parent_config.items():
        if isinstance(value, float):
            child[key] = value * (1 + random.gauss(0, noise_scale))
        elif isinstance(value, int):
            child[key] = max(1, value + random.randint(-1, 1) * (value // 4))
        else:
            child[key] = value
    
    return child
```

This is mutation-based generation — take something that worked, wiggle it. But there's a spectrum of strategies:

- **Uniform random**: Simple, embarrassingly parallel, no bias. Works only for small spaces.
- **Mutation from archive**: Exploits past successes. Risk: getting trapped in local optima.
- **Crossover/recombination**: Combine features from two successful candidates. Works when good features are modular and composable.
- **Model-based (surrogate)**: Train a model to predict score from candidate features, then generate candidates that the model predicts will score well. This is the heart of Bayesian optimization.
- **LLM-guided**: Use a language model to propose candidates based on natural language descriptions of what's worked and what hasn't. This is the new frontier — systems like FunSearch and EvoPrompting use this approach.

### The Evaluation Problem: Fitness Is Harder Than It Looks

The evaluator seems straightforward — run the experiment, get a number. But evaluation is where most loops break down in practice.

**Problem 1: Noise.** Real evaluations are stochastic. Training a neural network with identical hyperparameters but different random seeds can yield accuracy varying by several percentage points. If your threshold is tight and your evaluation is noisy, you'll discard good candidates and keep lucky bad ones.

```python
def noisy_evaluate(candidate, n_trials=1):
    """Single evaluation — high variance."""
    scores = [_train_and_score(candidate) for _ in range(n_trials)]
    return sum(scores) / len(scores)

def robust_evaluate(candidate, n_trials=5, trim=1):
    """Multiple evaluations with trimmed mean — lower variance, 5x cost."""
    scores = sorted([_train_and_score(candidate) for _ in range(n_trials)])
    trimmed = scores[trim:-trim] if trim else scores
    return sum(trimmed) / len(trimmed)
```

There's a direct tradeoff: more evaluations per candidate means lower noise but fewer total candidates explored. This is the **exploration-exploitation tradeoff at the evaluation level**, and it's separate from the one at the generation level.

**Problem 2: Multi-objective evaluation.** Real systems rarely optimize a single number. You want a model that's accurate AND fast AND small. A molecule that's effective AND non-toxic AND synthesizable. Collapsing these into a single score requires a weighting scheme, and that scheme encodes assumptions that might be wrong.

```python
def multi_objective_evaluate(candidate):
    accuracy = measure_accuracy(candidate)
    latency_ms = measure_latency(candidate)
    params_m = count_parameters(candidate) / 1e6
    
    # Pareto: keep if not dominated by anything in archive
    # A dominates B if A is better on all objectives
    return {
        "accuracy": accuracy,
        "latency_ms": latency_ms, 
        "params_m": params_m,
    }

def pareto_dominates(a, b):
    """Does candidate a dominate candidate b?"""
    dominated = all(
        a["accuracy"] >= b["accuracy"],
        a["latency_ms"] <= b["latency_ms"],
        a["params_m"] <= b["params_m"],
    )
    strictly_better = any([
        a["accuracy"] > b["accuracy"],
        a["latency_ms"] < b["latency_ms"],
        a["params_m"] < b["params_m"],
    ])
    return dominated and strictly_better
```

Pareto-based selection avoids the weighting problem by keeping any candidate that isn't strictly worse than another on every objective. The downside: your archive grows fast, and the Pareto front in high dimensions becomes almost meaningless (nearly everything is non-dominated).

**Problem 3: Evaluation cost.** Sometimes evaluating a candidate takes hours or days. Training a large model to convergence, running a wet-lab experiment, waiting for user engagement data. When evaluation is expensive, you can't afford to discard 99% of candidates. This pushes you toward surrogate models — cheap approximations trained on your evaluation history.

```python
from sklearn.gaussian_process import GaussianProcessRegressor

class SurrogateAssistedLoop(KeepOrDiscardLoop):
    def __init__(self, expensive_evaluate, generate_fn, threshold_fn):
        self.surrogate = GaussianProcessRegressor()
        self.surrogate_trained = False
        super().__init__(expensive_evaluate, generate_fn, threshold_fn)
    
    def step(self):
        if len(self.history) > 10 and not self.surrogate_trained:
            X = [self._featurize(c) for c, s in self.history]
            y = [s for c, s in self.history]
            self.surrogate.fit(X, y)
            self.surrogate_trained = True
        
        # Generate many candidates, pre-screen with surrogate
        if self.surrogate_trained:
            candidates = [self.generate(self.archive, self.history) for _ in range(100)]
            predictions = self.surrogate.predict(
                [self._featurize(c) for c in candidates]
            )
            # Only expensive-evaluate the most promising
            best_idx = predictions.argmax()
            candidate = candidates[best_idx]
        else:
            candidate = self.generate(self.archive, self.history)
        
        score = self.evaluate(candidate)  # expensive call
        self.history.append((candidate, score))
        self.surrogate_trained = False  # retrain next round
        
        cutoff = self.threshold(self.archive, self.history, self.generation)
        if score >= cutoff:
            self.archive.append((candidate, score))
            self.generation += 1
            return ("keep", candidate, score)
        return ("discard", candidate, score)
```

### The Threshold: When Keep/Discard Gets Interesting

A fixed threshold ("keep everything above 0.9 accuracy") is brittle. Too high and nothing gets kept in early generations. Too low and the archive fills with mediocrity. The threshold should adapt.

```python
def adaptive_threshold(archive, history, generation):
    if not archive:
        return float('-inf')  # keep everything initially
    
    scores = [s for _, s in archive]
    
    # Start permissive, get stricter as archive grows
    if len(archive) < 10:
        return min(scores) - 0.01  # keep most things early on
    
    # After warmup: require improvement over running median
    median_score = sorted(scores)[len(scores) // 2]
    
    # Tighten over time — demand more as search matures
    pressure = min(0.1, generation * 0.001)
    return median_score + pressure

def temperature_based_threshold(archive, history, generation, 
                                 initial_temp=1.0, cooling_rate=0.995):
    """Simulated annealing-style: probabilistic keep/discard."""
    if not archive:
        return float('-inf')
    
    best_score = max(s for _, s in archive)
    temp = initial_temp * (cooling_rate ** generation)
    
    # At high temperature, keep even mediocre results
    # At low temperature, only keep improvements
    return best_score - temp * 2.0
```

The temperature-based approach is powerful because it implements **annealing**: early in the search, the loop explores broadly (keeping many candidates), and later it exploits (only keeping improvements). This directly mirrors simulated annealing from optimization theory, which has provable convergence properties under certain conditions.

### Population Dynamics: Beyond Single-Candidate Loops

The simple loop processes one candidate at a time. Real systems maintain populations:

```python
class PopulationLoop:
    def __init__(self, evaluate_fn, generate_fn, population_size=50):
        self.evaluate = evaluate_fn
        self.generate = generate_fn
        self.population_size = population_size
        self.population = []  # (candidate, score) pairs
    
    def evolve_generation(self):
        # Generate offspring
        offspring = []
        for _ in range(self.population_size):
            child = self.generate(self.population, [])
            score = self.evaluate(child)
            offspring.append((child, score))
        
        # Selection: keep top half of combined population
        combined = self.population + offspring
        combined.sort(key=lambda x: x[1], reverse=True)
        self.population = combined[:self.population_size]
        
        return {
            "best": self.population[0][1],
            "median": self.population[self.population_size // 2][1],
            "diversity": self._measure_diversity(),
        }
    
    def _measure_diversity(self):
        """How different are population members from each other?"""
        if len(self.population) < 2:
            return 0
        configs = [c for c, s in self.population]
        # Pairwise distance (simplified)
        distances = []
        for i in range(len(configs)):
            for j in range(i+1, len(configs)):
                d = sum(abs(configs[i].get(k,0) - configs[j].get(k,0)) 
                        for k in configs[i])
                distances.append(d)
        return sum(distances) / len(distances)
```

Diversity measurement matters because **premature convergence** — the population collapsing to clones of one good solution — is the most common failure mode. When diversity drops to zero, the loop stops exploring and you're stuck at whatever local optimum the population converged to.

### Real Systems That Use This

**FunSearch (DeepMind, 2023)**: Uses an LLM to generate Python functions, evaluates them on combinatorial optimization problems, keeps the best ones in an "programs database" organized by islands (separate sub-populations), and feeds descriptions of successful programs back to the LLM for the next generation. Found new solutions to the cap set problem that exceeded known mathematical bounds.

**Neural Architecture Search (NAS)**: The entire field of NAS is a keep-or-discard loop. ENAS, DARTS, and AmoebaNet all generate candidate architectures, train them (or approximate training via weight sharing), evaluate on a validation set, and keep the best. AmoebaNet explicitly used evolutionary search and outperformed reinforcement learning-based approaches.

**Self-Play in AlphaZero**: Each generation of the model plays games against itself, evaluates the resulting policy, and replaces the current best if the new version wins a sufficient majority. This is a keep-or-discard loop where the "candidate" is an entire neural network and the "fitness function" is head-to-head game performance.

**Automated Machine Learning (AutoML)**: Systems like Auto-sklearn and FLAML run the loop over model configurations (algorithm choice + hyperparameters), using successive halving or Bayesian optimization to decide which configurations to keep training and which to stop early.

### The Meta-Problem: When the Loop Should Stop

Every loop needs a termination criterion, and "run forever" is surprisingly popular (and surprisingly bad). Common stopping conditions:

1. **Target achieved**: Score exceeds a known goal. Cleanest when you have a meaningful target.
2. **Budget exhausted**: N evaluations, T hours, $X compute cost. Practical but says nothing about whether more search would help.
3. **Diminishing returns**: Best score hasn't improved in K generations. Requires choosing K, which is itself a hyperparameter.
4. **Statistical convergence**: Population diversity drops below a threshold, or the improvement distribution's confidence interval includes zero.

```python
def should_stop(history, archive, patience=50, min_improvement=1e-4):
    if len(archive) < 2:
        return False
    
    recent_best = max(s for _, s in archive[-patience:])
    previous_best = max(s for _, s in archive[:-patience]) if len(archive) > patience else float('-inf')
    
    improvement = recent_best - previous_best
    return improvement < min_improvement
```

## 4. DESIGN PATTERNS CATALOG

### Pattern: Island Model
**Where it applies**: Any search where premature convergence is a risk.
**How it works**: Maintain multiple separate populations ("islands") that evolve independently, with occasional migration of top candidates between islands. Each island can use different generation strategies or selection pressures.
**Why it works**: Maintains diversity by preventing a single dominant genotype from taking over the entire search. Different islands explore different regions of the fitness landscape.
**When to use it**: Large search spaces, rugged fitness landscapes, expensive evaluations where you can't afford to restart from scratch.
**When NOT to use it**: Small search spaces where a single population converges quickly. Adds implementation complexity and communication overhead.

### Pattern: Successive Halving
**Where it applies**: When evaluation cost scales with fidelity (e.g., training epochs, simulation resolution).
**How it works**: Start many candidates with low-fidelity evaluation (few training epochs). Keep the top half, double the fidelity. Repeat until one candidate remains with full evaluation.
**Why it works**: Most candidates are clearly bad — you don't need to fully train a model to know it's worse than alternatives. Spends most compute on the most promising candidates.
**When to use it**: Hyperparameter optimization, NAS, any setting where partial evaluation correlates with full evaluation.
**When NOT to use it**: When early performance doesn't predict final performance (some architectures are slow starters). When evaluation is all-or-nothing (drug screening — you can't "half-test" a molecule).

### Pattern: Elite Archive with Novelty Bonus
**Where it applies**: Open-ended search, quality-diversity optimization.
**How it works**: Keep candidates that are either high-scoring OR behaviorally different from everything in the archive. Uses a novelty metric based on distance to nearest neighbors in behavior space.
**Why it works**: Pure fitness-based selection converges to one solution. Adding novelty pressure discovers diverse, high-quality solutions that cover different regions of the behavior space.
**When to use it**: Robot locomotion, game-playing strategies, any domain where you want a repertoire of solutions rather than one best answer.
**When NOT to use it**: When you genuinely need one global optimum and diversity has no value.

### Pattern: Warm-Start from Prior Runs
**Where it applies**: Repeated search over similar problems (e.g., retuning hyperparameters after a data update).
**How it works**: Initialize the archive and surrogate model with results from previous search runs on related problems. Transfer learning for optimization.
**Why it works**: If the new problem is similar to the old one, good solutions are probably in the same neighborhood. Avoids re-exploring regions already known to be poor.
**When to use it**: Periodic retraining, A/B testing systems with similar metrics, multi-task optimization.
**When NOT to use it**: When the new problem is fundamentally different from prior ones — stale priors can actively mislead the search.

### Pattern: Checkpoint and Backtrack
**Where it applies**: Long-running evolutionary loops where the fitness landscape changes or where a promising direction turns out to be a dead end.
**How it works**: Periodically snapshot the full loop state (population, archive, history, random state). If progress stalls or degrades, roll back to a previous checkpoint and restart with modified generation parameters.
**Why it works**: Provides a safety net against irreversible convergence. Allows the system to "un-commit" from a dead-end direction.
**When to use it**: Non-stationary environments, very long search horizons, high-stakes applications.
**When NOT to use it**: Short searches where convergence isn't a concern. Checkpoint storage cost is non-trivial for large populations.

## 5. BEST PRACTICES DERIVED

**1. Measure diversity as a first-class metric, not an afterthought.**
The archive's average pairwise distance or entropy over candidate features tells you whether the loop is exploring or has collapsed. When diversity drops sharply, the loop is effectively over regardless of what the score says. Monitor it alongside fitness in every run.

**2. Separate the evaluation from the scoring.**
The evaluation produces raw measurements (accuracy, latency, memory usage). The scoring function combines these into a selection signal. Keeping them separate lets you re-score the entire history if priorities change without re-evaluating. This saves enormous compute when stakeholders shift objectives mid-search.

**3. Log everything, not just the winners.**
Discarded candidates carry information about what doesn't work. This is valuable for training surrogate models, debugging convergence issues, and understanding the fitness landscape. Storage is cheap; failed experiments aren't worthless data.

**4. Use the cheapest valid evaluator, not the most accurate one.**
If 5 epochs of training rank candidates similarly to 100 epochs, use 5. Early stopping, low-fidelity proxies, and surrogate models let you evaluate 10-100x more candidates. The loop's power comes from iteration count as much as evaluation precision.

**5. Make the generation strategy aware of the archive, not just the best candidate.**
Generators that only mutate the single best candidate get trapped. Generators that sample from the full archive (or the Pareto front) maintain breadth. Tournament selection — picking a random subset of the archive and mutating the best within it — is a simple, effective default.

**6. Set an explicit compute budget before starting.**
Evolutionary loops have no natural stopping point. Without a budget, they expand to fill available resources. Decide in advance: N evaluations, or T wall-clock hours, or $X. Then design the loop to make best use of that budget.

**7. Validate winners outside the loop.**
The best candidate according to your evaluation function might be overfitting to evaluation noise or exploiting a quirk in your metric. Always re-evaluate your top candidates with a held-out evaluation (more trials, different data split, higher fidelity) before promoting them to production.

**8. Anneal selection pressure — permissive early, strict late.**
Hard selection from the start kills diversity. Permissive selection forever fills the archive with noise. A schedule that starts loose and tightens gives exploration its best shot before exploiting what's been found.

## 6. NON-TECHNICAL TRANSLATION

Imagine you're running a bakery and you want to find the perfect chocolate chip cookie recipe. You have thousands of possible combinations of flour, sugar, butter, chocolate, baking time, and temperature.

Here's the brute force approach: try every possible combination. At one batch per hour, that'll take roughly forever.

Here's the keep-or-discard approach. You bake a batch with a random recipe. Taste it. If it's better than what you've made before, write down that recipe on your "good recipes" card. If not, throw the recipe in the recycling.

Next batch: take one of your good recipes, change one thing (a little more butter, five degrees hotter), and bake it. Taste. Keep or discard.

After a few hundred batches, your "good recipes" collection converges on some genuinely excellent cookies. Not because you planned the perfect recipe from the start, but because you systematically kept what worked and threw away what didn't, while making small changes to explore the neighborhood of success.

Now, the subtle parts. Early on, you should be generous about keeping recipes — even a mediocre cookie teaches you something about what the ingredients do. But after batch 200, you should be pickier. You've mapped the terrain; now you're refining.

You'd also want to keep trying different *kinds* of cookies, not just optimizing one style. Maybe your crispy-thin recipe and your chewy-thick recipe are both excellent for different occasions. That's the diversity principle — don't just converge on one answer if the world rewards variety.

And here's the key insight: you don't need to understand *why* more butter makes a better cookie. The loop finds it empirically. Understanding helps you generate better guesses, but the keep-or-discard mechanism works even in the face of total ignorance about the underlying mechanics. This is both the power and the limitation — you'll find something good, but you might not understand why it's good.

## 7. CONNECTIONS

In **Lesson 5** (feedback loops in autonomous systems), we discussed how systems use output signals to adjust their behavior. The keep-or-discard loop is a specific, formalized instance of that general concept — the evaluation signal feeds back to influence generation. The difference is that here, the feedback is binary and discrete (keep/discard) rather than continuous (gradient).

In **Lesson 6** (search and retrieval), we explored how autonomous systems navigate information spaces. The keep-or-discard loop navigates a *solution* space, but the same principles apply: balancing breadth vs. depth, avoiding getting stuck, and using past results to guide future queries.

This lesson sets up **Lesson 9**, which will examine how autonomous systems handle **non-stationary objectives** — what happens when the fitness function itself changes over time. The keep-or-discard loop assumes a stable evaluation; when that assumption breaks, the entire archive can become stale, and the loop needs mechanisms to adapt.

Beyond autoresearch, this pattern appears everywhere. **Venture capital** is a keep-or-discard loop over startups — invest (keep) or pass (discard), with portfolio theory providing the selection pressure. **Scientific peer review** is a (noisy, slow) keep-or-discard loop over ideas. **Immune systems** run a massively parallel keep-or-discard loop over antibody variants, with antigen binding as the fitness function. The biological immune system is, in fact, one of the most sophisticated implementations of this pattern in existence — it handles non-stationary threats, maintains diversity, and operates with no central controller.

In software engineering, **CI/CD with automated testing** implements a simple version: code changes are generated (by developers), evaluated (by tests), and kept (merged) or discarded (rejected). The keep-or-discard loop in autoresearch just removes the human from the generation step.

## 8. DISCUSSION QUESTIONS

1. **When does removing human judgment from the keep-or-discard decision actually hurt?** Consider domains where the fitness function can't capture what "good" really means — aesthetic quality, ethical implications, long-term societal impact. How would you design a loop that incorporates human judgment without creating a bottleneck?

2. **The keep-or-discard loop optimizes for what's measurable. How do you handle Goodhart's Law** — the phenomenon where optimizing a metric causes it to stop being a good proxy for what you actually care about? Can you design selection mechanisms that are robust to metric gaming?

3. **Is there a fundamental difference between an autonomous keep-or-discard loop finding a novel mathematical result (like FunSearch) and a human mathematician doing the same thing?** Both are search processes. Both use heuristics to generate candidates. Does the speed/scale of the autonomous version make it qualitatively different, or just quantitatively faster?

4. **How should you allocate compute between exploration (diverse generation, broad search) and exploitation (refining known good solutions)?** The optimal ratio likely depends on the fitness landscape, but you don't know the landscape in advance. What adaptive strategies could work?

5. **Multi-agent keep-or-discard loops — where multiple autonomous systems run searches simultaneously and share results — are increasingly common. What coordination strategies prevent redundant work without creating a single point of failure?** How do you design a decentralized version of the island model?

## 9. HANDS-ON EXERCISE

**Build a keep-or-discard loop that evolves sorting algorithms.**

The goal: starting from random sequences of comparison-and-swap operations, evolve a program that correctly sorts a list of N integers.

**Step 1**: Define the representation. A candidate is a list of `(i, j)` pairs, where each pair means "compare positions i and j, and swap if out of order." A sorting network.

**Step 2**: Write the evaluator. Generate 100 random input lists. Run each through the candidate network. Score = fraction of lists correctly sorted. Bonus: penalize longer networks (fewer comparisons = better).

**Step 3**: Write the generator. Start with random networks of length 20. For mutation: add a random swap, remove a random swap, or change the indices of a random swap. For crossover: take the first half of one parent's swaps and the second half of another's.

**Step 4**: Implement three selection strategies and compare them:
- (a) Keep-best: always keep only the single best candidate.
- (b) Top-K: keep the top 10 candidates each generation.
- (c) Tournament: for each slot in the next generation, pick 3 random candidates and keep the best.

**Step 5**: Run each strategy for 500 generations with population size 50. Plot best fitness and population diversity over time. Answer: which strategy finds a correct sorting network fastest? Which finds the *shortest* correct sorting network?

**Bonus**: Add an island model with 4 islands using different mutation rates. Migrate the best candidate from each island to a random other island every 20 generations. Does this outperform a single population of 200?

This exercise forces you to confront every design decision discussed in this lesson: generation strategy, evaluation design, selection pressure, diversity maintenance, and termination.

## 10. KEY TAKEAWAYS

- The keep-or-discard loop is the fundamental unit of autonomous experimentation: generate, evaluate, select, repeat.

- Selection pressure must be calibrated — too strict kills diversity and traps the search in local optima; too loose fills the archive with noise and wastes compute.

- Evaluation quality matters more than generation cleverness; a perfect generator with a noisy evaluator produces garbage, but even a random generator with a precise evaluator makes slow, steady progress.

- Log discarded candidates, not just kept ones — failures define the fitness landscape as much as successes do.

- Diversity is not a luxury; it is the mechanism that prevents convergence to mediocrity, and it must be measured and maintained explicitly.

- The cheapest evaluation that preserves candidate ranking is the right evaluation — spend your budget on more iterations, not more precision per iteration.

- Every keep-or-discard loop needs a stopping criterion decided *before* it starts, because the loop itself has no natural inclination to stop.