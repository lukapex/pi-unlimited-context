// Offline test for trim.js v3 on REAL Pi session files (no TUI, no GPU).
//   ~/AI/Local/node/bin/node ~/AI/Local/pi-ext/test-trim.mjs [session.jsonl ...]   (default: 4 biggest sessions)
// Runs Pi's own prepareCompaction() on the session, then our buildCompaction(), and the soft-prune functions.
// Reports: time, tokens before/after, ledger size, prune saving, sanity checks. Exit code 1 on a failed check.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
const PI = join(homedir(), "AI/Local/node/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js");
const { prepareCompaction, estimateTokens } = await import(PI);
const T = await import(new URL("./trim.js", import.meta.url));

const SET = { enabled: true, reserveTokens: 4000, keepRecentTokens: 3000 };
let fails = 0;
const check = (ok, msg) => { if (!ok) { fails++; console.log("   FAIL: " + msg); } };

function pathOf(file) {
  const es = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.id);
  const byId = new Map(es.map((e) => [e.id, e]));
  const out = []; let cur = es[es.length - 1];
  while (cur) { out.push(cur); cur = cur.parentId ? byId.get(cur.parentId) : null; }
  return out.reverse();
}
const tok = (msgs) => msgs.reduce((s, m) => s + (m ? estimateTokens(m) : 0), 0);

let files = process.argv.slice(2);
if (!files.length) {
  const root = join(homedir(), ".pi/agent/sessions");
  files = readdirSync(root).flatMap((d) => readdirSync(join(root, d)).map((f) => join(root, d, f)))
    .filter((f) => f.endsWith(".jsonl")).sort((a, b) => statSync(b).size - statSync(a).size).slice(0, 4);
}

for (const f of files) {
  const path = pathOf(f);
  const msgs = path.filter((e) => e.type === "message").map((e) => e.message);
  console.log(`\n== ${f.split("/").slice(-1)[0]}  entries=${path.length} msgs=${msgs.length} ~${tok(msgs)} tok total`);
  const prep = prepareCompaction(path, SET);
  if (!prep) { console.log("   (nothing to compact)"); continue; }
  const ev = { preparation: prep, branchEntries: path, reason: "manual" };
  const t0 = performance.now();
  const res = T.buildCompaction(ev, "/tmp/chain-test.md");
  const ms = performance.now() - t0;
  const keptIdx = path.findIndex((e) => e.id === prep.firstKeptEntryId);
  const kept = path.slice(keptIdx).filter((e) => e.type === "message").map((e) => e.message);
  const after = Math.ceil(res.summary.length / 4) + tok(kept);
  console.log(`   compaction: ${ms.toFixed(1)} ms | dropped msgs=${prep.messagesToSummarize.length} | tokensBefore=${prep.tokensBefore} -> after≈${after} (summary ${res.summary.length} chars ≈${Math.ceil(res.summary.length / 4)} tok)`);
  console.log("   ledger: files=" + Object.keys(res.details.ledger.files).length + " cmds=" + res.details.ledger.cmds.length + " errs=" + res.details.ledger.errs.length);
  const li = res.summary.indexOf("[CONTEXT COMPACTED");
  console.log("   --- ledger ---\n   " + res.summary.slice(li).split("\n").slice(0, 22).map((l) => l.slice(0, 150)).join("\n   "));
  check(ms < 200, "compaction must be instant (<200ms)");
  check(res.summary.length <= T.CFG.STUB_CAP + T.CFG.FOREIGN_CAP + 120, "summary over cap");
  check(res.firstKeptEntryId === prep.firstKeptEntryId, "keep boundary changed");
  check(!res.summary.includes("RECENT CONTEXT KEPT VERBATIM"), "verbatim tail duplicated");
  check(JSON.stringify(res.details).length < 60000, "details too big");

  // chained compaction: feed our own result back as the previous compaction -> ledger must merge, not nest
  const fakeEntry = { type: "compaction", id: "x", summary: res.summary, details: res.details };
  const res2 = T.buildCompaction({ preparation: prep, branchEntries: [...path, fakeEntry], reason: "threshold" }, "/tmp/chain-test.md");
  check(!res2.summary.includes("earlier summary"), "trim ledger got nested as foreign summary");
  check(res2.summary.length <= T.CFG.STUB_CAP + 20, "chained summary over cap");

  // soft prune: what would be sent with old tool outputs trimmed
  const clone = structuredClone(msgs), pruned = new Set();
  const added = T.growPrune(clone, pruned);
  T.applyPrune(clone, pruned);
  const again = structuredClone(msgs); T.applyPrune(again, pruned);
  console.log(`   soft prune: ${added} tool outputs -> ~${tok(msgs)} tok -> ~${tok(clone)} tok (-${Math.round(100 - tok(clone) / tok(msgs) * 100)}%)`);
  check(JSON.stringify(clone) === JSON.stringify(again), "prune not deterministic (KV prefix would break)");
  const lastResults = msgs.filter((m) => m.role === "toolResult").slice(-T.CFG.PRUNE_KEEP_LAST).map((m) => m.toolCallId);
  check(lastResults.every((id) => !pruned.has(id)), "newest tool outputs were pruned");
}

// ---- v4 loop guard / digest / findings / plan task, on a synthetic replay of the 12.12 qwen loop
{
  console.log("\n== v4: loop guard on a synthetic qwen loop");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "trimtest-")), plan = join(dir, ".arrow/plans/q.md");
  (await import("node:fs")).mkdirSync(join(dir, ".arrow/plans"), { recursive: true });
  writeFileSync(plan, "# queue\n- [x] 3.1 done\n- [ ] 4.1 QT+MW: DailyVp and Vwap guard\n      (look at Gex/QT for the pattern)\n- [ ] 4.2 PROPOSAL ONLY\n");
  const grepOut = "a/Gex.cs:173:#if PROTECTED\nb/DailyVp.cs:277:#if PROTECTED\nc/Vwap.java:39: // TODO";
  const asst = (id, cmd, text = "From what is known: 4.1 Gex guard already in code. Next action: confirm guards.") =>
    ({ role: "assistant", content: [{ type: "text", text }, { type: "toolCall", id, name: "bash", arguments: { command: cmd } }] });
  const res = (id, out) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: out }] });
  const cmdA = `cd ${dir} && grep -n PROTECTED .arrow/plans/q.md Gex DailyVp`;
  const msgs = [{ role: "user", content: "nastavi red zadataka" },
    asst("1", cmdA, "Reading the plan."), res("1", grepOut),
    asst("2", "ls Gex", "From what is known: 4.1 Gex guard already in code. Next action: confirm guards."), res("2", "Gex.cs"),
    asst("3", "ls DailyVp"), res("3", "DailyVp.cs"),
    asst("4", "ls Vwap"), res("4", "Vwap.cs"),
    asst("5", cmdA, "Checking again."), res("5", grepOut)];
  const notes = new Map(), task = () => T.currentTask(plan);
  const m1 = structuredClone(msgs), r1 = T.loopGuard(m1, notes, task);
  const t5 = T.textOf(m1[m1.length - 1]), t4 = T.textOf(m1[8]);
  console.log("   flagged:", r1.added, "| note on repeat cmd:", /already ran this exact command/.test(t5), "| note on repeated text:", /going in circles/.test(t4));
  console.log("   task quoted:", task());
  check(/already ran this exact command/.test(t5), "exact repeat of a command not flagged");
  check(/going in circles/.test(t4), "repeated plan paragraph not flagged");
  check(/4\.1 QT\+MW: DailyVp and Vwap guard \(look at Gex\/QT/.test(t5), "current task not quoted verbatim");
  const m2 = structuredClone(msgs); T.loopGuard(m2, notes, task);
  check(JSON.stringify(m1) === JSON.stringify(m2), "loop guard not stable between calls (KV prefix would break)");
  check(!/loop guard/.test(T.textOf(m1[2])), "first run of a command was flagged");
  const d = T.digest(cmdA, grepOut);
  console.log("   digest:", d);
  check(/3 matching lines in 3 file/.test(d), "grep digest wrong");
  const pr = structuredClone(msgs), ps = new Set(["1"]); T.applyPrune(pr, ps);
  check(/It showed: 3 matching lines/.test(T.textOf(pr[2])), "pruned output lost its digest");
  const L = T.foldLedger(T.emptyLedger(), msgs.concat([{ role: "assistant", content: [{ type: "text", text: "FINDING: Vwap has no license bit yet\n- DailyVp guard already exists on QT and MW" }] }]));
  console.log("   facts:", L.facts, "| plan:", L.plan);
  check(L.facts.some((f) => /Vwap has no license bit/.test(f)), "FINDING line not kept");
  check(L.facts.some((f) => /DailyVp guard already exists/.test(f)), "factual conclusion not kept");
  check(!L.facts.some((f) => /^Next action/i.test(f)), "plan chatter kept as a finding");
  L.plan = plan;
  const led = T.renderLedger(L, "/tmp/chain-test.md");
  check(/CURRENT TASK \(verbatim from/.test(led) && /FINDINGS SO FAR/.test(led), "ledger misses task/findings");
}

// ---- v5: spill / dup / supersede / arg purge / protected (synthetic), then a call-by-call replay of real sessions
{
  console.log("\n== v5: synthetic");
  const big = Array.from({ length: 900 }, (_, i) => `line ${i} some log text here`).join("\n");   // ~26k chars
  const fileTxt = Array.from({ length: 60 }, (_, i) => `code ${i};`).join("\n");
  const A = (id, name, args) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
  const Rz = (id, name, text, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }] });
  const writeBody = "x".repeat(5000);
  const msgs = [{ role: "user", content: "go" },
    A("b1", "bash", { command: "journalctl -b" }), Rz("b1", "bash", big),
    A("r1", "read", { path: "/p/a.cs" }), Rz("r1", "read", fileTxt),
    A("w1", "write", { path: "/p/b.cs", content: writeBody }), Rz("w1", "write", "ok"),
    A("pl", "read", { path: "/p/.arrow/plans/q.md" }), Rz("pl", "read", fileTxt + "\nplan"),
    A("b2", "bash", { command: "grep -n x /p" }), Rz("b2", "bash", fileTxt),     // same text as r1 -> dup
    A("r2", "read", { path: "/p/a.cs" }), Rz("r2", "read", fileTxt + "\n// changed"),
    A("pl2", "read", { path: "/p/.arrow/plans/q.md" }), Rz("pl2", "read", fileTxt + "\nplan v2"),
    A("x1", "bash", { command: "ls" }), Rz("x1", "bash", "a"), A("x2", "bash", { command: "ls -la" }), Rz("x2", "bash", "b"),
    A("x3", "bash", { command: "pwd" }), Rz("x3", "bash", "c"), A("x4", "bash", { command: "date" }), Rz("x4", "bash", "d")];
  const st = T.newContextState(), armed = T.CFG.PRUNE_STAGES.map(() => true), spilled = [];
  const opts = { spillFn: (id, t) => { spilled.push(id); return "/tmp/spill-" + id + ".txt"; } };
  const c1 = structuredClone(msgs); T.processContext(c1, st, 0.3, armed, opts);
  const txt = (arr, id) => T.textOf(arr.find((m) => m.role === "toolResult" && m.toolCallId === id));
  check(spilled.length === 1 && /saved to \/tmp\/spill-b1/.test(txt(c1, "b1")) && txt(c1, "b1").length < 3000, "big output not spilled");
  check(/same output as an earlier read call/.test(txt(c1, "b2")) === false && /same output as an earlier/.test(txt(c1, "b2")), "dup not detected");
  check(!/superseded/.test(txt(c1, "r1")), "supersede must wait for a threshold");
  const c1b = structuredClone(msgs); T.processContext(c1b, st, 0.31, armed, opts);
  check(JSON.stringify(c1) === JSON.stringify(c1b), "not stable between calls below the threshold");
  check(spilled.length === 1, "spill written twice");
  const c2 = structuredClone(msgs); const r2 = T.processContext(c2, st, 0.6, armed, opts);
  console.log("   threshold event:", JSON.stringify(r2.events));
  check(/superseded/.test(txt(c2, "r1")) && !/superseded/.test(txt(c2, "r2")), "older read not superseded / newest touched");
  check(!/superseded|trimmed/.test(txt(c2, "pl")), "protected plan read was trimmed");
  const w = c2.find((m) => m.role === "assistant" && m.content[0].id === "w1").content[0].arguments.content;
  check(/^\[omitted 5000 chars — already written to \/p\/b\.cs/.test(w), "old write argument not purged");
  check(msgs[5].content[0].arguments.content === writeBody, "original history was mutated");
  const c3 = structuredClone(msgs); T.processContext(c3, st, 0.61, armed, opts);
  check(JSON.stringify(c2) === JSON.stringify(c3), "not stable after the threshold");
}
{
  console.log("\n== v5: call-by-call replay of real sessions (32k window): old trim (v4) vs new (v5)");
  const CTX = 32768, save = { ...T.CFG };
  for (const f of files) {
    const msgs = pathOf(f).filter((e) => e.type === "message").map((e) => e.message);
    const calls = []; msgs.forEach((m, i) => { if (m.role === "user" || m.role === "toolResult") calls.push(i + 1); });
    const res = {};
    for (const mode of ["v4", "v5"]) {
      Object.assign(T.CFG, save);
      if (mode === "v4") Object.assign(T.CFG, { SPILL_CHARS: Infinity, DUP_MIN_CHARS: Infinity, ARG_PURGE_CHARS: Infinity });
      const st = T.newContextState(), armed = T.CFG.PRUNE_STAGES.map(() => true);
      let prev = null, busts = 0, sentSum = 0, peak = 0, start = 0;
      for (const k of calls) {
        let window = msgs.slice(start, k);
        let sent = structuredClone(window);
        const pct0 = tok(sent) / CTX;
        T.processContext(sent, st, pct0, armed, { spillFn: (id) => "/tmp/s-" + id });
        let t = tok(sent);
        if (t > CTX * 0.9) {           // emulate a compaction: keep the newest ~25% of the window
          start = Math.max(start, k - Math.ceil((k - start) / 4)); st.pruned.clear(); st.superseded.clear(); st.argPurged.clear(); armed.fill(true);
          window = msgs.slice(start, k); sent = structuredClone(window); T.processContext(sent, st, tok(sent) / CTX, armed, {}); t = tok(sent); prev = null; busts++;
        }
        if (prev && JSON.stringify(sent.slice(0, prev.length)) !== JSON.stringify(prev)) busts++;
        prev = sent; sentSum += t; peak = Math.max(peak, t);
      }
      res[mode] = { busts, avg: Math.round(sentSum / calls.length), peak };
    }
    Object.assign(T.CFG, save);
    console.log(`   ${f.split("/").pop().slice(0, 19)} calls=${calls.length} | v4 avg ${res.v4.avg} tok, peak ${res.v4.peak}, cache rebuilds ${res.v4.busts} | v5 avg ${res.v5.avg}, peak ${res.v5.peak}, rebuilds ${res.v5.busts}`);
    check(res.v5.busts <= res.v4.busts + 2, "v5 rebuilds the cache noticeably more often than v4");
  }
}
console.log(fails ? `\n${fails} check(s) FAILED` : "\nALL CHECKS PASSED");
process.exit(fails ? 1 : 0);
