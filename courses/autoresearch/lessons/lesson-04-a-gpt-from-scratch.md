# Lesson 4: A GPT From Scratch — The Model Architecture in train.py

## 1. OPENING HOOK

Open `train.py` and count the lines it takes to define a GPT. Not a toy GPT. Not a "GPT-like" model. A real, trainable language model with rotary embeddings, sliding window attention, value residuals, and a custom optimizer — all in a single file, under 500 lines of model code.

This is what modern ML engineering looks like when you strip away the frameworks, the config files, the abstraction layers, and the enterprise boilerplate. One file. One GPU. One model that actually learns language. The architecture in `train.py` descends from the same lineage as GPT-2 and LLaMA, but it's been refined with techniques from 2024-2025 research: RMSNorm instead of LayerNorm, RoPE instead of learned positional embeddings, ReluSquared instead of GELU, and a hybrid optimizer called MuonAdamW that treats different parameter types as fundamentally different optimization problems.

If you've ever wondered what sits between "I read the Attention Is All You Need paper" and "I can train a language model from scratch" — this is the gap. This lesson closes it.

## 2. CONCEPTUAL FOUNDATION

A GPT is an autoregressive transformer. "Autoregressive" means it predicts the next token given all previous tokens. "Transformer" means it uses self-attention to let every token look at every other token (or in our case, a window of previous tokens). That's the whole idea. Everything else is engineering.

The architecture in `train.py` follows a pattern you'll see in every modern LLM:

**Embed → Normalize → Repeat(Attention + MLP) → Normalize → Unembed**

Tokens come in as integers. An embedding table converts them to vectors. Those vectors pass through a stack of identical blocks, each containing a self-attention layer and a feedforward network (MLP). After all blocks, the vectors get projected back to vocabulary-sized logits, and a softmax gives you a probability distribution over next tokens.

What makes *this* GPT interesting isn't the skeleton — it's the choices at every joint. Why RMS normalization instead of LayerNorm? Why does the attention use rotary embeddings? Why does half the model use sliding window attention while the other half attends to the full context? Why are there *two* sets of embeddings — one for token identity and another for values in attention? Each decision reflects a specific tradeoff between quality, speed, and memory, and understanding those tradeoffs is what separates someone who can *read* a model from someone who can *design* one.

The config is refreshingly small. `GPTConfig` at `train.py:34` has just eight fields: sequence length, vocabulary size, layer count, head counts, embedding dimension, and a window pattern string. From these eight numbers, the entire model is determined. No hidden config files, no inheritance chains, no "see also config_base.yaml." Eight numbers, one model.

## 3. DEEP DIVE

### The Config: Eight Numbers That Define Everything

```python
@dataclass
class GPTConfig:
    sequence_len: int = 2048
    vocab_size: int = 32768
    n_layer: int = 12
    n_head: int = 6
    n_kv_head: int = 6
    n_embd: int = 768
    window_pattern: str = "SSSL"
```

The defaults here are a 12-layer, 768-dimension model — roughly GPT-2 small territory. But the actual training run overrides these via `build_model_config()` at `train.py:322`, which computes the model dimension from `DEPTH * ASPECT_RATIO`. With `DEPTH=8` and `ASPECT_RATIO=64`, you get a 512-dimensional model with 4 heads, each of dimension 128.

Notice `n_kv_head`. This is set equal to `n_head` here (no grouped-query attention), but the architecture supports it. GQA lets you use fewer key-value heads than query heads, reducing KV-cache memory during inference. The code is ready for it even though this training run doesn't use it.

The `window_pattern` string — `"SSSL"` — is a compact encoding for which layers use sliding window attention and which attend to the full sequence. We'll get to why this matters.

### Normalization: RMSNorm in Two Lines

```python
def norm(x):
    return F.rms_norm(x, (x.size(-1),))
```

That's it. No learnable parameters, no bias, no epsilon tuning. RMSNorm divides each vector by the root mean square of its elements. Unlike LayerNorm, it doesn't subtract the mean first and doesn't have learnable scale/shift parameters.

Why skip the learnable parameters? Because they add parameters without meaningfully improving quality at this scale, and the bare `F.rms_norm` call fuses into a single kernel. Fewer parameters, faster execution, same result.

This function gets called *everywhere* — before attention, before the MLP, on queries and keys inside attention, on the initial embedding, and on the final output. Pre-norm architecture (normalize before each sublayer rather than after) is standard in modern LLMs because it makes training more stable.

### Rotary Position Embeddings (RoPE)

The model needs to know token positions — without position information, attention treats "the cat sat" identically to "sat the cat." RoPE encodes position by *rotating* query and key vectors in 2D subspaces:

```python
def apply_rotary_emb(x, cos, sin):
    assert x.ndim == 4
    d = x.shape[3] // 2
    x1, x2 = x[..., :d], x[..., d:]
    y1 = x1 * cos + x2 * sin
    y2 = x1 * (-sin) + x2 * cos
    return torch.cat([y1, y2], 3)
```

Split each head's vector into pairs. Rotate each pair by an angle that depends on position. The rotation frequency varies across pairs — low-index pairs rotate slowly (capturing long-range position), high-index pairs rotate fast (capturing local position).

The precomputation at `train.py:158` sets this up:

```python
def _precompute_rotary_embeddings(self, seq_len, head_dim, base=10000, device=None):
    channel_range = torch.arange(0, head_dim, 2, dtype=torch.float32, device=device)
    inv_freq = 1.0 / (base ** (channel_range / head_dim))
    t = torch.arange(seq_len, dtype=torch.float32, device=device)
    freqs = torch.outer(t, inv_freq)
    cos, sin = freqs.cos(), freqs.sin()
```

The `base=10000` controls the wavelength spectrum. Position 0 and position 1 differ by a small rotation; position 0 and position 1000 differ by a large one. The attention dot product between two rotated vectors depends only on their *relative* position, not their absolute positions — this is the key property of RoPE.

Note the curious `self.rotary_seq_len = config.sequence_len * 10`. The model precomputes rotary embeddings for 10x the training sequence length. This means you can do inference at longer contexts than you trained on, since the rotary buffers already exist. It's cheap insurance — these buffers are small.

### CausalSelfAttention: Where the Magic Happens

```python
class CausalSelfAttention(nn.Module):
    def __init__(self, config, layer_idx):
        super().__init__()
        self.c_q = nn.Linear(self.n_embd, self.n_head * self.head_dim, bias=False)
        self.c_k = nn.Linear(self.n_embd, self.n_kv_head * self.head_dim, bias=False)
        self.c_v = nn.Linear(self.n_embd, self.n_kv_head * self.head_dim, bias=False)
        self.c_proj = nn.Linear(self.n_embd, self.n_embd, bias=False)
```

Four linear projections, no biases. Queries, keys, and values are projected separately (no fused QKV matrix), which allows different head counts for Q vs KV when using GQA.

The forward pass at `train.py:76` reshapes into multi-head format, applies RoPE, normalizes Q and K (QK-norm, another modern trick for training stability), then calls Flash Attention 3:

```python
q, k = apply_rotary_emb(q, cos, sin), apply_rotary_emb(k, cos, sin)
q, k = norm(q), norm(k)
y = fa3.flash_attn_func(q, k, v, causal=True, window_size=window_size)
```

QK-norm (normalizing queries and keys before the dot product) prevents attention logits from growing unboundedly as training progresses. Without it, you'd need careful learning rate tuning to avoid attention entropy collapse.

The `window_size` parameter is where sliding window attention enters. When `window_size` is set to half the sequence length, each token can only attend to the most recent `seq_len/2` tokens. This cuts attention's quadratic cost roughly in half for those layers, while the "L" (long) layers still see the full context.

### Value Embeddings: The ResFormer Trick

This is one of the more unusual features. Alongside the standard token embedding (`wte`), the model maintains separate *value embeddings* for alternating layers:

```python
def has_ve(layer_idx, n_layer):
    """Returns True if layer should have Value Embedding (alternating, last always included)."""
    return layer_idx % 2 == (n_layer - 1) % 2
```

In the attention forward pass:

```python
if ve is not None:
    ve = ve.view(B, T, self.n_kv_head, self.head_dim)
    gate = 2 * torch.sigmoid(self.ve_gate(x[..., :self.ve_gate_channels]))
    v = v + gate.unsqueeze(-1) * ve
```

This is the Value Residual idea from the ResFormer paper. The value embeddings provide a direct pathway from the input tokens to the attention values, bypassing the learned transformations. The gating mechanism (`ve_gate`) is a small linear layer that produces per-head scalar gates from the first 32 channels of the input.

The gate initialization is clever: `ve_gate` weights start at zero, so `sigmoid(0) = 0.5`, scaled by 2 gives 1.0 — a neutral starting point. The model starts by adding the full value embedding, then learns to modulate it per-head and per-position.

Why bother? Value embeddings help with gradient flow in deeper models. They provide a residual connection that bypasses the attention computation entirely — the token's identity can flow directly into the value stream without being filtered through the attention pattern.

### The MLP: ReluSquared

```python
class MLP(nn.Module):
    def __init__(self, config):
        self.c_fc = nn.Linear(config.n_embd, 4 * config.n_embd, bias=False)
        self.c_proj = nn.Linear(4 * config.n_embd, config.n_embd, bias=False)

    def forward(self, x):
        x = self.c_fc(x)
        x = F.relu(x).square()
        x = self.c_proj(x)
        return x
```

The feedforward network expands to 4x the model dimension, applies an activation, then projects back down. The activation is `relu(x)²` — ReluSquared. This is spikier than GELU (the original GPT choice) and promotes sparser activations. Squaring after ReLU amplifies large activations and suppresses small ones, which empirically improves quality at this model scale.

No bias terms anywhere. Modern LLMs have converged on bias-free architectures because biases add parameters without proportional benefit, and they complicate certain optimizations.

### The Block and the Residual Stream

```python
class Block(nn.Module):
    def forward(self, x, ve, cos_sin, window_size):
        x = x + self.attn(norm(x), ve, cos_sin, window_size)
        x = x + self.mlp(norm(x))
        return x
```

Classic pre-norm residual block. Normalize, transform, add back. The residual connection (`x + ...`) is what makes deep transformers trainable — gradients can flow directly through the addition without being attenuated by the transformation.

### The GPT Forward Pass: Residual Lambdas and Softcapping

The full forward pass at `train.py:214` reveals two more tricks:

```python
def forward(self, idx, targets=None, reduction='mean'):
    x = self.transformer.wte(idx)
    x = norm(x)
    x0 = x
    for i, block in enumerate(self.transformer.h):
        x = self.resid_lambdas[i] * x + self.x0_lambdas[i] * x0
        ve = self.value_embeds[str(i)](idx) if str(i) in self.value_embeds else None
        x = block(x, ve, cos_sin, self.window_sizes[i])
    x = norm(x)
    softcap = 15
    logits = self.lm_head(x)
    logits = logits.float()
    logits = softcap * torch.tanh(logits / softcap)
```

**Residual lambdas** (`resid_lambdas` and `x0_lambdas`): Before each block, the residual stream is remixed. `resid_lambdas[i]` scales the running hidden state, while `x0_lambdas[i]` mixes in a fraction of the *original* embedding `x0`. This is another gradient highway — later layers can directly access the initial representation without it being washed out by intermediate transformations. `resid_lambdas` starts at 1.0 and `x0_lambdas` starts at 0.1, so the initial behavior is mostly standard residual with a small shortcut to the input.

**Logit softcapping**: `softcap * tanh(logits / softcap)` with `softcap=15` compresses logits into the range [-15, 15]. This prevents any single token from receiving an astronomically high logit, which stabilizes training and prevents the model from becoming overconfident. Gemma 2 introduced this technique. Values near zero pass through nearly unchanged (tanh is approximately linear near zero), but extreme values get squashed.

### Weight Initialization: Not Random

The `init_weights()` method at `train.py:127` is surprisingly specific:

```python
s = 3**0.5 * n_embd**-0.5
for block in self.transformer.h:
    torch.nn.init.uniform_(block.attn.c_q.weight, -s, s)
    torch.nn.init.uniform_(block.attn.c_k.weight, -s, s)
    torch.nn.init.uniform_(block.attn.c_v.weight, -s, s)
    torch.nn.init.zeros_(block.attn.c_proj.weight)
    torch.nn.init.uniform_(block.mlp.c_fc.weight, -s, s)
    torch.nn.init.zeros_(block.mlp.c_proj.weight)
```

Input projections (Q, K, V, fc) get uniform initialization scaled by `√3 / √n_embd`. Output projections (`c_proj` in both attention and MLP) are initialized to *zero*. This means at initialization, every block is a no-op: the residual stream passes through unchanged. The model starts as an identity function and gradually learns to transform. This is a well-known trick (sometimes called "zero init residual") that dramatically improves early training stability.

The embedding gets a normal distribution with std=1.0 (unusually large), while the unembedding head gets std=0.001 (very small). This asymmetry makes sense: the embedding needs to spread tokens apart in space immediately, while the unembedding should start near-uniform across the vocabulary and let training sharpen the distribution.

### The Window Pattern: Mixing Local and Global Attention

```python
def _compute_window_sizes(self, config):
    pattern = config.window_pattern.upper()
    char_to_window = {"L": (long_window, 0), "S": (short_window, 0)}
    window_sizes = []
    for layer_idx in range(config.n_layer):
        char = pattern[layer_idx % len(pattern)]
        window_sizes.append(char_to_window[char])
    window_sizes[-1] = (long_window, 0)
```

`"SSSL"` means: three layers of half-context sliding window, one layer of full context, repeating. The last layer is always forced to full context regardless of the pattern.

This is a compute-quality tradeoff. Sliding window layers are cheaper (roughly half the FLOPs for attention) but can only capture local patterns. Full-context layers are expensive but can capture long-range dependencies. By interleaving them, you get most of the quality of full attention at a fraction of the cost. The Mistral models popularized this approach.

### The Optimizer: MuonAdamW

The optimizer at `train.py:240` is a hybrid that treats different parameter shapes differently:

- **2D matrix parameters** (attention projections, MLP weights) use **Muon** — a momentum-based optimizer with Newton-Schulz orthogonalization
- **Everything else** (embeddings, scalars, the unembedding head) uses **AdamW**

The `setup_optimizer` method at `train.py:196` creates separate parameter groups with different learning rates:

| Parameter Type | Optimizer | Base LR |
|---|---|---|
| Unembedding (lm_head) | AdamW | 0.004 |
| Token embeddings (wte) | AdamW | 0.6 |
| Value embeddings | AdamW | 0.6 |
| Residual lambdas | AdamW | 0.005 |
| x0 lambdas | AdamW | 0.5 |
| Matrix parameters | Muon | 0.04 |

The learning rates span two orders of magnitude. This isn't arbitrary — each parameter type has different loss landscape geometry. Embeddings can tolerate high learning rates because they're essentially lookup tables with sparse gradients. The unembedding head needs a low LR because it directly determines the output distribution. Muon's orthogonalization step means matrix LRs don't directly compare to Adam LRs.

All learning rates are additionally scaled by `(model_dim / 768)^{-0.5}` — a muP-inspired correction that keeps the effective learning rate consistent across model sizes. Tune at 768, scale to anything.

### Muon: The Newton-Schulz Optimizer

The Muon step (`muon_step_fused` at `train.py:256`) is the most exotic piece:

1. **Nesterov momentum**: Standard momentum with look-ahead
2. **Newton-Schulz orthogonalization** ("Polar Express"): Iteratively projects the gradient matrix toward the nearest orthogonal matrix using polynomial coefficients. This is an approximation to the matrix sign function — it finds the direction of steepest descent in the space of orthogonal matrices
3. **NorMuon variance reduction**: Normalizes the update using a running estimate of per-row (or per-column) variance, similar to how Adam normalizes by per-element variance
4. **Cautious weight decay**: Only decays parameters where the decay direction *agrees* with the gradient direction (`mask = (g * stacked_params) >= 0`)

The Newton-Schulz iteration uses precomputed polynomial coefficients (`polar_express_coeffs`). Five iterations of this polynomial approximate the polar decomposition of the gradient matrix, extracting the rotation component. This is the core insight of Muon: for matrix parameters, the *direction* of the gradient (its orthogonal component) matters more than its magnitude.

## 4. DESIGN PATTERNS CATALOG

### Zero-Init Residual
**Where**: Output projections (`c_proj`) in attention and MLP blocks
**Why**: Makes each block a no-op at initialization, so the model starts as identity. Gradients flow cleanly through residual connections from step 1.
**When to use**: Any residual network where training stability matters.
**When NOT to use**: If you need blocks to produce diverse outputs immediately (rare).

### Heterogeneous Optimizer
**Where**: `setup_optimizer()` — different optimizers and LRs for different parameter types
**Why**: Embeddings, matrices, and scalars live on different loss surfaces. A single LR is always a compromise.
**When to use**: When you have structurally distinct parameter groups (embeddings vs. weight matrices vs. biases).
**When NOT to use**: Small models where the overhead of tuning multiple LR groups exceeds the benefit.

### Sliding Window Interleaving
**Where**: `window_pattern = "SSSL"` — alternating local and global attention layers
**Why**: Gets ~90% of full-attention quality at ~60% of the attention compute.
**When to use**: Models where sequence length makes full attention in every layer too expensive.
**When NOT to use**: Tasks that require every layer to have global context (rare in practice).

### Softcap Logits
**Where**: `forward()` — `softcap * tanh(logits / softcap)`
**Why**: Prevents overconfident predictions and logit explosion during training.
**When to use**: Any autoregressive LM training, especially at scale.
**When NOT to use**: If you need unbounded logit values for a downstream task (e.g., energy-based models).

### Value Residuals with Learned Gating
**Where**: `CausalSelfAttention.forward()` — gated value embedding addition
**Why**: Provides a direct gradient path from input to attention values, improving gradient flow in deep models.
**When to use**: Models with 8+ layers where gradient flow is a concern.
**When NOT to use**: Very shallow models (2-4 layers) where the added parameters aren't justified.

### Aspect Ratio Scaling
**Where**: `build_model_config()` — `model_dim = depth * ASPECT_RATIO`
**Why**: Ties width to depth so that scaling up always produces architecturally balanced models. One knob (depth) controls everything.
**When to use**: When you want a simple, principled way to scale model size.
**When NOT to use**: When you need independent control of depth and width (e.g., architecture search).

## 5. BEST PRACTICES DERIVED

**1. Initialize output projections to zero.**
The evidence: `c_proj` and `mlp.c_proj` are both zero-initialized. This makes every block a no-op at step 0, giving the model a clean starting point. Gradient flow through residuals is maximized. Apply this to any new residual architecture.

**2. Use separate learning rates for structurally distinct parameters.**
The evidence: Five different learning rates spanning 0.004 to 0.6, each tuned for its parameter type. A shared LR would underfit embeddings or destabilize the output head. When you add a new parameter type (like value embeddings), give it its own LR group.

**3. Scale learning rates with model dimension.**
The evidence: `(model_dim / 768)^{-0.5}` correction in `setup_optimizer()`. Tune hyperparameters at one size, scale to others. This is cheaper than grid-searching at every scale.

**4. Keep configuration minimal and computed.**
The evidence: 8 fields in `GPTConfig`, with model dimension, head count, and window sizes all *derived* from depth and aspect ratio. Fewer free parameters means fewer things to tune wrong.

**5. Prefer fused operations.**
The evidence: `F.rms_norm` instead of manual mean/variance computation, `@torch.compile` on optimizer steps, Flash Attention 3 for the attention kernel. Every unfused operation is leaving performance on the table.

**6. Normalize queries and keys.**
The evidence: `q, k = norm(q), norm(k)` before the attention dot product. This prevents attention logit growth and removes the need for careful temperature scaling.

**7. Start with standard architecture, deviate only with evidence.**
The evidence: The model is recognizably a GPT — embed, blocks, unembed. Every deviation (value embeddings, residual lambdas, ReluSquared) has a specific paper or empirical result behind it. No "creative" architecture changes without justification.

**8. Make the model meta-device constructible.**
The evidence: `with torch.device("meta"): model = GPT(config)` then `model.to_empty(device=device)`. This allocates the model's tensor metadata without allocating GPU memory, then moves to device. For large models, this avoids the CPU→GPU copy overhead.

## 6. NON-TECHNICAL TRANSLATION

Imagine you're building a committee of experts to predict what word comes next in a sentence.

The **embedding table** is a dictionary that converts each word into a unique fingerprint — a list of numbers that captures what the word "means" in a way the committee can work with.

The **attention mechanism** is a meeting where every word in the sentence gets to ask: "Which other words should I pay attention to?" Each word sends out a *question* ("I'm looking for words that..."), a *label* ("Here's what I am..."), and a *contribution* ("If you pick me, here's what I'll tell you"). Words whose questions match other words' labels pay more attention to those words' contributions. It's like speed-dating where compatible pairs exchange more information.

The **sliding window** means some meetings only invite the nearby words. If you're the 500th word, maybe you only talk to words 250-500 instead of all 500. This saves time and usually works fine — most useful context is recent.

The **MLP** is a solo thinking session after each meeting. Each word takes what it learned from the meeting and does private processing — combining ideas, making inferences, connecting patterns.

**Residual connections** are like keeping your original notes alongside the meeting notes. You never throw away what you came in with; you just add new information on top. This prevents the "telephone game" problem where the original meaning gets distorted through too many rounds of processing.

**Value embeddings** are like giving each expert a cheat sheet about each word. Even if the meeting goes sideways, the cheat sheet ensures the word's core identity isn't lost.

After all the meetings and thinking sessions, the committee votes on what word comes next. The **logit softcap** prevents any single committee member from screaming so loud they drown out everyone else — it's a volume limiter on confidence.

## 7. CONNECTIONS

**From Lesson 3** (data preparation): The `MAX_SEQ_LEN` and tokenizer vocabulary size from `prepare.py` directly parameterize the model. The model's `sequence_len` matches the data's sequence length. The `vocab_size` comes from the tokenizer. Data shapes the architecture.

**Looking ahead**: The training loop (next lesson) will use `model.estimate_flops()` to compute MFU (Model FLOPs Utilization) — how efficiently the hardware is being used. The optimizer's learning rate schedule will use `WARMUP_RATIO` and `WARMDOWN_RATIO` to ramp LRs up and down. Understanding what each parameter group *is* (from this lesson) is essential for understanding why the schedule treats them differently.

**Broader patterns**: The residual lambda mechanism (`resid_lambdas` + `x0_lambdas`) mirrors DenseNet's skip connections and highway networks' gating, adapted for transformers. The Muon optimizer's orthogonalization connects to the theory of optimization on matrix manifolds — a rich subfield of optimization theory. Softcapping appeared in Gemma 2 and has since become standard in open-weight LLMs.

**The meta-pattern**: Every architecture decision here is a response to a *specific failure mode* observed in training. Zero-init prevents gradient explosion. QK-norm prevents attention collapse. Softcapping prevents overconfidence. Value embeddings prevent representation washout. This is defensive architecture design — each component exists because something went wrong without it.

## 8. DISCUSSION QUESTIONS

1. The model uses `ReluSquared` as its activation function. GELU, SwiGLU, and GeGLU are all popular alternatives. What properties would you want in an activation function for a language model, and how would you design an experiment to compare them fairly?

2. Value embeddings add a separate embedding table per alternating layer, significantly increasing parameter count. Under what circumstances would this tradeoff *not* be worth it? How would you decide whether to include them in a new architecture?

3. The `window_pattern = "SSSL"` is hardcoded. If you could make the window pattern *adaptive* — choosing local vs. global attention dynamically based on the input — how would you implement that, and what failure modes would you worry about?

4. The Muon optimizer treats 2D matrices fundamentally differently from 1D vectors and embeddings. What is it about matrix parameters that makes orthogonalization-based optimization effective, and why would the same technique fail for embedding tables?

5. This model initializes all output projections to zero, making every block a no-op at step 0. What are the implications for the first few training steps? Could there be a better initialization that's "close to identity" but not exactly identity?

## 9. HANDS-ON EXERCISE

**Build a model config explorer.**

Write a Python script that takes a `depth` and `aspect_ratio` as inputs and prints:

1. The full `GPTConfig` (computed the same way `build_model_config` does)
2. Total parameter count, broken down by component (use the logic in `num_scaling_params`)
3. Which layers have value embeddings (using `has_ve`)
4. The window sizes for each layer (using `_compute_window_sizes`)
5. Estimated FLOPs per token

Run it for depths 4, 8, 12, 16, and 24 with aspect ratio 64. Plot (or just print in a table) how parameter count and FLOPs scale with depth. Is it linear? Quadratic? Why?

**Bonus**: Modify the script to also vary `window_pattern`. Compare `"SSSL"`, `"SL"`, `"SSSSSL"`, and `"L"` (all global). How much do FLOPs change? At what depth does the window pattern start making a meaningful difference?

## 10. KEY TAKEAWAYS

- A modern GPT is embed → normalize → repeat(attention + MLP) → normalize → unembed, with every deviation from vanilla justified by a specific training failure mode.

- Initialization determines your first 1000 steps: zero-init output projections, scaled input projections, and asymmetric embedding/unembedding scales create a clean starting point.

- Different parameter types need different optimizers and learning rates — treating a 2D weight matrix the same as an embedding table leaves performance on the table.

- Sliding window attention (`"SSSL"` pattern) interleaves cheap local layers with expensive global layers, buying most of the quality at a fraction of the compute.

- Value embeddings with learned gating provide a residual connection that bypasses the attention computation, improving gradient flow in deeper models.

- Logit softcapping (`15 * tanh(x/15)`) prevents overconfident predictions by bounding logits, stabilizing late-stage training.

- The entire architecture is parameterized by eight config values, with dimensions, head counts, and window sizes computed rather than specified — making scaling a one-knob operation.