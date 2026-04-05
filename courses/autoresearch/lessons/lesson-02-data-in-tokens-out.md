# Lesson 2: Data In, Tokens Out — The Preparation Pipeline

## 1. OPENING HOOK

Your neural network doesn't read English. It doesn't read anything, actually. It operates on integers — sequences of them, millions at a time, flowing through matrix multiplications at absurd speed. So before you can train a language model, you need to solve two problems that sound simple and aren't: get the text, and turn it into numbers.

This is the preparation pipeline, and it's the part most people skip when they explain how language models work. They jump straight to attention mechanisms and loss curves. But the decisions you make *here* — how you split text into tokens, how you pack those tokens into batches, how you organize your data on disk — ripple through every training run you'll ever do. A bad tokenizer doesn't just waste vocabulary slots. It changes what your model can learn, how fast it learns, and how you measure whether it learned anything at all.

The file `prepare.py` in the autoresearch codebase handles all of this in about 300 lines. It downloads data, trains a tokenizer, builds evaluation infrastructure, and provides the dataloader that feeds the training loop. It's the entire foundation layer. Let's understand every piece of it.

## 2. CONCEPTUAL FOUNDATION

The preparation pipeline solves a translation problem. On one side: the messy, variable-length, Unicode-rich world of human text. On the other: the fixed-size, integer-indexed, GPU-friendly world of tensor computation. Everything in `prepare.py` exists to bridge that gap efficiently.

**Data acquisition** is the first challenge. The autoresearch project uses a shuffled subset of Andrej Karpathy's ClimbMix-400B dataset, stored as parquet shards on Hugging Face. Each shard is a self-contained parquet file containing a column of text documents. The key design choice: download only what you need. The default is 10 shards, not all 6,542. One shard is permanently pinned as the validation set (`shard_06542`), which means your evaluation metric is always computed on the same data regardless of how many training shards you use. This is important — if your validation set shifted between runs, you couldn't compare results.

**Tokenization** is the second challenge, and it's deeper than it looks. A tokenizer defines the atomic units your model operates on. Character-level tokenization gives you a tiny vocabulary but brutally long sequences. Word-level tokenization gives you short sequences but a vocabulary that can't handle typos, neologisms, or non-English text. Byte Pair Encoding (BPE) is the compromise that won: start with individual bytes, then iteratively merge the most frequent adjacent pairs until you hit your target vocabulary size. The result is a vocabulary where common words are single tokens, rare words get split into subword chunks, and nothing is truly out-of-vocabulary because you can always fall back to raw bytes.

**The dataloader** is the third piece. Once you have tokens, you need to feed them to a GPU in fixed-size rectangular batches. But documents have wildly different lengths. You can't just pad everything to the maximum length — that wastes compute on meaningless padding tokens. You can't just concatenate everything into one long stream — that destroys document boundaries and leaks information across unrelated texts. The autoresearch dataloader uses a packing strategy: it fits multiple documents into each row, separated by BOS (beginning of sequence) tokens, using a best-fit algorithm to minimize wasted space. This gives you 100% utilization with clean document boundaries.

**Evaluation** ties it all together. The metric is bits per byte (BPB) — a tokenizer-independent measure of how well your model compresses text. This is subtle and important: if you used per-token cross-entropy loss, a model with a smaller vocabulary would appear to have lower loss simply because each token covers fewer characters. BPB normalizes by the actual byte length of each token, so you can fairly compare models with different tokenizers.

## 3. DEEP DIVE

### Data Acquisition: Shards, Retries, and the Pinned Val Split

The download system in `prepare.py:55-95` is straightforward but carefully engineered. Let's walk through the design decisions.

```python
MAX_SHARD = 6542
VAL_SHARD = MAX_SHARD  # pinned validation shard (shard_06542)
VAL_FILENAME = f"shard_{VAL_SHARD:05d}.parquet"
```

The validation shard is the *last* shard in the dataset. This isn't arbitrary — it means that when you download N training shards (numbered 0 through N-1), there's no overlap with validation data regardless of how large N is, up to 6,541 training shards. The only time you'd need special handling is if someone downloaded all 6,542, and the code handles that: `download_data` always appends `VAL_SHARD` to the download list if it's not already there (`prepare.py:80-81`).

The download function itself (`download_single_shard`, `prepare.py:55-77`) uses exponential backoff retries:

```python
max_attempts = 5
for attempt in range(1, max_attempts + 1):
    try:
        response = requests.get(url, stream=True, timeout=30)
        response.raise_for_status()
        temp_path = filepath + ".tmp"
        with open(temp_path, "wb") as f:
            for chunk in response.iter_content(chunk_size=1024 * 1024):
                if chunk:
                    f.write(chunk)
        os.rename(temp_path, filepath)
```

Two details worth noting. First, the streaming download with 1MB chunks — this keeps memory usage constant regardless of shard size. Second, the atomic rename pattern: write to a `.tmp` file, then `os.rename` to the final path. If the download fails midway, you don't end up with a corrupt partial file pretending to be complete. The cleanup block removes both `.tmp` and final paths on failure (`prepare.py:70-74`), so retries start clean.

Parallelism is handled at the shard level via `multiprocessing.Pool` (`prepare.py:91`). The worker count scales with how many shards need downloading, capped at `download_workers` (default 8). Already-downloaded shards are skipped via a simple existence check.

### Tokenizer Training: From Raw Text to Integer Vocabulary

The tokenizer training pipeline (`prepare.py:101-167`) is where things get interesting. The autoresearch project trains its own BPE tokenizer rather than using a pre-existing one like GPT-4's `cl100k_base`. Why? Because the vocabulary size is a hyperparameter you might want to experiment with, and because a tokenizer trained on your specific data distribution will be more efficient for that data.

The vocabulary is small by modern standards: 8,192 tokens (`VOCAB_SIZE`), minus 4 reserved special tokens, giving 8,188 "real" tokens. GPT-4 uses ~100,000. This matters because vocabulary size directly affects your embedding table size (which affects parameter count) and your sequence length (smaller vocab = more tokens per document = longer sequences for the same text).

The training data comes through a generator function:

```python
def text_iterator(max_chars=1_000_000_000, doc_cap=10_000):
    parquet_paths = [p for p in list_parquet_files() if not p.endswith(VAL_FILENAME)]
    nchars = 0
    for filepath in parquet_paths:
        pf = pq.ParquetFile(filepath)
        for rg_idx in range(pf.num_row_groups):
            rg = pf.read_row_group(rg_idx)
            for text in rg.column("text").to_pylist():
                doc = text[:doc_cap] if len(text) > doc_cap else text
                yield doc
```

This is a lazy iterator — it never loads the entire dataset into memory. It reads one row group at a time from each parquet file, caps individual documents at 10,000 characters (to prevent a single massive document from dominating the vocabulary), and stops after 1 billion characters total. The validation shard is explicitly excluded so the tokenizer never sees validation data during training.

The actual BPE training is delegated to `rustbpe`, a Rust-based implementation:

```python
tokenizer = rustbpe.Tokenizer()
vocab_size_no_special = VOCAB_SIZE - len(SPECIAL_TOKENS)
tokenizer.train_from_iterator(text_iterator(), vocab_size_no_special, pattern=SPLIT_PATTERN)
```

The `SPLIT_PATTERN` is critical. It's a regex that pre-splits text before BPE merges happen:

```python
SPLIT_PATTERN = r"""'(?i:[sdmt]|ll|ve|re)|[^\r\n\p{L}\p{N}]?+\p{L}+|\p{N}{1,2}| ?[^\s\p{L}\p{N}]++[\r\n]*|\s*[\r\n]|\s+(?!\S)|\s+"""
```

This is a GPT-4-style pattern with one modification: `\p{N}{1,2}` instead of `\p{N}{1,3}`. It handles contractions (`'s`, `'t`, `'ll`), word boundaries, numbers (in chunks of 1-2 digits instead of 1-3), punctuation, and whitespace. The pre-split prevents BPE from merging across these boundaries — you'll never get a token that spans a word boundary and a punctuation mark, which would be semantically nonsensical.

After training, the merge table is converted into a `tiktoken.Encoding` object (`prepare.py:130-139`). This is clever: `rustbpe` is fast for training, but `tiktoken` is the standard runtime encoder with batch encoding support and thorough edge-case handling. By saving the trained merges in tiktoken format, the runtime tokenizer gets all of tiktoken's optimizations for free.

### The Token Bytes Lookup Table

One of the subtler pieces of infrastructure is the `token_bytes` tensor (`prepare.py:146-155`):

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

For every token in the vocabulary, this records how many UTF-8 bytes that token represents when decoded. Special tokens get a byte count of zero — they're synthetic constructs, not real text, so they shouldn't count toward the bits-per-byte metric. This lookup table is saved as a PyTorch tensor so it can be loaded directly onto the GPU during evaluation without any string processing.

### The Tokenizer Wrapper Class

The `Tokenizer` class (`prepare.py:170-207`) wraps tiktoken with the interface the training loop needs:

```python
def encode(self, text, prepend=None, num_threads=8):
    if prepend is not None:
        prepend_id = prepend if isinstance(prepend, int) else self.enc.encode_single_token(prepend)
    if isinstance(text, str):
        ids = self.enc.encode_ordinary(text)
        if prepend is not None:
            ids.insert(0, prepend_id)
    elif isinstance(text, list):
        ids = self.enc.encode_ordinary_batch(text, num_threads=num_threads)
```

Two things to note. First, `encode_ordinary` rather than `encode` — this skips special token processing, treating all input as ordinary text. Special tokens like BOS are only inserted explicitly via the `prepend` parameter. Second, batch encoding with `num_threads=8` — tiktoken releases the GIL during encoding, so multiple threads actually help here, unlike most Python code.

### The Dataloader: Best-Fit Packing

The dataloader (`make_dataloader`, `prepare.py:220-281`) is the most algorithmically interesting part of the pipeline. It needs to produce batches of shape `(B, T)` where every position contains a real token — no padding. And it needs to respect document boundaries so the model sees BOS tokens at the start of each new document.

The strategy is *best-fit bin packing*. Each row in the batch is a "bin" with capacity `T + 1` (the extra 1 is because you need T input tokens and T target tokens, which overlap by T-1 positions plus one). The algorithm:

```python
while pos < row_capacity:
    while len(doc_buffer) < buffer_size:
        refill_buffer()

    remaining = row_capacity - pos

    # Find largest doc that fits entirely
    best_idx = -1
    best_len = 0
    for i, doc in enumerate(doc_buffer):
        doc_len = len(doc)
        if doc_len <= remaining and doc_len > best_len:
            best_idx = i
            best_len = doc_len

    if best_idx >= 0:
        doc = doc_buffer.pop(best_idx)
        row_buffer[row_idx, pos:pos + len(doc)] = torch.tensor(doc, dtype=torch.long)
        pos += len(doc)
    else:
        # No doc fits — crop shortest to fill remaining
        shortest_idx = min(range(len(doc_buffer)), key=lambda i: len(doc_buffer[i]))
        doc = doc_buffer.pop(shortest_idx)
        row_buffer[row_idx, pos:pos + remaining] = torch.tensor(doc[:remaining], dtype=torch.long)
        pos += remaining
```

For each row, it scans a buffer of pre-tokenized documents and picks the largest document that fits in the remaining space. If no document fits, it takes the *shortest* document and crops it to fill the gap exactly. The choice of "crop the shortest" is deliberate: you lose the least total information by truncating a short document (which has already contributed most of its content proportionally) rather than a long one.

The buffer (`buffer_size=1000`) ensures there's always a good selection of document lengths to choose from, which makes the best-fit packing more effective.

The memory management is explicit and GPU-optimized:

```python
row_buffer = torch.empty((B, row_capacity), dtype=torch.long)
cpu_buffer = torch.empty(2 * B * T, dtype=torch.long, pin_memory=True)
gpu_buffer = torch.empty(2 * B * T, dtype=torch.long, device="cuda")
```

Pinned memory (`pin_memory=True`) enables faster CPU-to-GPU transfers via DMA. The `non_blocking=True` on the copy allows the GPU transfer to overlap with the next batch's CPU-side packing. This is the kind of optimization that doesn't matter for small models but becomes significant when the dataloader is the bottleneck.

### Evaluation: Bits Per Byte

The `evaluate_bpb` function (`prepare.py:287-307`) computes the headline metric:

```python
def evaluate_bpb(model, tokenizer, batch_size):
    token_bytes = get_token_bytes(device="cuda")
    val_loader = make_dataloader(tokenizer, batch_size, MAX_SEQ_LEN, "val")
    steps = EVAL_TOKENS // (batch_size * MAX_SEQ_LEN)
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

This is marked "DO NOT CHANGE" in the source — it's the fixed ruler against which all experiments are measured. The math: cross-entropy loss gives you nats (natural log units) per token. Multiplying by the mask excludes special tokens. Dividing total nats by total bytes gives nats per byte. Dividing by `ln(2)` converts to bits per byte.

The evaluation budget is fixed at `EVAL_TOKENS = 40 * 524288` ≈ 20.97 million tokens. The sequence length is fixed at `MAX_SEQ_LEN = 2048`. These constraints ensure every evaluation pass sees the same amount of validation data in the same way, making results directly comparable across experiments with different batch sizes or model architectures.

## 4. DESIGN PATTERNS CATALOG

### Atomic File Writes
**Where it applies**: `download_single_shard` — writes to `.tmp`, then renames.
**Why it works**: `os.rename` is atomic on POSIX systems (same filesystem). If the process dies mid-download, you get either the old state (no file) or the new state (complete file), never a corrupt intermediate.
**When to use**: Any time you're writing files that other processes might read, or where partial writes could cause silent corruption.
**When NOT to use**: When you're writing files only you will read and you handle the "file might be incomplete" case elsewhere.

### Lazy Iteration with Budgets
**Where it applies**: `text_iterator` with `max_chars` and `doc_cap`.
**Why it works**: Avoids loading the entire dataset into memory. The character budget prevents tokenizer training from running indefinitely on large datasets.
**When to use**: Any pipeline that processes more data than fits in memory, especially when you don't need all of it.
**When NOT to use**: When the entire dataset easily fits in memory and random access is needed.

### Pinned Split Strategy
**Where it applies**: `VAL_SHARD = MAX_SHARD` — the last shard is always validation.
**Why it works**: Guarantees train/val separation regardless of how many shards you download. The validation data is the same across all experiments.
**When to use**: Any ML pipeline where reproducible evaluation matters more than having the most data possible.
**When NOT to use**: When you need cross-validation or when your data has temporal ordering that makes a fixed split inappropriate.

### Dual-Library Pattern
**Where it applies**: Training with `rustbpe`, runtime with `tiktoken`.
**Why it works**: Each library excels at its task. `rustbpe` has a training API; `tiktoken` has a battle-tested runtime with batch encoding. The merge table is the portable artifact that bridges them.
**When to use**: When no single library covers your full workflow optimally.
**When NOT to use**: When the impedance mismatch between libraries introduces bugs. The serialization boundary is a risk point.

### Best-Fit Bin Packing
**Where it applies**: `make_dataloader` — packing variable-length documents into fixed-size rows.
**Why it works**: Maximizes utilization (100%, no padding) while respecting document boundaries. The large buffer provides enough candidates for good fits.
**When to use**: Whenever you're packing variable-length items into fixed-capacity containers and waste is expensive.
**When NOT to use**: When items are all roughly the same length (simple concatenation works fine) or when the packing overhead exceeds the savings.

### Tokenizer-Independent Metrics
**Where it applies**: BPB evaluation normalizing by byte length.
**Why it works**: Makes results comparable across tokenizers with different vocabulary sizes. A model with vocab 8K and a model with vocab 32K can be fairly compared.
**When to use**: Any experiment where you might change the tokenizer between runs.
**When NOT to use**: When you're locked to a single tokenizer and per-token metrics are more intuitive for your audience.

## 5. BEST PRACTICES DERIVED

**1. Pin your evaluation data.**
The validation shard is hardcoded, not randomly selected. This means evaluation numbers from Monday and Thursday are directly comparable. If your val set shifts between runs, your metrics drift for reasons that have nothing to do with your model. Always fix the evaluation data before you start experimenting.

**2. Make downloads resumable and idempotent.**
`download_single_shard` checks if the file already exists before downloading. Running `prepare.py` twice does no redundant work. This sounds trivial but it changes how you interact with the pipeline: you can interrupt and resume, add more shards incrementally, and share a cache directory across experiments.

**3. Budget your data processing.**
`text_iterator` caps at 1 billion characters. Without this, tokenizer training on the full 400B-token dataset would take hours. The cap makes the common case fast without preventing the full-data case (`max_chars` can be overridden). Always give your data pipelines explicit budgets.

**4. Separate the tokenizer from its training.**
The `Tokenizer` class knows nothing about training. It loads a pre-trained pickle and encodes/decodes. This separation means you can train a tokenizer once and use it across hundreds of training runs without retraining.

**5. Pre-allocate and pin memory for dataloaders.**
The dataloader allocates its CPU and GPU buffers exactly once, then reuses them every iteration. Pinned memory enables async DMA transfers. These aren't premature optimizations — in GPU training, dataloader overhead directly reduces GPU utilization.

**6. Use atomic writes for pipeline artifacts.**
The temp-file-then-rename pattern in the download function prevents corrupt files. This is especially important for shared caches: if two processes run `prepare.py` simultaneously, neither will read a half-written shard.

**7. Validate your tokenizer with a roundtrip test.**
The sanity check at the end of training (`prepare.py:159-162`) encodes a string, decodes it, and asserts equality. This catches merge table corruption, encoding bugs, and special token conflicts before they silently degrade your training data.

**8. Choose metrics that survive hyperparameter changes.**
BPB is independent of vocabulary size, so you can compare `VOCAB_SIZE=8192` against `VOCAB_SIZE=32768` on the same footing. If you used cross-entropy loss per token, the comparison would be meaningless. Pick metrics that measure what you actually care about.

## 6. NON-TECHNICAL TRANSLATION

Imagine you're running a restaurant kitchen, and you need to teach a new cook to prepare dishes from a cookbook written in a foreign language.

First, you need the cookbook. That's the data download — you're getting the raw material. But you don't need every cookbook ever written to start training; you need enough variety to learn the patterns. So you grab 10 volumes from the library instead of 6,542. And you always keep one specific volume on a separate shelf — that's your "test" book. You'll never practice from it, only use it to check how well the cook has learned.

Next, the language problem. The cookbook is in, say, Mandarin. Your cook doesn't read Mandarin. You could teach them every individual character (that's character-level tokenization — simple but slow), or you could give them a phrasebook of complete recipes (that's word-level — fast but inflexible; what happens when you encounter a new dish?). Instead, you create a custom phrasebook where common character combinations get their own entries. "Stir-fry" becomes a single lookup. Rare ingredients stay as individual characters. That's BPE. You're building a custom translation dictionary that's efficient for *this specific cuisine*.

Now, the cook can only handle one prep station at a time, and the station fits exactly 2,048 ingredient slots. Recipes vary wildly in length — some are 50 steps, some are 3,000. You can't waste slots by leaving them empty (empty stations cost you real money — that's GPU time). So you become a Tetris master: you fit a 200-step recipe next to an 1,800-step recipe. When nothing fits the remaining 48 slots perfectly, you take the beginning of a short recipe to fill the gap exactly. Every slot is used. Every batch is full.

Finally, how do you judge the cook's progress? You can't just count mistakes per recipe — longer recipes would look worse even if the cook is equally skilled. And if you change your phrasebook (smaller vocab = more steps per recipe), the raw error count changes even though the cook hasn't gotten better or worse. So you measure something fundamental: mistakes per *ingredient*. The underlying food doesn't change when you change the phrasebook. That's bits per byte — a measurement that stays honest no matter how you organized the translation.

## 7. CONNECTIONS

**From Lesson 1**: The previous lesson introduced the autoresearch project structure and the core experimental loop. The preparation pipeline is the first concrete piece of that loop — without data and a tokenizer, there's nothing to experiment on. The constants defined here (`MAX_SEQ_LEN`, `TIME_BUDGET`, `EVAL_TOKENS`) are the fixed constraints that every future experiment must operate within.

**Forward to training**: The `make_dataloader` function and `evaluate_bpb` function are the two interfaces that `train.py` consumes from this module. Understanding the packing strategy is essential for understanding why the training loop doesn't need to handle padding or variable-length sequences. Understanding BPB is essential for interpreting every result in the course.

**Broader connections**: The BPE tokenizer is the same algorithm used in GPT-2, GPT-3, GPT-4, and most modern language models. The specific split pattern here is nearly identical to GPT-4's `cl100k_base` pattern. The bin-packing dataloader is a common technique in production training pipelines — Meta's LLaMA training used a similar approach. The bits-per-byte metric comes from information theory and was popularized for language model evaluation by DeepMind's Chinchilla paper, which needed to compare models with different tokenizers.

**The pipeline pattern itself** — download, preprocess, cache, serve — appears everywhere. ETL pipelines in data engineering. Asset pipelines in game development. CI/CD pipelines in software deployment. The principles are the same: make each stage idempotent, cache intermediate results, and keep the interface between stages clean.

## 8. DISCUSSION QUESTIONS

1. The vocabulary size is set to 8,192 — roughly 12x smaller than GPT-4's tokenizer. What are the downstream consequences of this choice on sequence length, embedding table size, and what the model can represent in a single forward pass? At what point does making the vocabulary smaller hurt more than it helps?

2. The dataloader crops the *shortest* document when nothing fits the remaining space in a row. What bias does this introduce in the training data? Could there be a scenario where short documents — which are more likely to be cropped — contain systematically different content than long documents?

3. The evaluation metric (BPB) excludes special tokens from both the numerator and denominator. What would happen if you included them? Would models that use more special tokens appear better or worse than they actually are?

4. The tokenizer is trained on at most 1 billion characters from the training shards. The full dataset is ~400 billion tokens. Is the tokenizer "undertrained" in some meaningful sense, or is 1 billion characters enough to capture the distribution of byte-pair frequencies? How would you test this?

5. The `prepare.py` file combines data download, tokenizer training, runtime utilities, and evaluation — all in one module. What are the tradeoffs of this monolithic design versus splitting into separate files? When does "one file that does everything" become a liability?

## 9. HANDS-ON EXERCISE

**Build a toy BPE tokenizer from scratch, then compare it to the autoresearch one.**

1. **Implement naive BPE** in ~50 lines of Python. Take a corpus (any text file >100KB will do), convert it to bytes, and iteratively merge the most frequent adjacent pair. Stop at 256 merges (giving you 512 tokens: 256 byte-level + 256 merges). Print the top 20 merges — they'll be things like `(101, 32)` which is `"e "` (the letter 'e' followed by a space).

2. **Measure compression ratio.** Encode your corpus with your toy tokenizer. How many tokens per character? Now encode the same text with the autoresearch tokenizer (load it from the pickle). Compare. How much better is 8,192 vocab vs. 512?

3. **Examine the split pattern's effect.** Take the string `"don't stop 123 believing"`. Tokenize it with and without the GPT-4-style split pattern. Without the pattern, BPE can merge across word boundaries. With it, merges are constrained. How do the resulting tokens differ? Which produces more intuitive token boundaries?

4. **Simulate packing efficiency.** Generate 1,000 random document lengths (uniformly distributed between 10 and 3,000 tokens). Implement the best-fit packing algorithm with `row_capacity = 2049`. Measure utilization: what fraction of slots contain real tokens vs. cropped tokens? Now try the same with a naive "concatenate and split" approach that ignores document boundaries. Compare utilization and the number of documents that get split mid-content.

5. **Compute BPB by hand.** Take a tiny corpus (one paragraph). Encode it with the autoresearch tokenizer. For each token, look up its byte length using the `token_bytes` tensor. Assume each token has a cross-entropy loss of 3.0 nats (a rough approximation). Compute BPB manually: `sum(loss * mask) / (ln(2) * sum(bytes))`. Verify you understand what each piece contributes.

## 10. KEY TAKEAWAYS

- **The preparation pipeline is not a formality — it's a load-bearing design decision.** Tokenizer vocabulary size, data splits, and packing strategy directly determine what your model can learn and how you measure success.

- **BPE tokenization is a compression algorithm.** It finds the encoding that represents your training data in the fewest tokens, subject to vocabulary budget constraints. The split pattern prevents merges that would cross syntactic boundaries.

- **Pinning the validation shard makes experiments comparable.** If your evaluation data changes between runs, your metrics are meaningless. Fix the data, then vary the model.

- **Best-fit bin packing achieves 100% utilization without padding.** By maintaining a buffer of pre-tokenized documents and choosing the largest that fits, the dataloader wastes zero GPU cycles on empty positions.

- **Bits per byte is the honest metric.** Unlike per-token cross-entropy, BPB normalizes by the actual information content (bytes), making it fair across different vocabulary sizes and tokenizer designs.

- **Atomic writes, idempotent operations, and lazy iteration are the infrastructure patterns that make pipelines reliable.** These aren't glamorous, but they're the difference between a pipeline you run once and curse, and one you run a thousand times without thinking.

- **Every constant in this file is a constraint on every experiment that follows.** `MAX_SEQ_LEN = 2048`, `VOCAB_SIZE = 8192`, `EVAL_TOKENS = 40 * 524288` — these are the rules of the game. Understanding them is prerequisite to playing well.