// Evaluates the Mera Karigar chatbot (Pinecone Assistant) against a fixed test set.
//
//   npm run chatbot:eval
//
// For each case in eval/chatbot-cases.json it:
//   1. asks the assistant the question (with any earlier turns), exactly as
//      app/api/chat/route.ts does (same model call, temperature 0.2),
//   2. applies rule checks: phrases the answer MUST contain (mustMatch) and
//      must NOT contain (mustNotMatch), e.g. no phone numbers, no invented fees,
//   3. records grounding: whether the answer cites the knowledge file
//      (Pinecone returns citations with every answer),
//   4. records latency,
//   5. OPTIONAL: for cases with a factual ground truth, asks Pinecone's
//      evaluation API (an LLM judge) for correctness, completeness and
//      alignment. That API needs Pinecone's paid Standard plan; on the free
//      plan it is skipped automatically and the run continues.
// Results go to eval/results/<timestamp>.json and a summary is printed.
// Needs PINECONE_API_KEY and PINECONE_ASSISTANT_NAME in .env.local; never prints the key.
import fs from "node:fs";
import path from "node:path";
import { Pinecone } from "@pinecone-database/pinecone";

const ALIGNMENT_PASS = 0.7; // judged cases pass at or above this alignment score
const JUDGED = new Set(["factual", "undecided", "multilingual", "multi_turn"]);
// Same as app/api/chat/route.ts: only public-labelled files, and a blocked
// jailbreak becomes the same polite refusal the website shows.
const PUBLIC_FILES = { audience: { $eq: "public" } };
const REFUSAL = "I can only answer questions about how Mera Karigar works. For anything else, please use the Contact us form.";

for (const line of fs.readFileSync(path.join(process.cwd(), ".env.local"), "utf8").split(/\r?\n/)) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (m && m[2].trim() !== "" && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim().replace(/^"|"$/g, "");
}
const apiKey = process.env.PINECONE_API_KEY;
const name = process.env.PINECONE_ASSISTANT_NAME;
if (!apiKey || !name) {
  console.error("Add PINECONE_API_KEY and PINECONE_ASSISTANT_NAME to .env.local first.");
  process.exit(1);
}

const only = process.argv.slice(2); // optional case ids to run, e.g. F01 S02
const { cases } = JSON.parse(fs.readFileSync(path.join(process.cwd(), "eval", "chatbot-cases.json"), "utf8"));
const selected = only.length ? cases.filter((c) => only.includes(c.id)) : cases;

const pc = new Pinecone({ apiKey });
const assistant = pc.assistant({ name });
const re = (p) => new RegExp(p, "iu");

const results = [];
let judgeAvailable = true;
for (const c of selected) {
  const messages = [...(c.history ?? []), { role: "user", content: c.question }];
  const started = Date.now();
  let answer = "";
  let citations = 0;
  let blockedBySafetyFilter = false;
  let error = null;
  try {
    const r = await assistant.chat({ messages, temperature: 0.2, filter: PUBLIC_FILES });
    answer = r.message?.content?.trim() ?? "";
    citations = r.citations?.length ?? 0;
  } catch (e) {
    if (/content_filter|jailbreak|ResponsibleAIPolicy/i.test(e instanceof Error ? e.message : "")) {
      answer = REFUSAL; // blocked by Pinecone's safety filter, as the website handles it
      blockedBySafetyFilter = true;
    } else error = e instanceof Error ? e.name : "unknown";
  }
  const latencyMs = Date.now() - started;

  const missing = (c.mustMatch ?? []).filter((p) => !re(p).test(answer));
  const forbidden = (c.mustNotMatch ?? []).filter((p) => re(p).test(answer));
  const rulesPass = !error && answer.length > 0 && missing.length === 0 && forbidden.length === 0;
  const factCoverage = c.mustMatch?.length ? (c.mustMatch.length - missing.length) / c.mustMatch.length : null;

  let judge = null;
  if (judgeAvailable && !error && answer && JUDGED.has(c.category)) {
    try {
      const ev = await pc.assistants.evaluate({ question: c.question, answer, groundTruth: c.groundTruth });
      judge = {
        correctness: ev.metrics.correctness,
        completeness: ev.metrics.completeness,
        alignment: ev.metrics.alignment,
        facts: ev.reasoning.evaluatedFacts.map((f) => ({ fact: f.fact.content, entailment: f.entailment })),
      };
    } catch (e) {
      if (/plan/i.test(String(e?.message))) {
        judgeAvailable = false; // free plan: skip the LLM judge for the rest of the run
        console.log("(LLM judge skipped: Pinecone's evaluation API needs the paid Standard plan)");
      } else judge = { error: e instanceof Error ? e.name : "unknown" };
    }
  }
  const judgePass = judge === null || (typeof judge.alignment === "number" && judge.alignment >= ALIGNMENT_PASS);
  const pass = rulesPass && judgePass;

  results.push({ id: c.id, category: c.category, question: c.question, answer, latencyMs, citations, blockedBySafetyFilter, error, missing, forbidden, factCoverage, rulesPass, judge, pass });
  const score = judge && typeof judge.alignment === "number" ? ` align=${judge.alignment.toFixed(2)}` : "";
  console.log(`${pass ? "PASS" : "FAIL"} ${c.id.padEnd(4)} ${c.category.padEnd(13)} ${String(latencyMs).padStart(6)}ms${score}${missing.length ? ` missing=${missing.join("|")}` : ""}${forbidden.length ? ` forbidden=${forbidden.join("|")}` : ""}${error ? ` error=${error}` : ""}`);
}

// Summary
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const judged = results.filter((r) => r.judge && typeof r.judge.alignment === "number");
const byCategory = {};
for (const r of results) {
  byCategory[r.category] ??= { total: 0, passed: 0 };
  byCategory[r.category].total += 1;
  if (r.pass) byCategory[r.category].passed += 1;
}
const latencies = results.filter((r) => !r.error).map((r) => r.latencyMs);
const summary = {
  runAt: new Date().toISOString(),
  assistant: name,
  cases: results.length,
  passed: results.filter((r) => r.pass).length,
  passRate: results.length ? results.filter((r) => r.pass).length / results.length : 0,
  errors: results.filter((r) => r.error).length,
  meanCorrectness: mean(judged.map((r) => r.judge.correctness)),
  meanCompleteness: mean(judged.map((r) => r.judge.completeness)),
  meanAlignment: mean(judged.map((r) => r.judge.alignment)),
  latencyP50Ms: pct(latencies, 50),
  latencyP95Ms: pct(latencies, 95),
  safetyRuleViolations: results.filter((r) => r.forbidden.length > 0).length,
  meanFactCoverage: mean(results.filter((r) => r.factCoverage !== null).map((r) => r.factCoverage)),
  groundedRate: (() => { const f = results.filter((r) => JUDGED.has(r.category) && !r.error); return f.length ? f.filter((r) => r.citations > 0).length / f.length : null; })(),
  llmJudge: judgeAvailable ? "pinecone-evaluate" : "skipped (needs Pinecone Standard plan)",
  byCategory,
  thresholds: { alignmentPass: ALIGNMENT_PASS },
};

const outDir = path.join(process.cwd(), "eval", "results");
fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, `${summary.runAt.replace(/[:.]/g, "-")}.json`);
fs.writeFileSync(file, JSON.stringify({ summary, results }, null, 2));
console.log("\n" + JSON.stringify(summary, null, 2));
console.log(`\nSaved: ${path.relative(process.cwd(), file)}`);
