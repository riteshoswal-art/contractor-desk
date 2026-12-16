import { Pinecone } from "@pinecone-database/pinecone";
import { answerWithGemini, CHAT_REFUSAL as REFUSAL, chatFallbackEnabled, type ChatMessage } from "@/lib/chat-fallback";
import { createRateLimiter, declaredTooLarge, reply, sameOrigin } from "@/lib/http";

const MAX_BODY_BYTES = 16_000;
const MAX_MESSAGES = 12; // the last few turns are enough for follow-up questions
const MAX_QUESTION_CHARS = 600; // what a visitor types
const MAX_ANSWER_CHARS = 1_500; // earlier answers sent back as context (the browser trims to this)
const MAX_TOTAL_CHARS = 8_000; // the whole conversation sent in one call
const rateLimited = createRateLimiter(20, 10 * 60 * 1000); // 20 per 10 minutes, per visitor
// Overall budget for all visitors together, per server instance, so nobody
// can run up the Pinecone bill by spreading requests over many addresses.
const overBudget = createRateLimiter(300, 60 * 60 * 1000); // 300 per hour

const PUBLIC_FILES = { audience: { $eq: "public" } };

function readMessages(body: unknown): ChatMessage[] | null {
  const list = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_MESSAGES) return null;
  const messages: ChatMessage[] = [];
  for (const m of list) {
    const role = (m as ChatMessage)?.role;
    const content = (m as ChatMessage)?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return null;
    const text = content.trim();
    if (!text || text.length > (role === "user" ? MAX_QUESTION_CHARS : MAX_ANSWER_CHARS)) return null;
    messages.push({ role, content: text });
  }
  const total = messages.reduce((n, m) => n + m.content.length, 0);
  if (total > MAX_TOTAL_CHARS) return null;
  return messages.at(-1)?.role === "user" ? messages : null;
}

// The site chatbot: passes the visitor's conversation to the Pinecone
// Assistant, which answers from the uploaded knowledge file. Nothing is stored.
// Logs hold short labels only, never what the visitor typed.
export async function POST(request: Request) {
  if (!sameOrigin(request)) return reply({ ok: false, error: "forbidden" }, 403);
  if (!request.headers.get("content-type")?.includes("application/json")) return reply({ ok: false, error: "invalid" }, 415);
  if (rateLimited(request)) return reply({ ok: false, error: "too_many_requests" }, 429);

  if (declaredTooLarge(request, MAX_BODY_BYTES)) return reply({ ok: false, error: "invalid" }, 413);
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return reply({ ok: false, error: "invalid" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return reply({ ok: false, error: "invalid" }, 400);
  }
  const messages = readMessages(body);
  if (!messages) return reply({ ok: false, error: "invalid" }, 400);
  if (overBudget("all-visitors")) {
    console.error("[chat] hourly_budget_reached");
    return reply({ ok: false, error: "too_many_requests" }, 429);
  }

  // Trim stray spaces or quotes pasted into the hosting dashboard.
  const clean = (v: string | undefined) => v?.trim().replace(/^["']|["']$/g, "").trim();
  const apiKey = clean(process.env.PINECONE_API_KEY);
  const name = clean(process.env.PINECONE_ASSISTANT_NAME);
  if (!apiKey || !name) {
    console.error("[chat] not_configured");
    return backupAnswer(messages, 503);
  }

  try {
    const assistant = new Pinecone({ apiKey }).assistant({ name });
    // Only files labelled audience=public may be used for answers. The same
    // assistant also holds internal documents (pitch deck, plans) that must
    // never reach website visitors. scripts/upload-knowledge.mjs sets the label.
    const response = await assistant.chat({ messages, temperature: 0.2, filter: PUBLIC_FILES });
    const answer = response.message?.content?.trim();
    if (!answer) {
      console.error("[chat] empty_answer");
      return backupAnswer(messages, 502);
    }
    return reply({ ok: true, answer }, 200);
  } catch (error) {
    // Pinecone's own safety filter blocked the question (for example a
    // jailbreak attempt): answer with a polite refusal, not "unavailable".
    if (/content_filter|jailbreak|ResponsibleAIPolicy/i.test(error instanceof Error ? error.message : "")) {
      console.error("[chat] blocked_by_safety_filter");
      return reply({ ok: true, answer: REFUSAL }, 200);
    }
    // The error's class name (e.g. PineconeAuthorizationError) says what went
    // wrong without logging the key or what the visitor typed.
    const kind = error instanceof Error ? error.name : "unknown";
    console.error(`[chat] pinecone_failed kind=${kind}`);
    return backupAnswer(messages, 502);
  }
}

// When Pinecone can't answer (its monthly limit is used up, it is down, or it
// isn't configured), Gemini answers from the same public guide, if the server
// allows it (CHAT_FALLBACK=gemini, see lib/chat-fallback.ts).
async function backupAnswer(messages: ChatMessage[], failedStatus: number) {
  if (!chatFallbackEnabled()) {
    console.error("[chat] backup_off");
    return reply({ ok: false, error: "unavailable" }, failedStatus);
  }
  try {
    const answer = await answerWithGemini(messages);
    console.info("[chat] answered_by_backup");
    return reply({ ok: true, answer }, 200);
  } catch (error) {
    // Class name and HTTP status only: never the message, which can echo input.
    const kind = error instanceof Error ? error.name : "unknown";
    const status = (error as { status?: unknown })?.status;
    console.error(`[chat] backup_failed kind=${kind}${typeof status === "number" ? ` status=${status}` : ""}`);
    return reply({ ok: false, error: "unavailable" }, 502);
  }
}
