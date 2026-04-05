# Lesson 3: Bits-per-Byte — A Metric That Doesn't Lie

## 1. OPENING HOOK

You train two language models on the same data. Model A has a vocabulary of 8,192 tokens. Model B has 32,768. Both report a cross-entropy loss of 3.2. Which one is better?

You genuinely cannot tell. That 3.2 means completely different things depending on how many tokens each model uses to represent the same text. Model A chops "unbelievable" into five pieces; Model B handles it in two. A loss of 3.2 "per token" is 3.2 spread across five predictions in one case and two in the other. You're comparing apples to engine blocks.

This isn't a hypothetical problem. It's the reason the autoresearch codebase doesn't use cross-entropy loss for evaluation — even though cross-entropy is what the model actually optimizes during training. The evaluation metric is something more honest: **bits per byte**. It measures how many bits your model needs, on average, to predict each raw byte of text. Change your tokenizer, your vocab size, your BPE merge rules — BPB doesn't care. It sees through all of that to the only question that matters: how well does your model understand language?

## 2. CONCEPTUAL FOUNDATION

Language modeling is compression. A model that perfectly predicts the next token compresses the data to its information-theoretic minimum. A model that's surprised by every token can't compress at all. Every evaluation metric for language models is, at its core, measuring compression quality.

Cross-entropy loss — the standard training objective — measures this in **nats per token** (or bits per token if you use log base 2). The problem is that "per token" is an unstable unit of measurement. Tokens are artifacts of your tokenizer. A BPE tokenizer with 8K merges and one with 50K merges will slice the same sentence into different numbers of pieces. Comparing cross-entropy across these two setups is like comparing fuel efficiency where one car measures "miles per gallon" and the other measures "miles per half-gallon."

**Bits per byte** solves this by changing the denominator. Instead of asking "how surprised were you per token?", it asks "how surprised were you per byte of raw UTF-8 text?" Bytes are fixed. They don't depend on your tokenizer. One byte is always one byte, whether you're using GPT-4's tokenizer or one you trained from scratch on Klingon poetry.

The formula is straightforward: sum up the cross-entropy loss (in nats) for each token prediction, sum up the number of UTF-8 bytes those target tokens represent, then convert from nats to bits by dividing by ln(2). The result is a single number that tells you how many bits your model needs per byte of text. Lower is better. A perfect model approaches the true entropy of the language. A terrible model wastes bits on bad predictions.

This is why `prepare.py` in the autoresearch codebase goes through the trouble of precomputing a `token_bytes` lookup tensor. Every token in the vocabulary gets mapped to its UTF-8 byte length. Special tokens get a byte length of zero — they're synthetic, not part of the actual text, so they're excluded from both the numerator and denominator. This is a small detail that matters enormously for correctness.

## 3. DEEP DIVE

### The Evaluation Pipeline, Line by Line

The implementation lives in `prepare.py`'s `evaluate_bpb` function. It's marked with a comment: `DO NOT CHANGE — this is the fixed metric`. That's not a suggestion. In a research context where you're iterating on model architectures, having a metric that never changes is what lets you trust your comparisons.

```python
@torch.no_grad()
def evaluate_bpb(model, tokenizer, batch_size):
    token_bytes = get_token_bytes(device="cuda")
    val_loader = make_dataloader(tokenizer, batch_size, MAX_SEQ_LEN, "val")
    steps = EVAL_TOKENS // (batch_size * MAX_SEQ_LEN)
```

Three things happen before any computation. First, `token_bytes` is loaded — a precomputed tensor mapping every token ID to its UTF-8 byte length. Second, a validation dataloader is created using a **pinned** shard (`shard_06542`, the last one), which means every evaluation ever run on this codebase uses the exact same validation data. Third, the number of evaluation steps is fixed at `EVAL_TOKENS // (batch_size * MAX_SEQ_LEN)`, where `EVAL_TOKENS = 40 * 524288` ≈ 20 million tokens. Enough to get a stable estimate.

```python
    total_nats = 0.0
    total_bytes = 0
    for _ in range(steps):
        x, y, _ = next(val_loader)
        loss_flat = model(x, y, reduction='none').view(-1)
        y_flat = y.view(-1)
        nbytes = token_bytes[y_flat]
        mask = nbytes > 0
        total_nats += (loss_flat * mask).sum().item()
        total_bytes += nbytes.sum().item()
    return total_nats / (math.log(2) * total_bytes)
```

The inner loop is where the magic happens. Notice `reduction='none'` — the model returns per-token losses instead of averaging them. This is critical. You need individual losses because each token contributes differently to the BPB calculation.

For each target token, `token_bytes[y_flat]` looks up how many UTF-8 bytes it represents. The `mask = nbytes > 0` line filters out special tokens (which have byte length 0). Then the masked losses are summed into `total_nats`, and the byte counts are summed into `total_bytes`.

The final division `total_nats / (math.log(2) * total_bytes)` does two things at once: it converts from nats to bits (dividing by ln(2)) and normalizes by total bytes. The result is bits per byte.

### Why Nats, Not Bits?

PyTorch's `F.cross_entropy` uses the natural logarithm internally, so it returns loss in **nats** (natural units of information). One nat = 1/ln(2) ≈ 1.4427 bits. The conversion happens only at the very end, in the denominator: `math.log(2) * total_bytes`. Mathematically, this is equivalent to `total_nats / total_bytes / math.log(2)`, but writing it as a single division avoids a floating-point intermediate.

### The Token-Bytes Lookup

Building the `token_bytes` tensor happens during tokenizer training in `train_tokenizer()`:

```python
    token_bytes_list = []
    for token_id in range(enc.n_vocab):
        token_str = enc.decode([token_id])
        if token_str in special_set:
            token_bytes_list.append(0)
        else:
            token_bytes_list.append(len(token_str.encode("utf-8")))
    token_bytes_tensor = torch.tensor(token_bytes_list, dtype=torch.int32)
```

This iterates over every token in the vocabulary, decodes it back to a string, then measures the UTF-8 byte length of that string. Special tokens (`<|reserved_0|>` through `<|reserved_3|>`) get length 0. The resulting tensor is saved to disk and loaded onto the GPU during evaluation.

Why UTF-8 specifically? Because it's the de facto encoding for text on the internet, which is where the training data comes from. A BPB number computed against UTF-8 bytes is directly interpretable: it tells you the compression ratio your model achieves on real-world text encoding.

### How Vocabulary Size Affects Cross-Entropy but Not BPB

Here's the intuition. Suppose your tokenizer represents the word "the" as a single token. Your model needs to predict it once. If instead your tokenizer splits it into "th" and "e", your model needs to predict it twice — but each prediction is arguably easier because the pieces are simpler.

Cross-entropy per token captures neither perspective fairly. The single-token model gets one hard prediction; the split-token model gets two easy ones. The averages are not comparable.

BPB sidesteps this entirely. "the" is 3 bytes in UTF-8 regardless of tokenization. The single-token model's loss for that one token gets divided by 3 bytes. The split-token model's two losses get summed and divided by the same 3 bytes. Both are measuring the same thing: how well does the model predict these 3 bytes of text?

### The Vocab Size in This Codebase

The autoresearch codebase uses `VOCAB_SIZE = 8192` — quite small by modern standards. GPT-4 uses ~100K tokens. Why go small?

With a 5-minute training budget (`TIME_BUDGET = 300`), you're training a tiny model. A huge vocabulary means a huge embedding matrix, which burns parameters on memorizing token representations rather than learning language patterns. The 8K vocabulary is a deliberate choice: keep the embedding matrix small so more of the parameter budget goes to the transformer layers where the actual language modeling happens.

But here's the thing — if you're comparing this 8K-vocab model against someone else's 32K-vocab model, cross-entropy is useless. BPB lets you compare them directly.

### BPB as a Compression Rate

An uncompressed byte of text is 8 bits. If your model achieves 1.0 BPB, it's compressing text to 1/8 of its raw size — an 87.5% compression ratio. State-of-the-art large language models achieve roughly 0.7–0.8 BPB on English web text. The autoresearch setup, with its tiny model and 5-minute training budget, will be considerably higher (worse).

For reference:
- **8.0 BPB**: No compression at all. You're just transmitting raw bytes.
- **~5.0 BPB**: About what a simple character-level n-gram model achieves.
- **~1.5 BPB**: Reasonable for a small trained model.
- **~0.7 BPB**: State-of-the-art territory (large models, massive data).
- **~0.0 BPB**: Theoretical minimum. You'd need to perfectly predict every byte, which isn't possible for natural language.

### The Relationship to Perplexity

You'll often see language models evaluated by perplexity (PPL). Perplexity is `exp(cross_entropy)` when cross-entropy is in nats, or `2^(cross_entropy)` when in bits. It represents the "effective vocabulary size" the model is choosing from at each step.

BPB relates to perplexity, but per byte rather than per token. A model with 1.0 BPB has a per-byte perplexity of 2^1 = 2. At each byte, it's effectively choosing between 2 equally likely options. A model with 0.7 BPB has a per-byte perplexity of 2^0.7 ≈ 1.62.

The advantage of BPB over perplexity: perplexity still depends on what you define as a "step" (token vs. character vs. byte). BPB fixes the step to bytes and is therefore always comparable.

### Fixed Evaluation Parameters

Two constants govern evaluation and they're defined at the top of `prepare.py`:

```python
MAX_SEQ_LEN = 2048       # context length
EVAL_TOKENS = 40 * 524288  # ~20M tokens for val eval
```

`MAX_SEQ_LEN` fixes the context window for evaluation. Even if you trained with a different sequence length, evaluation always uses 2048. This prevents you from gaming the metric by evaluating with longer contexts (which generally helps because the model has more context to condition on).

`EVAL_TOKENS` ensures statistical stability. Twenty million tokens is enough that random variation between runs is negligible. The validation shard is pinned to `shard_06542`, so every experiment evaluates on the same text.

### The Dataloader's Role in Fair Evaluation

The `make_dataloader` function uses a best-fit packing algorithm that guarantees 100% utilization — no padding tokens. This matters for BPB because padding tokens would need to be excluded from the calculation (they're not real text). By packing documents tightly with BOS delimiters and no padding, the codebase avoids this complication entirely.

Every row in the evaluation batch starts with a BOS token. BOS tokens are special tokens with byte length 0, so they're automatically excluded from BPB via the `mask = nbytes > 0` line. The packing means every non-BOS position contains real text that contributes to the metric.

## 4. DESIGN PATTERNS CATALOG

### Unit-Invariant Metrics
**Where it applies**: Any comparison across systems with different internal representations.
**Why it works**: By normalizing to a universal unit (bytes), you eliminate confounding variables (tokenizer, vocab size).
**When to use**: Whenever you need to compare models with different tokenizers, or when publishing results others will benchmark against.
**When NOT to use**: During training itself — cross-entropy per token is the natural gradient signal and adding a byte-normalization step would just add overhead.

### Precomputed Lookup Tables
**Where it applies**: The `token_bytes` tensor maps token IDs to byte lengths at evaluation time.
**Why it works**: The mapping from token ID to byte length never changes after tokenizer training. Computing it once and saving to disk avoids repeated string decoding during evaluation.
**When to use**: Any time you have a fixed mapping that would be expensive to recompute on every forward pass.
**When NOT to use**: When the mapping is trivial (e.g., an identity function) or when the computation is already cheap enough to inline.

### Pinned Validation Sets
**Where it applies**: `VAL_SHARD = MAX_SHARD` pins evaluation to a specific data shard.
**Why it works**: Eliminates one source of variation between experiments. If your validation set changes, your metric changes — and you can't tell if it's because your model improved or because the data shifted.
**When to use**: Always, in any experimental pipeline.
**When NOT to use**: There's no good reason not to pin your validation set. If you want to assess generalization breadth, add more evaluation sets — don't make the primary one a moving target.

### Reduction='none' for Custom Aggregation
**Where it applies**: `model(x, y, reduction='none')` returns per-token losses instead of a scalar mean.
**Why it works**: BPB requires weighting each token's loss by its byte length. You can't do that if PyTorch already averaged them.
**When to use**: Whenever your metric requires non-uniform weighting of individual predictions.
**When NOT to use**: During standard training where you just want the mean loss for backpropagation.

### Metric Freezing
**Where it applies**: The `DO NOT CHANGE` comment on `evaluate_bpb`.
**Why it works**: In iterative research, the only way to trust your results is to keep the measuring stick constant. Change the metric mid-experiment and all prior numbers become meaningless.
**When to use**: Any research pipeline, any A/B testing system, any benchmark.
**When NOT to use**: If you discover a genuine bug in your metric, fix it — but then re-evaluate all prior experiments.

## 5. BEST PRACTICES DERIVED

**1. Evaluate on a different scale than you train on.**
Training optimizes cross-entropy per token because that's what produces good gradients. But report BPB because that's what's comparable. The training metric and the evaluation metric serve different purposes; conflating them leads to misleading conclusions.

**2. Fix every variable except the one you're studying.**
The codebase pins the validation shard, the sequence length, the number of evaluation tokens, and the BPB formula itself. When the only thing that changes is the model architecture or hyperparameters, you know any metric change came from your intervention.

**3. Exclude synthetic tokens from evaluation.**
BOS tokens, padding tokens, and other special tokens aren't real language. Including them in your metric would artificially deflate (improve) BPB because the model quickly learns to predict them. The byte-length-zero masking in `evaluate_bpb` handles this cleanly.

**4. Use enough evaluation data for statistical stability.**
Twenty million tokens isn't arbitrary — it's enough that re-running evaluation produces nearly identical numbers. If your evaluation set is too small, noise in the metric will drown out real differences between experiments.

**5. Precompute what you can.**
The `token_bytes` tensor is built once during tokenizer training and loaded from disk during evaluation. This avoids thousands of `str.encode('utf-8')` calls per evaluation step.

**6. Make your metric code read-only.**
The `DO NOT CHANGE` annotation isn't just documentation — it's a research discipline. In practice, consider putting metric code behind a checksum or in a separate, versioned module that requires explicit approval to modify.

**7. Think in compression ratios.**
BPB has a natural interpretation: it's the number of bits per byte of text, where 8.0 is no compression and 0.0 is perfect prediction. This makes it intuitive to reason about. "We improved from 1.52 to 1.48 BPB" means "we compress text 2.7% better."

**8. Don't let the tokenizer flatter your model.**
A large vocabulary makes cross-entropy look better (fewer predictions, each over a larger set, but the per-token average drops because common words are single tokens). BPB sees through this. If you're reporting cross-entropy, always report vocab size alongside it.

## 6. NON-TECHNICAL TRANSLATION

Imagine you're judging a speed-reading competition. Contestants read a book and answer comprehension questions. But there's a catch: some contestants are reading the regular edition (300 pages), and others have the large-print edition (500 pages).

If you measure "questions answered correctly per page read," the large-print readers look terrible. They consumed more pages for the same content. But they're not slower readers — they just had bigger pages with fewer words on each one.

The fair metric is **questions answered correctly per word of the actual book**. The number of words doesn't change between editions. It measures what you actually care about: comprehension per unit of real content.

In language modeling, tokens are like pages — their size depends on the "edition" (tokenizer) you're using. Bytes are like words — they're a fixed property of the text itself. Cross-entropy per token is "comprehension per page." Bits per byte is "comprehension per word."

A model with a fancy tokenizer that turns common phrases into single tokens is like a reader with a large-print book. It looks great on a per-page metric. BPB calls the bluff: how well do you actually understand the text, regardless of how it was chunked up for you?

## 7. CONNECTIONS

**From Lesson 1 and 2**: The earlier lessons covered the data pipeline and tokenizer training. Now you see why those decisions matter beyond training — the tokenizer's vocabulary size and merge rules directly affect how cross-entropy translates to BPB. The `token_bytes` tensor is literally a bridge between the tokenizer (Lesson 2's territory) and the evaluation metric (this lesson).

**Forward to training**: When you see training logs in later lessons, you'll see BPB reported alongside training loss. The training loss (cross-entropy) goes down as the model learns. BPB tells you whether that improvement is real or just an artifact of token granularity. Understanding BPB now means you can read those training curves with calibrated intuition.

**Information theory**: BPB connects directly to Shannon's source coding theorem. The true entropy of English text is estimated at roughly 0.6–1.3 bits per character (depending on the study). BPB measured on bytes is slightly different (UTF-8 characters can be multi-byte), but the spirit is the same: you're measuring how close your model gets to the theoretical compression limit.

**Broader ML**: The principle of unit-invariant evaluation appears everywhere. In computer vision, you don't compare models by "loss per pixel" if they use different patch sizes. In speech recognition, you normalize by audio duration, not by the number of frames. BPB is the NLP instance of a universal principle: measure what's real, not what's convenient.

## 8. DISCUSSION QUESTIONS

1. If you trained two tokenizers — one on English text, one on Python code — and evaluated the same model on English using both tokenizers' BPB, would you get the same number? Why or why not, and what does this tell you about BPB's limitations?

2. The codebase uses UTF-8 byte length as the denominator. What would change if you used raw character count instead? Are there cases where this distinction matters significantly?

3. BPB excludes special tokens (BOS, reserved tokens) from the calculation. What would happen if you included them? Would this favor certain model architectures over others?

4. The evaluation uses a fixed context length of 2048 tokens. Models generally perform better with longer context (more information to condition on). Is this a fair constraint, or does it penalize models designed for shorter contexts? How would you design a context-length-fair metric?

5. Imagine a model that achieves 0.95 BPB on English web text but 2.1 BPB on Mandarin Chinese text (which uses multi-byte UTF-8 characters). Is BPB still a fair metric for cross-lingual comparison, or does UTF-8's variable-length encoding introduce bias?

## 9. HANDS-ON EXERCISE

**Build a BPB calculator from scratch, then stress-test its invariance.**

Step 1: Write a minimal BPB calculation. Take any list of (token, loss) pairs — you can make them up — and compute BPB. You'll need a mapping from tokens to UTF-8 byte lengths.

```python
import math

# Fake vocabulary: token_id -> (string, loss_in_nats)
predictions = [
    ("The", 0.5),
    (" cat", 1.2),
    (" sat", 0.8),
    (" on", 0.3),
    (" the", 0.2),
    (" mat", 1.5),
]

total_nats = sum(loss for _, loss in predictions)
total_bytes = sum(len(tok.encode("utf-8")) for tok, _ in predictions)
bpb = total_nats / (math.log(2) * total_bytes)
print(f"BPB: {bpb:.4f}")
```

Step 2: Now simulate a different tokenizer that splits the same text more finely. "The" → "Th" + "e", " cat" → " c" + "at", etc. Assign losses to these sub-tokens that sum to the same total nats (because the model's total surprise over the same text shouldn't change). Recompute BPB. Verify it's the same.

Step 3: Now intentionally break the invariance. Assign sub-token losses that *don't* sum to the original token losses. Observe how BPB changes. This demonstrates the key assumption: BPB is tokenizer-invariant only if the model's total predictive quality over the text is actually the same.

Step 4: If you have access to the autoresearch codebase and a GPU, load the tokenizer and `token_bytes` tensor. Pick a few tokens and verify that `token_bytes[token_id]` matches `len(tokenizer.decode([token_id]).encode("utf-8"))`. Look for any edge cases — tokens where the byte length might surprise you (multi-byte Unicode characters, whitespace tokens, etc.).

## 10. KEY TAKEAWAYS

- **Cross-entropy loss depends on your tokenizer; BPB does not.** Any comparison across different vocabularies must use a tokenizer-independent metric, and BPB is the standard one.

- **BPB measures compression quality in bits per byte of UTF-8 text**, making it directly interpretable: 8.0 is no compression, lower is better, and state-of-the-art models reach ~0.7.

- **The conversion from cross-entropy to BPB requires per-token byte lengths**, which is why the codebase precomputes and saves a `token_bytes` lookup tensor during tokenizer training.

- **Special tokens must be excluded from both numerator and denominator**, since they represent synthetic delimiters, not actual language — including them would artificially improve the metric.

- **A fixed evaluation protocol (pinned validation data, fixed context length, frozen metric code) is what makes experimental comparisons trustworthy.** Change the metric, and all prior numbers become meaningless.

- **BPB is the language modeling equivalent of a unit-invariant measurement** — like measuring fuel efficiency in kilometers per liter of fuel rather than "kilometers per tank," where tank sizes vary.

- **The gap between your model's BPB and the theoretical entropy of the language tells you how much room for improvement remains** — it's both a performance metric and a progress indicator.