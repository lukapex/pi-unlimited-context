/**
 * /trim v3 — NO-MODEL compaction for Pi, all CPU, no GPU/LLM.  (11.12.2026, replaces v2 = trim.js.bak_20261211_v2)
 *
 * What it does
 *  1. BACKGROUND CAPTURE (message_end): while the local model works, every user/assistant text, tool call and a short
 *     head/tail of every tool result is appended to
 *     the session archive (chain-<pid>.md) and embedded in ~80-word chunks by the warm embed service (:8766).
 *     So when a compaction comes, nothing is left to do but assemble.
 *  2. NATIVE COMPACTION (session_before_compact, all reasons: threshold / manual / overflow): returns a ready
 *     CompactionResult -> Pi skips its LLM summary. The summary is a STATE LEDGER (goal, latest requests, files
 *     touched + how, commands + failures, last errors, last conclusion), built deterministically from the dropped
 *     messages and merged with the previous ledger (stored in the compaction entry's details -> survives restarts).
 *     No verbatim tail (Pi already keeps the recent messages), no nesting of old summaries -> small & stable.
 *  3. SOFT PRUNE (context): at 60% (keep newest 4) and again at 80% (keep newest 2), big OLD tool outputs become one-line
 *     pointers in what is SENT to the model (stored history untouched). The pruned set only grows at those
 *     moments, so the prompt prefix stays byte-identical between calls and llama's KV cache keeps working.
 *     Often this postpones the full compaction a lot.
 *  4. AUTO-RECALL (input): only from history that is no longer in context (archived by a compaction), semantic
 *     (cosine >= SEM_STRONG, or >= SEM_WEAK plus a shared keyword), PLUS exact identifier matching
 *     (query token of 4+ chars found as substring in the chunk — idea from mksglu/context-mode's
 *     trigram index, D-SEARCH-4, ported to plain JS): MiniLM misses exact identifiers (NyLunchOrb30),
 *     substring match does not. Deduped, capped small.
 *  5. LOOP GUARD (v4, 12.12.2026, learned from a real qwen loop): a trimmed output keeps a one-line DIGEST of what it
 *     found (not just "re-run it"); an exact repeat of an earlier command, or the same plan paragraph written again,
 *     gets a short note on its result: what it returned before + the CURRENT TASK quoted verbatim from the plan file
 *     (.arrow/plans/*.md, first "- [ ]" item) + "decide, write a FINDING, or mark [!] and stop". Notes are decided once
 *     per tool-call id, so what is sent stays byte-stable (KV cache).
 *  6. The ledger keeps FINDINGS (lines "FINDING:"/"NALAZ:" + short factual conclusions) and the plan's current task
 *     verbatim, instead of only the model's own paraphrase of the goal.
 *  7. v5 (12.12.2026, ideas from pi-condense + OpenCode DCP, all without a model call):
 *     - SPILL: a fresh tool output >= SPILL_CHARS goes to a file at once; the model gets head + tail + path.
 *     - DUP: a fresh output identical to an earlier one becomes "same output as call #N" + digest.
 *       (both decided once, on the NEWEST message only -> the cached prompt prefix is never touched)
 *     - SUPERSEDE: an older read of the same file / the same command re-run later -> one line pointing to the newer one.
 *     - ARG PURGE: big arguments of old successful write calls -> "[omitted, file is on disk at …]".
 *       (both only at the prune thresholds, when the cache is rebuilt anyway)
 *     - PROTECTED: plan files (.arrow/plans), AGENTS.md / CLAUDE.md, skill .md files are never trimmed.
 *  /trim = force a compaction now, then auto-continue ("nastavi").
 * Ephemeral: chain + vectors deleted on quit, dead pids swept at start. Durable facts -> memory/memory-bank.
 * Offline test: node pi-ext/test-trim.mjs <session.jsonl>
 */
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const OVERFLOW_DIR = join(homedir(), ".pi", "agent", "overflow");
const CHAIN_FILE = join(OVERFLOW_DIR, `chain-${process.pid}.md`);
const VEC_FILE = join(OVERFLOW_DIR, `chain-${process.pid}.vec.jsonl`);
const EMBED_HOST = "127.0.0.1", EMBED_PORT = 8766;

export const CFG = {
  CHUNK_WORDS: 80,          // MiniLM reads ~128 tokens: embed in chunks, never whole long messages
  SEM_STRONG: 0.4,          // accept on meaning alone
  SEM_WEAK: 0.2,            // accept if also >=1 shared keyword (MiniLM is weak on Serbian paraphrase: related ~0.27, unrelated ~0.23)
  RECALL_MAX: 3,
  RECALL_CAP: 1500,         // chars
  ID_MIN: 4,                // query token this long counts as an exact identifier (substring match)
  ID_MAX_HITS: 1,           // how many identifier hits one chunk may need (1 = any)
  PRUNE_STAGES: [[0.6, 4], [0.8, 2]],   // [context use, newest tool results kept] — 2nd stage before the hard limit
  PRUNE_KEEP_LAST: 4,       // (stage-1 value; kept for the offline test)
  PRUNE_MIN_CHARS: 800,     // only outputs bigger than this
  LEDGER_FILES: 25, LEDGER_CMDS: 10, LEDGER_ERRS: 3, LEDGER_REQS: 3,
  STUB_CAP: 6000,           // chars (~1.5k tokens) for the ledger
  LEDGER_FACTS: 8,          // findings kept
  REPEAT_TEXT_MIN: 2,       // same plan paragraph seen this many times before -> loop note
  TASK_CAP: 700,            // chars of the verbatim current task
  SPILL_CHARS: 12000,       // a fresh output this big goes to a file (~3k tokens; 32k context models choke on more)
  SPILL_HEAD: 1500, SPILL_TAIL: 700,
  DUP_MIN_CHARS: 300,       // identical outputs smaller than this are left alone
  ARG_PURGE_CHARS: 2000,    // write-call arguments bigger than this, older than ARG_KEEP_LAST calls
  ARG_KEEP_LAST: 4,
  FOREIGN_CAP: 2500,        // chars kept from an earlier stock (model) summary
};

const STOP = new Set(("a an the and or but if of to in on for at by is are was were be been do does did " +
  "i you he she it we they me my your this that these those with as from not no yes ok " +
  "sta kako koji koja koje sto jel bre mi ti je su da li se za na od do u o pa i ili ali ako " +
  "ovo ono taj ta to sad samo jos kad gde ko nesto nista bas eto evo zasto posle kada koliko molim hvala treba moze mozes uradi daj").split(/\s+/));

// ---------------------------------------------------------------- helpers (exported for the offline test)
export function keywords(q) { return [...new Set(q.toLowerCase().split(/[^a-z0-9čćžšđ_.]+/i).filter((w) => w.length >= 4 && !STOP.has(w)))]; }
export function cosine(a, b) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}
export function chunks(text, n = CFG.CHUNK_WORDS) {
  const w = text.split(/\s+/).filter(Boolean), out = [];
  for (let i = 0; i < w.length; i += n) out.push(w.slice(i, i + n).join(" "));
  return out;
}
const one = (s, n) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);

/** Real user text: strips our own auto-recall prefix if present. */
export function userText(s) {
  if (s && s.startsWith("[AUTO-RECALL")) { const i = s.indexOf("[end]\n\n"); return i >= 0 ? s.slice(i + 7).trim() : ""; }
  return s;
}
export function textOf(m) {
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c.trim();
  if (!Array.isArray(c)) return "";
  return c.map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("").trim();
}

// absolute / home paths in shell commands (any extension), trailing punctuation stripped
const PATH_RE = /(?:~|\/home|\/tmp|\/mnt|\/run\/media)\/[^\s'"`;|&<>()$]+/g;
function pathsIn(s) {
  return [...new Set((s.match(PATH_RE) || []).map((p) => p.replace(/[.,:)\]]+$/, "")).filter((p) => p.length > 6 && !p.endsWith("/")))];
}
function argPath(a) { return a && (a.path || a.file_path || a.filePath || a.file) ; }

// ---------------------------------------------------------------- DIGEST of a tool output (deterministic)
const GREP_LINE = /^([^\s:]+\.[A-Za-z0-9]+):(\d+)[:-]/;
export function digest(cmd, text) {
  const lines = (text || "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  if (!lines.length) return "no output";
  const hits = lines.map((l) => GREP_LINE.exec(l)).filter(Boolean);
  if (hits.length >= 2) {
    const files = [...new Set(hits.map((h) => h[1].split("/").slice(-2).join("/")))];
    return `${hits.length} matching lines in ${files.length} file(s): ${files.slice(0, 4).join(", ")}${files.length > 4 ? ", …" : ""}; first ${one(lines.find((l) => GREP_LINE.test(l)), 140)}`;
  }
  const exit = /(Command exited with code|Exit code:) ?(\d+)/.exec(text || "");
  const head = lines.slice(0, 2).map((l) => one(l, 110)).join(" | ");
  return `${lines.length} lines${exit ? `, exit ${exit[2]}` : ""}: ${head}${lines.length > 2 ? " … " + one(lines[lines.length - 1], 90) : ""}`;
}
export const normCmd = (c) => (c || "").replace(/\s+/g, " ").trim();

/** Exact identifier match (from context-mode's trigram idea, no SQLite): query tokens of ID_MIN+ chars
 *  found as substrings. MiniLM averages meaning and blurs exact names; this does not. */
export function idHits(q, text) {
  const low = (text || "").toLowerCase();
  let n = 0;
  for (const w of new Set(keywords(q))) if (w.length >= CFG.ID_MIN && low.includes(w)) n++;
  return n;
}
export const normText = (t) => (t || "").toLowerCase().replace(/[^a-z0-9čćžšđ ]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);

// plan file + its current (first unchecked) task, quoted verbatim
const PLAN_RE = /(?:~|\/home\/[^\s'"]+?)?(?:[\w./-]*\/)?\.arrow\/plans\/[^\s'"`;|&<>()]+\.md/g;
export function plansIn(s) { return [...new Set((s || "").match(PLAN_RE) || [])]; }
function resolvePath(p, cwd) {
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  if (p.startsWith("/")) return p;
  return join(cwd || process.cwd(), p);
}
const planCache = new Map();   // path -> {mtime, task}
export function currentTask(planPath, cwd) {
  try {
    const f = resolvePath(planPath, cwd);
    const mt = statSync(f).mtimeMs, c = planCache.get(f);
    if (c && c.mtime === mt) return c.task;
    const lines = readFileSync(f, "utf8").split("\n");
    let i = lines.findIndex((l) => /^\s*- \[ \] /.test(l)), task = "";
    if (i >= 0) {
      const out = [lines[i].trim()];
      for (let j = i + 1; j < lines.length && /^\s{2,}\S/.test(lines[j]) && !/^\s*- \[/.test(lines[j]); j++) out.push(lines[j].trim());
      task = out.join(" ");
      if (task.length > CFG.TASK_CAP) task = task.slice(0, CFG.TASK_CAP) + "…";
    } else task = "(no unchecked task left in the plan — the queue is done: stop and report)";
    planCache.set(f, { mtime: mt, task });
    return task;
  } catch { return ""; }
}

// never trimmed: the plan the agent works from and the rule files
const PROTECT_RE = /\.arrow\/plans\/|(?:^|[\s/'"])(?:AGENTS|CLAUDE)\.md\b|\/skills\/[^\s'"]*\.md\b/;
export function isProtectedCall(call) {
  if (!call) return false;
  const a = call.args || {}, s = [a.command, argPath(a), a.pattern].filter((x) => typeof x === "string").join(" ");
  return PROTECT_RE.test(s);
}
export function hashText(t) {
  const s = (t || "").replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd()).join("\n").trim();
  let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + ":" + s.length;
}

// short factual conclusions worth keeping (EN + SR)
const FACT_RE = /\b(already|not started|not found|missing|exists|blocked|confirmed|done|fails?|failed|works|no such|does not|doesn't|već|nema|postoji|ne postoji|blokiran|gotov|radi|ne radi|nije)\b/i;
export function findingsIn(text) {
  const out = [];
  for (const raw of (text || "").split("\n")) {
    const bullet = /^\s*[-*•]\s+/.test(raw), l = raw.replace(/^\s*[-*•]\s*/, "").replace(/\*\*/g, "").trim();
    if (!l) continue;
    if (/^(FINDING|NALAZ)\s*:/i.test(l)) out.push(one(l.replace(/^(FINDING|NALAZ)\s*:\s*/i, ""), 200));
    // otherwise only short list items that state a fact about the work (not advice, questions or chat)
    else if (bullet && l.length >= 20 && l.length <= 160 && FACT_RE.test(l) && !/[?]/.test(l)
      && !/\b(you|your|ti|tvoj|should|need|treba|keep|let me|i will|next action|from what is known)\b/i.test(l)) out.push(one(l, 200));
  }
  return out;
}

// ---------------------------------------------------------------- STATE LEDGER
export function emptyLedger() { return { v: 4, goal: "", reqs: [], files: {}, cmds: [], errs: [], facts: [], plan: "", last: "", dropped: 0 }; }

/** Fold a list of AgentMessages (oldest first) into the ledger. Pure, deterministic, ms-fast. */
export function foldLedger(L, msgs) {
  const calls = new Map();   // toolCallId -> {name, args}
  let t = 0;
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    t++;
    if (m.role === "user") {
      const s = userText(textOf(m));
      if (!s) continue;
      if (!L.goal) L.goal = one(s, 300);
      L.reqs.push(one(s, 200)); L.reqs = L.reqs.slice(-CFG.LEDGER_REQS);
    } else if (m.role === "assistant") {
      const s = textOf(m); if (s) L.last = one(s, 600);
      if (!L.facts) L.facts = [];
      for (const f of findingsIn(s)) { L.facts = L.facts.filter((x) => x !== f); L.facts.push(f); }
      L.facts = L.facts.slice(-CFG.LEDGER_FACTS);
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (!b || b.type !== "toolCall") continue;
        calls.set(b.id, { name: b.name, args: b.arguments || {} });
        const p = argPath(b.arguments);
        const act = /edit/i.test(b.name) ? "edited" : /write/i.test(b.name) ? "written" : /read/i.test(b.name) ? "read" : null;
        if (p && act) touch(L, p, act);
        if (p && plansIn(String(p)).length) L.plan = String(p);
        if (b.name === "bash" && b.arguments && typeof b.arguments.command === "string") {
          const cmd = b.arguments.command;
          const writes = /(^|[^0-9&>])>>?\s*(?!\/dev\/null)[^\s&]|\btee\b|\bsed -i\b|\bcp\b|\bmv\b|\brm\b|['"]wb?['"]\)/.test(cmd);
          const act2 = writes ? "bash, may have changed" : "bash";
          for (const p2 of pathsIn(cmd)) touch(L, p2, act2);
          const pl = plansIn(cmd); if (pl.length) L.plan = pl[pl.length - 1];
        }
      }
    } else if (m.role === "toolResult") {
      const c = calls.get(m.toolCallId);
      const out = textOf(m);
      if (c && c.name === "bash" && c.args && typeof c.args.command === "string") {
        const fail = !!m.isError || /(Command exited with code|Exit code:) ?[1-9]/.test(out);
        L.cmds.push((fail ? "✗ " : "✓ ") + one(c.args.command, 160)); L.cmds = L.cmds.slice(-CFG.LEDGER_CMDS);
      }
      if (m.isError) { L.errs.push(`${m.toolName || "tool"}: ${one(out, 220)}`); L.errs = L.errs.slice(-CFG.LEDGER_ERRS); }
    }
  }
  L.dropped += t;
  return L;
}
function touch(L, p, act) {
  const f = L.files[p] || (L.files[p] = { acts: [], n: 0 });
  if (!f.acts.includes(act)) f.acts.push(act);
  f.n = ++L._seq || (L._seq = 1);
}
function pruneFiles(L) {
  const keep = Object.entries(L.files).sort((a, b) => b[1].n - a[1].n).slice(0, CFG.LEDGER_FILES);
  L.files = Object.fromEntries(keep);
}

export function renderLedger(L, chainFile) {
  pruneFiles(L);
  const files = Object.entries(L.files).sort((a, b) => b[1].n - a[1].n)
    .map(([p, f]) => `- ${p} (${f.acts.filter((a) => !(a === "bash" && f.acts.includes("bash, may have changed"))).join(", ")})`).join("\n");
  let s = `[CONTEXT COMPACTED — no model, instant. State ledger of the earlier part of this session]\n`;
  if (L.goal) s += `GOAL (first request): ${L.goal}\n`;
  if (L.plan) { const task = currentTask(L.plan); if (task) s += `CURRENT TASK (verbatim from ${L.plan}): ${task}\n`; }
  if (L.facts && L.facts.length) s += `FINDINGS SO FAR (do not re-check these):\n${L.facts.map((f) => `- ${f}`).join("\n")}\n`;
  if (L.reqs.length) s += `LATEST REQUESTS:\n${L.reqs.map((r) => `- ${r}`).join("\n")}\n`;
  if (files) s += `FILES TOUCHED (newest first):\n${files}\n`;
  if (L.cmds.length) s += `LAST COMMANDS (✓ ok / ✗ failed):\n${L.cmds.map((c) => `- ${c}`).join("\n")}\n`;
  if (L.errs.length) s += `LAST ERRORS:\n${L.errs.map((e) => `- ${e}`).join("\n")}\n`;
  if (L.last) s += `LAST CONCLUSION: ${L.last}\n`;
  s += `Write new facts you establish as one line "FINDING: …" so they survive the next compaction. Full earlier text: ${chainFile}  (grep -n "<term>" it; relevant bits are auto-recalled into new questions). ` +
       `Re-read a file before editing it — your memory of its content was dropped.`;
  if (s.length > CFG.STUB_CAP) s = s.slice(0, CFG.STUB_CAP) + "\n…(capped)";
  return s;
}

/** Build the CompactionResult from Pi's preparation. Pure except for the chain path string. */
export function buildCompaction(ev, chainFile = CHAIN_FILE) {
  const prep = ev.preparation;
  let prevLedger = null, prevForeign = "";
  for (const e of ev.branchEntries || []) {
    if (e && e.type === "compaction") {
      if (e.details && e.details.source === "trim.js") { prevLedger = e.details.ledger || null; prevForeign = ""; }   // v2 stubs (no ledger) are dropped
      else { prevLedger = null; prevForeign = e.summary || ""; }   // a stock (model) compaction: keep its text, capped
    }
  }
  const L = prevLedger ? structuredClone(prevLedger) : emptyLedger();
  foldLedger(L, [...(prep.messagesToSummarize || []), ...(prep.turnPrefixMessages || [])]);
  for (const p of prep.fileOps ? prep.fileOps.edited || [] : []) touch(L, p, "edited");
  for (const p of prep.fileOps ? prep.fileOps.written || [] : []) touch(L, p, "written");
  let summary = renderLedger(L, chainFile);
  if (prevForeign) summary = `--- earlier model summary (before trim took over) ---\n${prevForeign.slice(0, CFG.FOREIGN_CAP)}${prevForeign.length > CFG.FOREIGN_CAP ? "…" : ""}\n\n` + summary;
  return {
    summary,
    firstKeptEntryId: prep.firstKeptEntryId,
    tokensBefore: prep.tokensBefore,
    details: { source: "trim.js", v: 3, noModel: true, chainFile, reason: ev.reason, ledger: L },
  };
}

// ---------------------------------------------------------------- SOFT PRUNE of old tool outputs
/** Mutates `messages` (a clone Pi gives us): replaces content of tool results whose id is in `pruned`. */
export function applyPrune(messages, pruned) {
  const cmdOf = new Map();
  for (const m of messages) if (m && m.role === "assistant" && Array.isArray(m.content))
    for (const b of m.content) if (b && b.type === "toolCall") cmdOf.set(b.id, (b.arguments && (b.arguments.command || argPath(b.arguments))) || b.name);
  let n = 0;
  for (const m of messages) {
    if (m && m.role === "toolResult" && pruned.has(m.toolCallId)) {
      const t = textOf(m);
      m.content = [{ type: "text", text: `[old ${m.toolName || "tool"} output trimmed (${t.length} chars). It showed: ${digest(cmdOf.get(m.toolCallId), t)}. Re-run only if you need the exact lines.]` }];
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- LOOP GUARD
/** Decide (once per tool-call id, recorded in `notes`) which tool results get a loop note; then append the notes.
 *  Pure given (messages, notes, taskFn): the same inputs always give the same output -> stable prompt prefix. */
export function loopGuard(messages, notes, taskFn) {
  const seenCmd = new Map(), seenText = new Map(), callCmd = new Map();
  let lastAsstKey = null, added = 0;
  for (const m of messages) {
    if (!m) continue;
    if (m.role === "assistant") {
      const k = normText(textOf(m));
      lastAsstKey = k && k.length >= 40 ? k : null;
      if (lastAsstKey) seenText.set(lastAsstKey, (seenText.get(lastAsstKey) || 0) + 1);
      if (Array.isArray(m.content)) for (const b of m.content)
        if (b && b.type === "toolCall" && b.name === "bash" && b.arguments && typeof b.arguments.command === "string") callCmd.set(b.id, normCmd(b.arguments.command));
    } else if (m.role === "toolResult") {
      const id = m.toolCallId, cmd = callCmd.get(id);
      if (!notes.has(id)) {
        let note = "";
        const prev = cmd ? seenCmd.get(cmd) : null;
        const textRepeats = lastAsstKey ? seenText.get(lastAsstKey) - 1 : 0;
        if (prev) note = `you already ran this exact command earlier; it returned: ${prev}.`;
        else if (textRepeats >= CFG.REPEAT_TEXT_MIN && (textRepeats - CFG.REPEAT_TEXT_MIN) % 3 === 0) note = `your plan text above is the same as ${textRepeats} earlier turn(s) — you are going in circles.`;
        if (note) {
          const task = taskFn ? taskFn() : "";
          note = `[trim loop guard: ${note}${task ? ` CURRENT TASK (verbatim): ${task}` : ""} Do not repeat it: decide, write what you know as "FINDING: …", or if the task is blocked/already done mark it [!]/[x] in the plan and stop.]`;
          added++;
        }
        notes.set(id, note);
      }
      if (cmd && !seenCmd.has(cmd)) seenCmd.set(cmd, digest(cmd, textOf(m)));
    }
  }
  let applied = 0;
  for (const m of messages) {
    const note = m && m.role === "toolResult" ? notes.get(m.toolCallId) : "";
    if (note) { m.content = [...(Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content || "") }]), { type: "text", text: "\n" + note }]; applied++; }
  }
  return { added, applied };
}
/** Adds to `pruned` every big tool result except the newest PRUNE_KEEP_LAST. Returns how many were added. */
export function growPrune(messages, pruned, keepLast = CFG.PRUNE_KEEP_LAST, skip = null) {
  const results = messages.filter((m) => m && m.role === "toolResult");
  let added = 0;
  for (const m of results.slice(0, Math.max(0, results.length - keepLast))) {
    if (skip && skip.has(m.toolCallId)) continue;
    if (!pruned.has(m.toolCallId) && textOf(m).length >= CFG.PRUNE_MIN_CHARS) { pruned.add(m.toolCallId); added++; }
  }
  return added;
}

// ---------------------------------------------------------------- v5: spill / dup / supersede / arg purge
function callsOf(messages) {
  const calls = new Map();
  for (const m of messages) if (m && m.role === "assistant" && Array.isArray(m.content))
    for (const b of m.content) if (b && b.type === "toolCall") calls.set(b.id, { name: b.name, args: b.arguments || {}, block: b });
  return calls;
}
/** read-like key of a call: same key later = the earlier output is superseded. Only full reads / exact same command. */
function readKey(c) {
  if (!c) return null;
  const a = c.args || {};
  if (/read/i.test(c.name) && argPath(a) && a.offset == null && a.limit == null && a.line_start == null) return "read:" + argPath(a);
  if (c.name === "bash" && typeof a.command === "string") return "bash:" + normCmd(a.command);
  return null;
}
/** Decide, ONCE per tool-call id, what a NEW tool result becomes (spill / dup / keep). spillFn(id, text) -> path. */
export function decideNew(messages, st, spillFn) {
  const calls = callsOf(messages);
  for (const m of messages) {
    if (!m || m.role !== "toolResult" || st.decided.has(m.toolCallId)) continue;
    const id = m.toolCallId, c = calls.get(id), t = textOf(m);
    if (isProtectedCall(c)) { st.protect.add(id); st.decided.set(id, null); continue; }
    if (m.isError) { st.decided.set(id, null); continue; }
    if (t.length >= CFG.SPILL_CHARS) {
      const path = spillFn ? spillFn(id, t) : "(not saved)";
      st.decided.set(id, `[big ${m.toolName || "tool"} output (${t.length} chars, ${t.split("\n").length} lines) saved to ${path} — read it with sed -n / grep for the part you need. Start:]\n${t.slice(0, CFG.SPILL_HEAD)}\n…\n[end of it:]\n${t.slice(-CFG.SPILL_TAIL)}`);
      continue;
    }
    if (t.length >= CFG.DUP_MIN_CHARS) {
      const h = hashText(t), first = st.hashes.get(h);
      if (first && first !== id) { st.decided.set(id, `[same output as an earlier ${m.toolName || "tool"} call (${t.length} chars): ${digest(c && c.args && c.args.command, t)} — nothing changed since then.]`); continue; }
      st.hashes.set(h, id);
    }
    st.decided.set(id, null);
  }
}
/** At a prune threshold only: older reads superseded by a later identical read / re-run; big args of old writes purged. */
export function growStage(messages, st) {
  const calls = callsOf(messages), lastKey = new Map();
  for (const m of messages) if (m && m.role === "toolResult") { const k = readKey(calls.get(m.toolCallId)); if (k) lastKey.set(k, m.toolCallId); }
  let sup = 0, arg = 0;
  for (const m of messages) {
    if (!m || m.role !== "toolResult" || st.protect.has(m.toolCallId)) continue;
    const k = readKey(calls.get(m.toolCallId));
    if (k && lastKey.get(k) !== m.toolCallId && !st.superseded.has(m.toolCallId) && textOf(m).length >= CFG.DUP_MIN_CHARS) { st.superseded.add(m.toolCallId); sup++; }
  }
  const okIds = new Set(messages.filter((m) => m && m.role === "toolResult" && !m.isError).map((m) => m.toolCallId));
  const ids = [...calls.keys()];
  for (const id of ids.slice(0, Math.max(0, ids.length - CFG.ARG_KEEP_LAST))) {
    const c = calls.get(id);
    if (!/write/i.test(c.name) || st.argPurged.has(id) || !okIds.has(id) || isProtectedCall(c)) continue;
    if (Object.values(c.args).some((v) => typeof v === "string" && v.length >= CFG.ARG_PURGE_CHARS)) { st.argPurged.add(id); arg++; }
  }
  return { sup, arg };
}
/** Apply every recorded decision to what is sent (Pi gives us a clone). Deterministic. */
export function applyDecisions(messages, st) {
  let n = 0;
  for (const m of messages) {
    if (!m) continue;
    if (m.role === "toolResult") {
      const id = m.toolCallId;
      if (st.superseded.has(id)) { m.content = [{ type: "text", text: `[older output superseded: the same file / command was read again later — see the newer output.]` }]; n++; }
      else if (st.decided.get(id)) { m.content = [{ type: "text", text: st.decided.get(id) }]; n++; }
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      for (let i = 0; i < m.content.length; i++) {
        const b = m.content[i];
        if (!b || b.type !== "toolCall" || !st.argPurged.has(b.id)) continue;
        const a = { ...(b.arguments || {}) }, p = argPath(a) || "the file";
        for (const [k, v] of Object.entries(a)) if (typeof v === "string" && v.length >= CFG.ARG_PURGE_CHARS) a[k] = `[omitted ${v.length} chars — already written to ${p}; read the file if you need it]`;
        m.content[i] = { ...b, arguments: a }; n++;
      }
    }
  }
  return n;
}
export function newContextState() { return { decided: new Map(), hashes: new Map(), protect: new Set(), superseded: new Set(), argPurged: new Set(), pruned: new Set(), loopNotes: new Map() }; }
/** The whole `context` step, pure except spillFn: what the extension and the offline test both run. */
export function processContext(messages, st, pct, armed, opts = {}) {
  // same order on every call -> identical bytes for identical history (KV cache): decide -> grow at thresholds -> apply
  decideNew(messages, st, opts.spillFn);
  const events = [];
  if (pct != null) CFG.PRUNE_STAGES.forEach(([at, keep], i) => {
    if (pct < at) { armed[i] = true; return; }
    if (!armed[i]) return;
    armed[i] = false;
    const added = growPrune(messages, st.pruned, keep, st.protect), g = growStage(messages, st);
    events.push({ at, added, ...g });
  });
  const applied = applyDecisions(messages, st);
  const lg = loopGuard(messages, st.loopNotes, opts.taskFn);
  const pr = st.pruned.size ? applyPrune(messages, new Set([...st.pruned].filter((id) => !st.superseded.has(id)))) : 0;
  return { changed: applied + lg.applied + pr > 0, events, loopAdded: lg.added };
}

// ---------------------------------------------------------------- embed service
function embedTexts(texts) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify({ texts }));
    const req = http.request({ host: EMBED_HOST, port: EMBED_PORT, path: "/embed", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": payload.length }, timeout: 5000 },
      (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => { try { resolve(JSON.parse(d).vectors || null); } catch { resolve(null); } }); });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.write(payload); req.end();
  });
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return !!e && e.code === "EPERM"; } }
function cleanupDeadChains() {
  try {
    if (!existsSync(OVERFLOW_DIR)) return;
    for (const f of readdirSync(OVERFLOW_DIR)) {
      const m = /^chain-(\d+)\.(md|vec\.jsonl)$/.exec(f) || /^spill-(\d+)-.+\.txt$/.exec(f);
      if (!m) { try { rmSync(join(OVERFLOW_DIR, f)); } catch {} continue; }
      const pid = Number(m[1]);
      if (pid !== process.pid && !pidAlive(pid)) { try { rmSync(join(OVERFLOW_DIR, f)); } catch {} }
    }
  } catch {}
}

// ---------------------------------------------------------------- extension
export default (pi) => {
  cleanupDeadChains();
  try { mkdirSync(OVERFLOW_DIR, { recursive: true }); } catch {}

  const vecs = [];              // {ts, t, v} — in memory; mirrored to VEC_FILE
  let archivedBefore = 0;       // messages with timestamp < this are no longer in context (recall only those)
  const cst = newContextState(); // every per-id decision (spill/dup/prune/supersede/arg purge/loop notes), made once
  const armed = CFG.PRUNE_STAGES.map(() => true);   // each stage fires once per crossing, re-armed below it
  let planPath = "", planCwd = "";

  // 1) background capture — text AND tool activity (in agent work ~95% of replies are pure tool calls)
  const record = (role, ts, s) => {
    if (!s) return;
    appendFileSync(CHAIN_FILE, `\n### ${role} @${new Date(ts).toISOString()}\n${s}\n`);
    const parts = chunks(s);
    embedTexts(parts).then((v) => {
      if (!v || v.length !== parts.length) return;
      const rows = parts.map((t, i) => ({ ts, t: `(${role}) ${t}`, v: v[i] }));
      vecs.push(...rows);
      try { appendFileSync(VEC_FILE, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); } catch {}
    }).catch(() => {});
  };
  pi.on("message_end", (ev) => {
    try {
      const m = ev && ev.message;
      if (!m) return;
      const ts = m.timestamp || Date.now();
      if (m.role === "user") record("user", ts, userText(textOf(m)));
      else if (m.role === "assistant") {
        const calls = (Array.isArray(m.content) ? m.content : []).filter((b) => b && b.type === "toolCall").map((b) => {
          const a = b.arguments || {};
          const what = typeof a.command === "string" ? a.command : argPath(a) || JSON.stringify(a);
          return `[${b.name}] ${one(what, 300)}`;
        });
        record("assistant", ts, [textOf(m), ...calls].filter(Boolean).join("\n"));
      } else if (m.role === "toolResult") {
        const t = textOf(m);
        if (!t) return;
        const short = t.length <= 700 ? t : t.slice(0, 350) + "\n…\n" + t.slice(-350);
        record(`result ${m.toolName || "tool"}${m.isError ? " ERROR" : ""}`, ts, short);
      }
    } catch {}
  });

  pi.on("session_shutdown", (ev) => {
    if (ev && ev.reason === "quit") {
      try { rmSync(CHAIN_FILE); } catch {} try { rmSync(VEC_FILE); } catch {}
      try { for (const f of readdirSync(OVERFLOW_DIR)) if (f.startsWith(`spill-${process.pid}-`)) rmSync(join(OVERFLOW_DIR, f)); } catch {}
    }
  });

  // 2) native no-model compaction
  pi.on("session_before_compact", async (ev) => {
    try {
      if (!ev || !ev.preparation) return undefined;
      const compaction = buildCompaction(ev);
      const kept = (ev.branchEntries || []).find((e) => e && e.id === ev.preparation.firstKeptEntryId);
      const kts = kept && kept.message && kept.message.timestamp;
      archivedBefore = kts || Date.now();
      cst.pruned.clear(); cst.superseded.clear(); cst.argPurged.clear(); cst.loopNotes.clear(); armed.fill(true);   // fresh context after compaction
      return { compaction };
    } catch {
      return undefined;                          // any error -> stock Pi compaction
    }
  });

  // 3) context: spill / dup / loop guard on new outputs; prune + supersede + arg purge at the thresholds (prefix-stable)
  pi.on("context", (ev, ctx) => {
    try {
      const u = ctx && typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
      const pct = u && u.percent != null ? u.percent / 100 : null;
      for (const m of ev.messages) {   // the plan file the agent is working from (newest mention wins)
        if (m && m.role === "assistant" && Array.isArray(m.content)) for (const b of m.content) {
          if (!b || b.type !== "toolCall" || !b.arguments) continue;
          const pl = plansIn(String(b.arguments.command || argPath(b.arguments) || ""));
          if (pl.length) { planPath = pl[pl.length - 1]; planCwd = (ctx && ctx.cwd) || process.cwd(); }
        }
      }
      const r = processContext(ev.messages, cst, pct, armed, {
        taskFn: () => (planPath ? currentTask(planPath, planCwd) : ""),
        spillFn: (id, text) => {
          const f = join(OVERFLOW_DIR, `spill-${process.pid}-${String(id).replace(/[^\w-]/g, "_").slice(0, 60)}.txt`);
          try { writeFileSync(f, text); } catch {}
          // index the WHOLE spilled output for recall (context-mode idea): chunks embedded into the pool,
          // ts = now, so it is recalled only after a later compaction archives it (not while still in context)
          try {
            const parts = chunks(text);
            embedTexts(parts).then((v) => {
              if (!v || v.length !== parts.length) return;
              const rows = parts.map((t, i) => ({ ts: Date.now(), t: `(spill ${f}) ${t}`, v: v[i] }));
              vecs.push(...rows);
              try { appendFileSync(VEC_FILE, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); } catch {}
            }).catch(() => {});
          } catch {}
          return f;
        },
      });
      if (ctx && ctx.ui) {
        for (const e of r.events) { try { ctx.ui.notify(`trim: at ${Math.round(e.at * 100)}% — ${e.added} old outputs trimmed, ${e.sup} superseded, ${e.arg} write args omitted (history kept)`, "info"); } catch {} }
        if (r.loopAdded) { try { ctx.ui.notify(`trim: loop guard — ${r.loopAdded} repeat(s) flagged to the model`, "warning"); } catch {} }
      }
      return r.changed ? { messages: ev.messages } : undefined;
    } catch { return undefined; }
  });

  // 4) auto-recall from archived history only
  pi.on("input", async (ev) => {
    try {
      if (!ev || ev.source !== "interactive") return { action: "continue" };
      const q = (ev.text || "").trim();
      if (q.startsWith("/") || q.length < 4) return { action: "continue" };
      const pool = vecs.filter((c) => c.ts < archivedBefore);
      if (pool.length === 0) return { action: "continue" };
      const qv = await embedTexts([q]);
      if (!qv || !qv[0]) return { action: "continue" };
      const kws = keywords(q), seen = new Set();
      const picked = pool.map((c) => {
        const cos = cosine(qv[0], c.v), low = c.t.toLowerCase();
        const kw = kws.reduce((s, k) => s + (low.includes(k) ? 1 : 0), 0);
        const idh = idHits(q, c.t);   // exact identifier (substring) hits — beats MiniLM on names/paths
        return { t: c.t, cos, kw, idh, score: cos + 0.1 * kw + 0.2 * Math.min(idh, CFG.ID_MAX_HITS) };
      }).filter((x) => x.cos >= CFG.SEM_STRONG || (x.cos >= CFG.SEM_WEAK && x.kw >= 1) || x.idh >= 1).sort((a, b) => b.score - a.score)
        .filter((x) => (seen.has(x.t) ? false : (seen.add(x.t), true))).slice(0, CFG.RECALL_MAX).map((x) => x.t);
      if (picked.length === 0) return { action: "continue" };
      let snip = picked.join("\n");
      if (snip.length > CFG.RECALL_CAP) snip = snip.slice(0, CFG.RECALL_CAP) + "…";
      return { action: "transform", text: `[AUTO-RECALL — earlier, already-compacted context that may matter]\n${snip}\n[end]\n\n${q}`, images: ev.images };
    } catch { return { action: "continue" }; }
  });

  pi.registerCommand("trim", {
    description: "Instant NO-MODEL compaction now (state ledger + archive + recall), then continue.",
    handler: async (args, ctx) => {
      try {
        ctx.compact({
          onComplete: (r) => {
            try { ctx.ui.notify(`Trimmed (no model). tokensBefore=${r.tokensBefore}. Archive: ${CHAIN_FILE}`, "info"); } catch {}
            if (typeof pi.sendUserMessage === "function") pi.sendUserMessage("nastavi").catch(() => {});
          },
          onError: (e) => { try { ctx.ui.notify(`/trim: ${e && e.message ? e.message : e}`, "error"); } catch {} },
        });
      } catch (err) { try { ctx.ui.notify(`/trim failed: ${err && err.message ? err.message : err}`, "error"); } catch {} }
    },
  });
};
