# Lesson 5: Muon and Friends — Modern Optimizers and Why They Matter

## 1. OPENING HOOK

In late 2024, a small group of researchers shaved the training time of a GPT-2 class model down to under 4 minutes on a single node of 8 H100 GPUs. The architecture was roughly the same. The data was the same. The secret weapon was an optimizer almost nobody had heard of six months earlier: **Muon**.

Adam has been the default optimizer in deep learning since 2014. That's a decade of near-monopoly. Practitioners treat it like gravity — it's just *there*. But Adam was designed in a world of small models and modest compute budgets. The models we're training now are six orders of magnitude larger. The assumption that one optimizer should rule them all is starting to crack.

This lesson is about what's on the other side of that crack. Muon, SOAP, Shampoo, Lion, Schedule-Free methods — a new generation of optimizers is emerging, each attacking a different inefficiency in how we update neural network weights. Some of them are strange. Some of them are surprisingly simple. All of them challenge the idea that optimizer research is a solved problem.

## 2. CONCEPTUAL FOUNDATION

An optimizer's job sounds simple: take a gradient, use it to update the weights so the loss goes down. SGD does exactly that — multiply the gradient by a learning rate, subtract it from the weights. It works. It's also leaving performance on the table.

The problem is that gradients are noisy and the loss landscape is not uniform. Some directions in parameter space have steep curvature (the loss changes rapidly), others are nearly flat. A single learning rate can't handle both well. Too big and you oscillate in the steep directions. Too small and you crawl in the flat ones.

Adam's insight was to adapt the learning rate *per parameter* using running averages of the gradient (first moment) and its square (second moment). This approximates a diagonal preconditioner — it rescales each parameter's update by an estimate of how much that parameter's gradient typically varies. It's cheap, it's effective, and it handles the easy cases of non-uniform curvature well.

But diagonal is the key word. Adam treats each parameter independently. It can't capture correlations *between* parameters. In a weight matrix of shape (m, n), Adam sees m×n isolated scalars. It doesn't know that these scalars form a matrix, that the rows and columns have structure, that certain subspaces of the weight matrix matter more than others. This is a fundamental limitation, and it's exactly where the new optimizers attack.

The core idea behind optimizers like Muon, Shampoo, and SOAP is **preconditioning**: transforming the gradient before applying it so that the update accounts for the geometry of the parameter space. If you could perfectly precondition the gradient — using the full inverse Hessian, say — every step would be optimal. That's Newton's method, and it's wildly impractical for neural networks (the Hessian of a billion-parameter model is a billion-by-billion matrix). The game is to find preconditioners that capture *enough* of the geometry to matter while being cheap enough to compute.

## 3. DEEP DIVE

### The Adam Baseline

Before we appreciate the new optimizers, we need to be precise about what Adam actually does. For parameter θ with gradient g at step t:

```
m_t = β₁ · m_{t-1} + (1 - β₁) · g_t          # first moment (mean)
v_t = β₂ · v_{t-1} + (1 - β₂) · g_t²          # second moment (variance)
m̂_t = m_t / (1 - β₁ᵗ)                          # bias correction
v̂_t = v_t / (1 - β₂ᵗ)                          # bias correction
θ_t = θ_{t-1} - lr · m̂_t / (√v̂_t + ε)        # update
```

The division by √v̂ is the per-parameter scaling. If a parameter's gradients have high variance, its learning rate is reduced. If they're consistently small, it's amplified. This is elegant and powerful, but it's purely diagonal. The off-diagonal structure — how parameters relate to each other — is invisible.

For fully connected layers and attention projections, the parameters live in matrices. The gradient is also a matrix. Adam flattens it all.

### Shampoo: The Matrix-Aware Preconditioner

Shampoo (2018, Gupta et al.) was one of the first practical optimizers to say: "wait, these gradients are *matrices*, let's use that."

For a weight matrix W of shape (m, n) with gradient G, Shampoo maintains two preconditioner matrices:

```
L_t = β · L_{t-1} + (1 - β) · G_t · G_tᵀ      # shape (m, m) — left preconditioner
R_t = β · R_{t-1} + (1 - β) · G_tᵀ · G_t       # shape (n, n) — right preconditioner

update = L_t^{-1/4} · G_t · R_t^{-1/4}
```

This captures correlations along both the row and column dimensions of the gradient. The matrix powers (-1/4 for each side, which compose to -1/2 overall) play the same role as the √v in Adam's denominator — they normalize the update — but now they're doing it in a structured, matrix-aware way.

The catch: computing matrix fourth roots is expensive. Shampoo needs eigendecompositions or iterative methods, and the preconditioner matrices L and R can be large. For a layer with shape (4096, 4096), L is 4096×4096. That's 16 million entries just for one preconditioner of one layer.

Google made Shampoo work at scale by computing the expensive matrix operations asynchronously and infrequently (every, say, 100 steps), using the stale preconditioner for the steps in between. This works because the preconditioner changes slowly relative to the gradients.

### Muon: Orthogonalize, Don't Precondition

Muon (Jeremy Bernstein, 2024) takes a radically different approach. Instead of building up expensive preconditioner matrices, it asks: what if we just make the gradient update *orthogonal*?

The intuition: in high dimensions, a random matrix is nearly orthogonal already. If you take any matrix and project it onto the nearest orthogonal matrix (its Polar factor), you're essentially normalizing the update direction while preserving its structure. This is spectral normalization of the update, and it has deep connections to the natural gradient.

Muon's algorithm:

```python
# 1. Standard momentum (like SGD with momentum)
buf = momentum * buf + grad

# 2. Newton-Schulz orthogonalization (3-5 iterations)
X = buf
for _ in range(ns_steps):
    A = X @ X.T
    X = (15/8) * X - (10/8) * A @ X + (3/8) * A @ A @ X

# 3. Scale and update
update = X * scale
param -= lr * update
```

The Newton-Schulz iteration is the key. It's an iterative method for computing the polar decomposition of a matrix — it converges to the nearest orthogonal matrix. After 5 iterations, the approximation is extremely good.

Why does this work? Consider what orthogonalization does to the gradient:

1. It equalizes all singular values. Where Adam equalizes per-parameter scales, Muon equalizes *per-direction* scales in the full matrix SVD sense. This is a much stronger form of preconditioning.

2. It preserves the singular vectors — the *directions* of the gradient are untouched. Only the magnitudes are normalized.

3. It's cheap. The Newton-Schulz iteration is just matrix multiplications. No eigendecompositions, no matrix inversions, no storing large preconditioner matrices. On a GPU, matrix multiplications are exactly what the hardware is optimized for.

Here's a minimal implementation:

```python
import torch

class Muon(torch.optim.Optimizer):
    def __init__(self, params, lr=0.02, momentum=0.95, ns_steps=5):
        defaults = dict(lr=lr, momentum=momentum, ns_steps=ns_steps)
        super().__init__(params, defaults)

    @torch.no_grad()
    def step(self):
        for group in self.param_groups:
            lr = group['lr']
            momentum = group['momentum']
            ns_steps = group['ns_steps']

            for p in group['params']:
                if p.grad is None:
                    continue
                g = p.grad

                state = self.state[p]
                if len(state) == 0:
                    state['momentum_buffer'] = torch.zeros_like(g)

                buf = state['momentum_buffer']
                buf.mul_(momentum).add_(g)

                # Only apply NS orthogonalization to 2D+ params
                if g.ndim >= 2:
                    update = newton_schulz(buf, steps=ns_steps)
                else:
                    # Fall back to sign(momentum) for 1D params
                    update = buf.sign()

                p.add_(update, alpha=-lr)


def newton_schulz(M, steps=5):
    """Approximate polar decomposition via Newton-Schulz iteration."""
    # Reshape to 2D if needed
    orig_shape = M.shape
    if M.ndim > 2:
        M = M.flatten(1)

    a, b, c = (3.4445, -4.7750, 2.0315)  # Optimized coefficients
    X = M / (M.norm() + 1e-7)

    for _ in range(steps):
        A = X @ X.T
        X = a * X + b * A @ X + c * A @ A @ X

    if len(orig_shape) > 2:
        X = X.view(orig_shape)
    return X
```

A few things to notice:

**1D parameters get special treatment.** Biases, LayerNorm weights, and embedding vectors are 1D — there's no matrix structure to exploit. Muon falls back to sign-based updates for these (like LION), or you can hand them to a separate Adam instance.

**The Newton-Schulz coefficients matter.** The (3.4445, -4.7750, 2.0315) coefficients are optimized for faster convergence compared to the standard (15/8, -10/8, 3/8). This was one of those details that made a real difference in practice.

**The norm initialization** (`X = M / M.norm()`) is critical. Newton-Schulz iteration only converges if the spectral norm of the input is less than √3. Normalizing by the Frobenius norm ensures this.

### Muon's Killer App: The NanoGPT Speedrun

Muon gained fame through the [modded-NanoGPT](https://github.com/KellerJordan/modded-nanogpt) project, where a community of researchers competed to train GPT-2 (124M) to a target validation loss as fast as possible. The key results:

- **Baseline Adam**: ~12 minutes on 8× H100
- **With Muon** (plus other tricks): ~3.5 minutes on 8× H100

Muon wasn't the only ingredient — there were architectural tweaks, learning rate schedule tuning, data ordering tricks — but it was the single biggest contributor. The optimizer alone bought roughly a 1.5–2× speedup at iso-loss, meaning to reach the same loss value, Muon needed half the steps.

The crucial insight: Muon's advantage grows with model width. A 2D matrix with shape (d, d) has d² parameters but only 2d degrees of freedom in its singular vectors. As d grows, the gap between what Adam "sees" (d² independent scalars) and what Muon "sees" (the matrix structure) widens. This means Muon should get relatively *better* as models get larger — the opposite of what you'd expect from a more expensive optimizer.

### SOAP: Shampoo + Adam = Practical Matrix Preconditioning

SOAP (Vyas et al., 2024) asks: can we get Shampoo-like preconditioning without the cost? The answer is surprisingly clean.

SOAP maintains the same L and R preconditioner matrices as Shampoo, but instead of computing expensive matrix roots, it works in the *eigenbasis* of these preconditioners:

```
# Periodically (every k steps):
#   Eigendecompose L and R
#   Q_L, Λ_L = eig(L)
#   Q_R, Λ_R = eig(R)

# Every step:
# Rotate gradient into eigenbasis
G_rotated = Q_Lᵀ @ G @ Q_R

# Apply Adam in the rotated space
# (Adam's diagonal scaling now aligns with the principal axes)

# Rotate back
update = Q_L @ adam_update @ Q_Rᵀ
```

The elegance: by rotating into the eigenbasis of the preconditioners, the off-diagonal structure is handled by the rotation, and Adam's per-element scaling handles the eigenvalue magnitudes. You get the benefit of full matrix preconditioning with the cost of Adam plus occasional eigendecompositions.

In practice, SOAP matches Shampoo's convergence while being simpler to implement and cheaper per step. The eigendecomposition only happens every 100-1000 steps, amortizing its cost.

### Lion: The Learned Optimizer

Lion (Chen et al., 2023, Google Brain) came from a completely different direction. Instead of deriving an optimizer from mathematical principles, they *searched* for one using evolutionary program search.

The result is absurdly simple:

```python
def lion_update(param, grad, m, lr, beta1=0.9, beta2=0.99, wd=0.0):
    # Interpolate to get update direction
    update = beta1 * m + (1 - beta1) * grad

    # Apply weight decay
    param -= lr * (update.sign() + wd * param)

    # Update momentum
    m = beta2 * m + (1 - beta2) * grad

    return param, m
```

That's it. The update is the *sign* of a momentum-interpolated gradient. No second moment. No square roots. No epsilon. Just a sign function.

Lion uses about 50% less memory than Adam (no v buffer needed) and the sign function naturally regularizes — every parameter gets an update of exactly ±lr, regardless of gradient magnitude. This is aggressive but effective, especially for large models where the memory savings from dropping the second moment buffer are substantial.

The catch: Lion is more sensitive to learning rate and weight decay tuning than Adam. The optimal hyperparameters differ significantly from Adam's defaults. When people report that Lion "doesn't work," it's usually because they used Adam's hyperparameters.

### Schedule-Free Optimization

Schedule-Free methods (Defazio et al., 2024, Meta) attack a different problem entirely. Traditional training uses a learning rate schedule — warmup, then cosine decay or linear decay to zero. The schedule is a hyperparameter you need to tune, and it implicitly sets the training duration (since the schedule decays to zero at a specific step).

Schedule-Free Adam wraps the standard Adam update with an interpolation trick:

```python
# At each step:
z = adam_step(z, grad)                    # Fast sequence (standard Adam)
x = (1 - 1/t) * x_prev + (1/t) * z      # Slow sequence (Polyak average)
y = (1 + momentum) * x - momentum * x_prev  # Evaluation point
```

The model trains on y (the "look-ahead" point) and the actual parameter value x converges to the optimal solution without any schedule. You can stop training at any point and the current x is (approximately) as good as if you'd tuned a cosine schedule to end at exactly that step.

This is genuinely useful. It removes one of the most annoying hyperparameters in deep learning and makes training more robust to early stopping.

### The Practical Landscape: What to Actually Use

Here's the honest summary as of early 2026:

| Optimizer | Memory | Per-step cost | Sweet spot | Maturity |
|-----------|--------|---------------|------------|----------|
| AdamW | 2× params | Low | Safe default everywhere | Battle-tested |
| Muon | 1× params | Medium (matmuls) | Wide matrix-heavy models | Growing |
| SOAP | 2× params + eigenvecs | Medium | Large transformers | Research |
| Lion | 1× params | Very low | Memory-constrained training | Moderate |
| Shampoo | 2× params + precond | High | When you can afford it | Production (Google) |
| Schedule-Free | Same as base | Same as base | Unknown training length | Promising |

Muon is seeing the most momentum (pun intended) in the research community. Its advantages are clean, its implementation is simple, and its scaling properties are theoretically attractive. But it has limitations:

- It only helps matrix-shaped parameters. Embedding layers, biases, and normalization parameters need a separate optimizer.
- The interaction between Muon and learning rate warmup is still being understood.
- Large-scale (100B+) validation is still emerging.

## 4. DESIGN PATTERNS CATALOG

### Pattern: Hybrid Optimizer Assignment

**Where it applies**: Any model with mixed parameter shapes (which is every transformer).

**How it works**: Assign different optimizers to different parameter groups based on tensor dimensionality and role:

```python
muon_params = []
adam_params = []

for name, p in model.named_parameters():
    if p.ndim >= 2 and 'embed' not in name:
        muon_params.append(p)
    else:
        adam_params.append(p)

optimizer = HybridOptimizer([
    {'params': muon_params, 'optimizer': 'muon', 'lr': 0.02},
    {'params': adam_params, 'optimizer': 'adamw', 'lr': 3e-4},
])
```

**Why it works**: Different parameter shapes have different optimal update strategies. Forcing a single optimizer on all parameters is a compromise.

**When NOT to use it**: When simplicity matters more than performance — debugging two optimizers simultaneously is harder than one.

### Pattern: Stale Preconditioner Updates

**Where it applies**: Any optimizer with expensive preconditioning (Shampoo, SOAP).

**How it works**: Compute the expensive preconditioner update every N steps (100–1000), use the stale preconditioner for intermediate steps.

**Why it works**: Preconditioners are second-order statistics that change slowly relative to the gradients. A 100-step-old preconditioner is still far better than no preconditioner.

**When NOT to use it**: In extremely non-stationary settings (curriculum learning transitions, sudden distribution shifts) where the preconditioner can become dangerously stale.

### Pattern: Gradient Normalization as Implicit Preconditioning

**Where it applies**: Muon's Newton-Schulz approach, but also techniques like gradient clipping and unit-wise normalization.

**How it works**: Instead of building an explicit preconditioner matrix, transform the gradient to have desirable spectral properties (e.g., all singular values equal to 1).

**Why it works**: It captures the most important aspect of preconditioning — equalizing the update across directions — without the storage and computation overhead of maintaining preconditioner matrices.

**When NOT to use it**: When you need the preconditioner to capture *which* directions matter more, not just equalize them. Orthogonalization throws away magnitude information that sometimes matters.

### Pattern: Optimizer-Architecture Co-Design

**Where it applies**: Cutting-edge training pipelines (modded-NanoGPT is the poster child).

**How it works**: Choose architectural decisions (normalization placement, activation functions, initialization) to synergize with the optimizer. For example, Muon works particularly well with architectures that avoid LayerNorm before attention (since Muon's orthogonalization already normalizes the update scale).

**Why it works**: The optimizer and architecture aren't independent — they interact through the loss landscape geometry. Co-designing them unlocks compound gains.

**When NOT to use it**: When you need a well-understood, reproducible baseline. Co-designed systems are harder to ablate and debug.

### Pattern: Learning Rate Transfer

**Where it applies**: Moving between model sizes during hyperparameter search.

**How it works**: Use scaling rules (like µP — maximal update parametrization) to transfer optimal learning rates from small proxy models to large target models.

**Why it works**: With the right parametrization, the optimal learning rate remains constant across model widths. Muon's per-direction normalization aligns naturally with µP-style scaling.

**When NOT to use it**: When your small proxy and large target differ in more than just width (different depth, different architecture, different data distribution).

## 5. BEST PRACTICES DERIVED

**1. Default to AdamW until you have a reason not to.**
AdamW's hyperparameters are well-understood, its failure modes are documented, and nearly every training recipe published assumes it. Switch optimizers when you've identified a specific bottleneck (memory, convergence speed, step efficiency) that a different optimizer addresses.

**2. When trying Muon, use separate optimizer groups for 1D and 2D parameters.**
This is non-negotiable. Muon on biases and LayerNorm scales will produce garbage. The standard pattern is Muon for weight matrices, AdamW for everything else. Get the parameter group assignment right before tuning anything else.

**3. Don't transfer Adam hyperparameters to a new optimizer.**
Lion's optimal learning rate is 3–10× smaller than Adam's. Muon's optimal learning rate is often 5–10× larger. Schedule-Free methods don't use schedules. Treating a new optimizer like a drop-in replacement for Adam with the same hyperparameters is the #1 reason people conclude "optimizer X doesn't work."

**4. Measure wall-clock time, not just steps-to-convergence.**
An optimizer that converges in 30% fewer steps but takes 2× longer per step is a net loss. Muon's Newton-Schulz iterations are cheap on modern GPUs (they're just matmuls), but SOAP's periodic eigendecompositions and Shampoo's matrix roots can dominate runtime if not carefully amortized.

**5. Monitor gradient statistics, not just loss.**
When debugging optimizer behavior, look at the distribution of update norms across layers, the ratio of update norm to parameter norm, and the effective learning rate per layer. These diagnostics reveal problems long before the loss curve does.

**6. Weight decay interacts differently with each optimizer.**
In AdamW, weight decay is decoupled from the gradient update. In Lion, the sign function means weight decay dominates for parameters with small gradients. In Muon, weight decay operates on the un-orthogonalized parameters while the update is orthogonalized. These interactions affect optimal weight decay values significantly.

**7. Warmup requirements vary.**
Adam is relatively robust to warmup length. Muon can be more sensitive — the orthogonalization amplifies noisy early gradients. Start with a longer warmup than you'd use for Adam and tune down.

**8. Test optimizer changes at your actual target scale.**
Optimizer advantages are often scale-dependent. Muon's advantage grows with width. Shampoo's overhead shrinks relative to gradient computation as batch size increases. A result at 125M parameters may not hold at 7B.

## 6. NON-TECHNICAL TRANSLATION

Imagine you're hiking down a foggy mountain. You can't see the bottom — you can only feel the slope beneath your feet and take a step.

**SGD** is like taking a step directly downhill. Simple, but if the slope is steep in one direction and gentle in another, you'll zigzag wildly along the steep direction while barely making progress in the gentle one. Picture a narrow valley — you'd bounce between the walls instead of walking along the bottom.

**Adam** is like wearing special boots that automatically adjust your stride. In steep directions, the boots shorten your steps so you don't zigzag. In gentle directions, they lengthen your steps so you make progress. Each boot adjusts independently. The problem? Your left foot doesn't know what your right foot is doing. The boots can't coordinate.

**Muon** takes a different approach entirely. Before each step, it looks at the gradient of the terrain — the full picture of which direction is downhill — and *reshapes* it. It says: "I don't care how steep each direction is. I'm going to make one clean, balanced step that moves equally in all the important directions." It's like having a compass that always points toward the optimal direction, regardless of the terrain's quirks.

The technical term is **orthogonalization** — making the step equally scaled across all directions. In the mountain analogy, it's the difference between stumbling downhill (SGD), walking carefully with adjustable boots (Adam), and striding confidently with a direction-normalizing compass (Muon).

The reason this matters more as the mountain gets bigger (as models get wider) is that a bigger mountain has more directions to get lost in. Adam's per-boot adjustment helps, but it can't handle the explosion of possible zigzag patterns. Muon's all-directions-at-once approach handles the complexity naturally.

## 7. CONNECTIONS

**From Lesson 4 (Scaling Laws and Compute-Optimal Training):** Scaling laws tell you how much compute to spend. Optimizer choice determines how efficiently you spend it. A better optimizer doesn't change the scaling exponent — it shifts the curve. If Muon is 1.5× more step-efficient than Adam, you effectively get 50% more compute for free. This directly impacts where the compute-optimal frontier sits for your budget.

**Looking ahead:** The optimizer isn't independent of the training recipe. Future lessons on learning rate schedules, batch size scaling, and distributed training all interact with optimizer choice. Schedule-Free methods are particularly relevant to the batch size scaling discussion, since eliminating the schedule removes one variable from the already-complex batch size / learning rate / schedule triangle.

**Cross-domain connections:** The idea of preconditioning gradients shows up far beyond deep learning. In numerical optimization, preconditioned conjugate gradient methods accelerated scientific computing decades ago. In control theory, Kalman filters are essentially optimal online preconditioners for state estimation. Muon's orthogonalization has connections to Riemannian optimization on the Stiefel manifold — the space of orthogonal matrices — which appears in signal processing and quantum computing.

**The meta-pattern:** The evolution from SGD → Adam → Muon mirrors a broader trend in ML systems: start with the simplest thing that works, identify structural assumptions (here: "parameters are matrices, not bags of scalars"), and exploit that structure. This same arc plays out in architectures (MLP → CNN → Transformer), in data processing (flat files → structured pipelines), and in distributed systems (data parallel → tensor parallel → pipeline parallel).

## 8. DISCUSSION QUESTIONS

1. **Muon's orthogonalization throws away gradient magnitude information — the update for every direction has equal scale. Under what training conditions would this loss of information actually *hurt* convergence, and how would you detect it?**

2. **Lion was discovered by automated search, not derived from first principles. Does this make it more or less trustworthy for production training? What would change your answer?**

3. **If Muon's advantage grows with model width, what does this imply for the future of optimizer research as models continue to scale? Will Adam eventually be "wrong" for large enough models, or is there a ceiling to structure-aware optimization?**

4. **Schedule-Free methods remove the learning rate schedule hyperparameter. But practitioners have spent years developing intuition about cosine decay, warmup, and cycle lengths. What's lost when we automate away a tuning knob that experts understood deeply?**

5. **The modded-NanoGPT speedrun combined optimizer changes with architecture changes, data ordering tricks, and system-level optimizations. How should we attribute the improvement to each component? Does it matter if we can't cleanly separate them?**

## 9. HANDS-ON EXERCISE

**Build an optimizer comparison harness and measure the gap yourself.**

1. **Setup**: Install PyTorch and grab a simple language model. The [nanoGPT](https://github.com/karpathy/nanoGPT) repo is ideal. Use the Shakespeare character-level dataset — it's small enough to iterate fast.

2. **Implement Muon**: Using the Newton-Schulz implementation from the lesson, create a `Muon` optimizer class. Make it handle only 2D parameters. Write a wrapper that routes 2D params to Muon and 1D params to AdamW.

3. **Run three experiments** with identical architecture, data, and training steps:
   - (a) AdamW with default hyperparameters (lr=3e-4, β1=0.9, β2=0.999)
   - (b) AdamW with tuned hyperparameters (try lr=1e-3 with cosine schedule)
   - (c) Muon (lr=0.02, momentum=0.95) + AdamW for 1D params (lr=3e-4)

4. **Log and compare**: Track validation loss per step, validation loss per wall-clock second, and GPU memory usage. Plot all three on the same axes.

5. **Vary the width**: Run the same comparison at model widths of 128, 256, 512, and 768. Does the gap between Adam and Muon grow with width, as the theory predicts?

6. **Bonus**: Implement the sign-based Lion update and add it as a fourth comparison. Does it sit between Adam and Muon, or does it behave differently?

**What to look for**: The step-efficiency gap should be visible early (within the first few hundred steps). The wall-clock comparison may tell a different story depending on your GPU — Muon's matrix multiplications are cheap on A100/H100 but relatively more expensive on older hardware.

## 10. KEY TAKEAWAYS

- **Adam treats weight matrices as bags of independent scalars, ignoring the matrix structure that modern optimizers exploit.** This is the fundamental limitation that Muon, Shampoo, and SOAP address.

- **Muon orthogonalizes the gradient via Newton-Schulz iteration, equalizing update magnitudes across all singular value directions.** It's cheap (just matrix multiplications), memory-efficient (no second moment buffer), and its advantage grows with model width.

- **No single optimizer is best for all parameter shapes.** Hybrid optimizer assignment — Muon for matrices, AdamW for vectors and scalars — is now a standard pattern in efficient training.

- **Optimizer hyperparameters do not transfer between algorithms.** Lion, Muon, and Adam each have fundamentally different optimal learning rates and weight decay values. Always retune when switching.

- **Wall-clock time is the metric that matters, not steps-to-convergence.** A cheaper step at slight convergence cost can beat a more expensive step that converges faster.

- **Schedule-Free methods decouple optimizer behavior from training duration**, removing one of the most annoying hyperparameters in deep learning and enabling flexible stopping.

- **Optimizer research is not a solved problem.** The shift from scalar-aware (Adam) to structure-aware (Muon, SOAP) optimization is still in early innings, with significant gains likely remaining as we learn to exploit more of the geometry of neural network parameter spaces.