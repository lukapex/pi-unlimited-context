# Pi Unlimited Context

**Unlimited context for AI agents & local LLMs — no-model compaction, state ledger, soft-prune & auto-recall**

> **Keywords:** AI agent memory · local LLM context window · LLM context management · unlimited context · no-model compaction · deterministic summarization · CPU-only AI · llama.cpp memory · coding agent memory · prompt engineering · KV cache optimization

**Pi Unlimited Context** is a deterministic, CPU-only extension for AI coding agents (built for [Pi](https://github.com/earendil-works/pi-mono)) that delivers **unlimited context** for local LLMs and cloud models alike. Instead of paying for another LLM summarization call, it compacts old tool outputs into a **deterministic state ledger**, softly prunes context at smart thresholds, and **auto-recalls** relevant history — semantically and by exact identifier — so long sessions never lose critical facts.

Perfect for: **local AI models** (llama.cpp, Ollama, vLLM), **AI agents** that run for hours, **coding assistants** that need to remember everything they've done, and anyone fighting **context window overflow** without burning tokens on summaries.

## Features

### 1. Background Capture
- While the model works, every user/assistant text, tool call, and tool result is captured in the background
- Stored as semantic chunks (~80 words) with embeddings via a warm MiniLM service (:8766)
- Nothing is lost — compaction assembles from what was already captured

### 2. No-Model Compaction
- When context hits 60%/80% thresholds or overflow: compaction happens **instantly, no LLM call**
- Built deterministically from dropped messages: goal, latest requests, files touched, commands run, errors, findings
- Stored as a **state ledger** that survives restarts and merges across compactions
- Previous model summaries (if any) capped and preserved

### 3. Soft-Prune
- At 60% (keep newest 4) and 80% (keep newest 2), old tool outputs become one-line pointers
- **Stored history untouched** — only what's *sent* to the model is pruned
- Pruned set grows only at thresholds → prompt prefix stays byte-identical → KV cache keeps working
- Often postpones full compaction significantly

### 4. Auto-Recall
- From archived history (no longer in context): semantic search (cosine ≥0.4, or ≥0.2 + shared keyword)
- Plus **exact identifier matching** (substring match for things like `NyLunchOrb30` that MiniLM misses)
- Deduplicated, capped small

### 5. Loop Guard
- Detects repeated identical commands or plan paragraphs
- Injects a short note with the earlier result + current task from `.arrow/plans/*.md`
- Decided once per tool-call id → byte-stable output (KV cache friendly)

### 6. Smart Output Handling
- **SPILL**: tool outputs ≥12k chars go to file immediately; model gets head + tail + path
- **DUP**: fresh output identical to earlier one → "same output as call #N" + digest
- **SUPERSEDE**: older reads superseded by later identical reads → one line pointing to newer
- **ARG PURGE**: big arguments of old successful writes → "[omitted, file is on disk at ...]"

### 7. Protected Files
- Important project documents (task plans, agent instruction files like `AGENTS.md`/`CLAUDE.md`, documentation and skill files) are recognized by pattern and **never trimmed** — compaction and pruning skip them entirely, so your ground-truth docs always stay intact in context.

## Installation

```bash
# Clone
git clone https://github.com/lukapex/pi-unlimited-context
cd pi-unlimited-context

# Add to Pi's extension list in ~/.config/pi/config.json (or settings.json)
# "extensions": [
#   "/path/to/pi-unlimited-context/trim.js"
# ]

# Start embed service (optional, for semantic recall)
python3 embed-service.py &
```

## Usage

- Automatic: compaction happens at context thresholds (60%, 80%) or overflow
- Manual: `/trim` command forces compaction + auto-continues

## Configuration

Edit `CFG` in `trim.js`:

```javascript
export const CFG = {
  CHUNK_WORDS: 80,          // MiniLM reads ~128 tokens: embed in chunks
  SEM_STRONG: 0.4,          // accept on meaning alone
  SEM_WEAK: 0.2,            // accept if also >=1 shared keyword
  RECALL_MAX: 3,
  RECALL_CAP: 1500,         // chars
  ID_MIN: 4,                // query token this long counts as exact identifier
  PRUNE_STAGES: [[0.6, 4], [0.8, 2]],   // [context use, newest tool results kept]
  STUB_CAP: 6000,           // chars for ledger
  TASK_CAP: 700,            // chars of current task verbatim
  FOREIGN_CAP: 2500,        // chars kept from earlier model summary
  SPILL_CHARS: 12000,       // tool output size to trigger file spill
  // ...
}
```

## Testing

```bash
node test-trim.mjs <session.jsonl>
```

## Architecture

- **Deterministic**: no LLM calls, all CPU
- **KV-cache friendly**: pruned set grows only at thresholds; output byte-stable
- **Session-agnostic**: works with any Pi-compatible agent
- **Ephemeral**: chain + vectors deleted on quit; dead pids swept at start

## License

MIT

## Credits

Built for Pi by the ORB & Flow team. Inspired by:
- Context-window overflow handling
- Deterministic summarization (no hallucination risk)
- KV-cache optimization for local LLMs