"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Icon } from "./ui";

// The "Ask Mera Karigar" chat: a button in the bottom-right corner of every
// public page that opens a small chat window. Questions go to /api/chat, which
// answers from the Pinecone Assistant's knowledge file. Nothing is stored: the
// conversation lives only in this browser tab. Hidden on the admin pages.

type Message = { role: "user" | "assistant"; content: string };

const GREETING = "Hi! Ask me how to raise a request, register as a contractor, send a quote or leave a review.";
const MAX_CHARS = 600;
const HISTORY = 11; // previous turns sent with each question (the route allows 12 in all)

const ERRORS: Record<string, string> = {
  too_many_requests: "You've asked a lot of questions in a short time. Wait a few minutes and try again.",
  unavailable: "The chat isn't available right now. Try again later, or use the Contact us form.",
};

// Answers come as Markdown. Show **bold** as bold and drop heading marks;
// everything else stays plain text (React escapes it, so no HTML is injected).
function withBold(text: string) {
  return text
    .replace(/^#{1,6}\s+/gm, "")
    .split(/(\*\*[^*]+\*\*)/g)
    .map((part, i) => (part.startsWith("**") && part.endsWith("**") && part.length > 4 ? <strong key={i}>{part.slice(2, -2)}</strong> : part));
}

export default function ChatWidget() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, busy, open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (pathname?.startsWith("/admin")) return null;

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const text = draft.trim();
    if (busy) return;
    if (!text) {
      setError("Type a question first.");
      return;
    }
    if (text.length > MAX_CHARS) {
      setError(`Keep your question under ${MAX_CHARS} characters.`);
      return;
    }
    const next: Message[] = [...messages, { role: "user", content: text }];
    setMessages(next);
    setDraft("");
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Earlier answers go back as context; the route accepts up to 4,000 characters each.
        body: JSON.stringify({ messages: next.slice(-(HISTORY + 1)).map((m) => ({ ...m, content: m.content.slice(0, 4000) })) }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; answer?: string; error?: string };
      if (res.ok && data.ok && data.answer) {
        setMessages([...next, { role: "assistant", content: data.answer }]);
      } else {
        setMessages(messages); // take the unanswered question back out, ready to resend
        setDraft(text);
        setError(ERRORS[data.error ?? ""] ?? ERRORS.unavailable);
      }
    } catch {
      setMessages(messages);
      setDraft(text);
      setError("Couldn't reach the chat. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button type="button" className="mk-chat-launch" onClick={() => setOpen(true)} aria-haspopup="dialog">
        <Icon name="chat" size={18} />
        Ask Mera Karigar
      </button>
    );
  }

  return (
    <section className="mk-chat" role="dialog" aria-label="Ask Mera Karigar">
      <header className="mk-chat-head">
        <div>
          <strong>Ask Mera Karigar</strong>
          <span>Answers about how the site works</span>
        </div>
        <button type="button" className="mk-chat-close" onClick={() => setOpen(false)} aria-label="Close chat">
          <Icon name="plus" size={20} className="mk-chat-x" />
        </button>
      </header>

      <div className="mk-chat-list" ref={listRef} aria-live="polite">
        <p className="mk-chat-msg bot">{GREETING}</p>
        {messages.map((m, i) => (
          <p key={i} className={`mk-chat-msg ${m.role === "user" ? "me" : "bot"}`}>
            {m.role === "assistant" ? withBold(m.content) : m.content}
          </p>
        ))}
        {busy && <p className="mk-chat-msg bot mk-chat-typing">Thinking…</p>}
      </div>

      <form className="mk-chat-form" onSubmit={send}>
        <textarea
          ref={inputRef}
          value={draft}
          rows={1}
          maxLength={MAX_CHARS}
          placeholder="Type your question"
          aria-label="Your question"
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="submit" className="mk-chat-send" aria-busy={busy}>
          Send
        </button>
      </form>
      {error && (
        <p className="mk-chat-error" role="alert">
          {error}
        </p>
      )}
      <p className="mk-chat-note">Answers can be wrong. Don&apos;t type phone numbers or personal details.</p>
    </section>
  );
}
