"use client";

import { useState, useRef, useEffect, startTransition, useMemo } from "react";
import { createBrowserClient } from "@supabase/ssr";

interface PendingConfirmation {
  tool_call_id: string;
  tool_name: string;
  message: string;
  args: Record<string, unknown>;
}

interface Message {
  role: string;
  content: string;
  created_at?: string;
  confirmation?: PendingConfirmation;
  confirmationStatus?: "pending" | "approved" | "rejected";
  streaming?: boolean;
  toolCalls?: string[];
}

interface SessionItem {
  id: string;
  created_at: string;
  last_used_at: string;
  status: string;
}

interface Props {
  agentName: string;
  initialMessages: Array<{ role: string; content: string; created_at?: string; structured_payload?: Record<string, unknown> }>;
  sessions: SessionItem[];
  currentSessionId: string | null;
  initialPendingConfirmation: PendingConfirmation | null;
}

function formatSessionDate(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString("es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function buildInitialMessages(
  rawMessages: Props["initialMessages"],
  pending: PendingConfirmation | null
): Message[] {
  const msgs: Message[] = rawMessages.map((m) => {
    const sp = m.structured_payload as Record<string, unknown> | undefined;
    if (sp?.type === "pending_confirmation") {
      return {
        role: m.role,
        content: m.content,
        created_at: m.created_at,
        confirmation: {
          tool_call_id: sp.tool_call_id as string,
          tool_name: sp.tool_name as string,
          message: sp.message as string,
          args: sp.args as Record<string, unknown>,
        },
        // Will be set to "pending" below if it matches the still-unresolved call
        confirmationStatus: "approved",
      };
    }
    return { role: m.role, content: m.content, created_at: m.created_at };
  });

  // Mark the message that corresponds to the active pending confirmation as "pending"
  if (pending) {
    const idx = msgs.findIndex(
      (m) => m.confirmation?.tool_call_id === pending.tool_call_id
    );
    if (idx !== -1) {
      msgs[idx] = { ...msgs[idx], confirmationStatus: "pending" };
    } else {
      // No matching message found — append a synthetic one
      msgs.push({
        role: "assistant",
        content: pending.message,
        confirmation: pending,
        confirmationStatus: "pending",
      });
    }
  }

  return msgs;
}

export function ChatInterface({
  agentName,
  initialMessages,
  sessions,
  currentSessionId,
  initialPendingConfirmation,
}: Props) {
  const [messages, setMessages] = useState<Message[]>(() =>
    buildInitialMessages(initialMessages, initialPendingConfirmation)
  );
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(currentSessionId);
  const [sessionList, setSessionList] = useState<SessionItem[]>(sessions);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // Token batching: accumulate SSE tokens and flush via rAF (~16ms) instead of
  // calling setMessages on every single token (which was blocking the main thread).
  const streamTokenBuf = useRef("");
  const streamRafId = useRef<number | null>(null);

  const supabase = useMemo(() => createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  ), []);

  const messagesLengthRef = useRef(messages.length);

  useEffect(() => {
    // Only auto-scroll when a new message is added, not on every token update.
    // scrollIntoView({ behavior: "smooth" }) is expensive and stacks animations when
    // called every 16ms during streaming — it competes with click/input events.
    if (messages.length !== messagesLengthRef.current) {
      messagesLengthRef.current = messages.length;
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages]);

  function scheduleTokenFlush() {
    if (streamRafId.current !== null) return;
    streamRafId.current = requestAnimationFrame(() => {
      streamRafId.current = null;
      const accumulated = streamTokenBuf.current;
      if (!accumulated) return;
      streamTokenBuf.current = "";
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last?.streaming) {
          next[next.length - 1] = { ...last, content: last.content + accumulated };
        }
        return next;
      });
      // Instant scroll (no animation) while streaming — cheap, no stacked animations.
      const el = scrollContainerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }

  async function handleSwitchSession(sessionId: string) {
    if (sessionId === activeSessionId) return;

    // Optimistic update: switch session immediately, load messages in background
    setActiveSessionId(sessionId);
    setMessages([]);

    const { data: rawMsgs } = await supabase
      .from("agent_messages")
      .select("role, content, created_at, structured_payload")
      .eq("session_id", sessionId)
      .not("content", "is", null)
      .neq("content", "")
      .order("created_at", { ascending: true })
      .limit(50);

    const { data: pendingCalls } = await supabase
      .from("tool_calls")
      .select("id, tool_name, arguments_json")
      .eq("session_id", sessionId)
      .eq("status", "pending_confirmation")
      .order("created_at", { ascending: false })
      .limit(1);

    const pending: PendingConfirmation | null =
      pendingCalls && pendingCalls.length > 0
        ? {
            tool_call_id: pendingCalls[0].id,
            tool_name: pendingCalls[0].tool_name,
            message: `Se requiere confirmación para "${pendingCalls[0].tool_name}".`,
            args: pendingCalls[0].arguments_json ?? {},
          }
        : null;

    setMessages(buildInitialMessages(rawMsgs ?? [], pending));
  }

  async function handleNewSession() {
    const res = await fetch("/api/sessions", { method: "POST" });
    const { session } = await res.json();
    if (session) {
      setSessionList((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
      setMessages([]);
    }
  }

  async function handleClearSession() {
    if (!activeSessionId) return;
    setMessages([]); // Optimistic — clear immediately, fire request in background
    fetch(`/api/sessions/${activeSessionId}/clear`, { method: "POST" }).catch(() => {});
  }

  async function handleConfirm(index: number, action: "approve" | "reject") {
    const msg = messages[index];
    if (!msg.confirmation) return;

    setMessages((prev) =>
      prev.map((m, i) =>
        i === index
          ? { ...m, confirmationStatus: action === "approve" ? "approved" : "rejected" }
          : m
      )
    );

    setLoading(true);
    try {
      const res = await fetch("/api/chat/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          toolCallId: msg.confirmation.tool_call_id,
          action,
        }),
      });
      const data = await res.json();

      if (data.response) {
        setMessages((prev) => [
          ...prev,
          { role: "assistant", content: data.response },
        ]);
      }

      // Another tool in the resumed graph may require confirmation too
      if (data.pendingConfirmation) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: data.pendingConfirmation.message,
            confirmation: data.pendingConfirmation,
            confirmationStatus: "pending",
          },
        ]);
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: "Error al procesar la confirmacion." },
      ]);
    } finally {
      setLoading(false);
    }
  }

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || loading) return;

    const userMsg: Message = { role: "user", content: text };
    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setLoading(true);

    // Add a streaming placeholder for the assistant response
    const streamingPlaceholder: Message = { role: "assistant", content: "", streaming: true };
    setMessages((prev) => [...prev, streamingPlaceholder]);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, sessionId: activeSessionId }),
      });

      if (!res.ok || !res.body) {
        setMessages((prev) => {
          const next = [...prev];
          next[next.length - 1] = { role: "assistant", content: "Error al procesar tu mensaje. Intenta de nuevo." };
          return next;
        });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let activeToolCalls: string[] = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          try {
            const chunk = JSON.parse(line.slice(6));

            if (chunk.type === "token") {
              // Buffer tokens and flush via rAF — avoids blocking main thread on every token.
              streamTokenBuf.current += chunk.text;
              scheduleTokenFlush();

            } else if (chunk.type === "tool_call") {
              activeToolCalls = [...activeToolCalls, chunk.name];
              setMessages((prev) => {
                const next = [...prev];
                const last = next[next.length - 1];
                if (last?.streaming) {
                  next[next.length - 1] = { ...last, toolCalls: activeToolCalls };
                }
                return next;
              });

            } else if (chunk.type === "done") {
              // Flush any buffered tokens before finalizing the message
              if (streamRafId.current !== null) {
                cancelAnimationFrame(streamRafId.current);
                streamRafId.current = null;
              }
              const remaining = streamTokenBuf.current;
              streamTokenBuf.current = "";

              // 1. Enable input immediately (urgent update)
              setLoading(false);
              // 2. Apply markdown as a low-priority transition so the input
              //    re-enables BEFORE the markdown formatting is painted —
              //    eliminates the visible "plain text → bold → input enabled" flash.
              startTransition(() => {
                setMessages((prev) => {
                  const next = [...prev];
                  const last = next[next.length - 1];
                  const streamed = (last?.content ?? "") + remaining;
                  const finalContent = chunk.response?.trim() ? chunk.response : streamed.trim() ? streamed : "";
                  next[next.length - 1] = { role: "assistant", content: finalContent };
                  return next;
                });
              });

            } else if (chunk.type === "pending") {
              setMessages((prev) => {
                const next = [...prev];
                next[next.length - 1] = {
                  role: "assistant",
                  content: chunk.data.message,
                  confirmation: chunk.data,
                  confirmationStatus: "pending",
                };
                return next;
              });

            } else if (chunk.type === "error") {
              setLoading(false);
              setMessages((prev) => {
                const next = [...prev];
                next[next.length - 1] = { role: "assistant", content: "Error al procesar tu mensaje. Intenta de nuevo." };
                return next;
              });
            }
          } catch { /* malformed JSON line, skip */ }
        }
      }
    } catch {
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last?.streaming || last?.role === "assistant") {
          next[next.length - 1] = { role: "assistant", content: "Error al procesar tu mensaje. Intenta de nuevo." };
        } else {
          next.push({ role: "assistant", content: "Error al procesar tu mensaje. Intenta de nuevo." });
        }
        return next;
      });
    } finally {
      setLoading(false);
    }
  }

  const isReadOnly = !activeSessionId;
  const hasPendingConfirmation = messages.some((m) => m.confirmationStatus === "pending");

  return (
    <div className="flex flex-1 overflow-hidden">
      {/* Sidebar */}
      <aside
        className={`${
          sidebarOpen ? "w-64" : "w-0"
        } flex-shrink-0 overflow-hidden border-r border-neutral-200 transition-[width] duration-200 dark:border-neutral-800`}
      >
        <div className="flex h-full w-64 flex-col">
          <div className="p-3">
            <button
              onClick={handleNewSession}
              className="w-full rounded-md bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700"
            >
              + Nueva sesion
            </button>
          </div>
          <nav className="flex-1 space-y-1 overflow-y-auto px-2 pb-3">
            {sessionList.map((s) => (
              <button
                key={s.id}
                onClick={() => handleSwitchSession(s.id)}
                className={`w-full rounded-md px-3 py-2 text-left text-sm ${
                  s.id === activeSessionId
                    ? "bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                    : "text-neutral-600 hover:bg-neutral-50 dark:text-neutral-400 dark:hover:bg-neutral-900"
                }`}
              >
                <div className="truncate font-medium text-xs">
                  {formatSessionDate(s.created_at)}
                </div>
              </button>
            ))}
            {sessionList.length === 0 && (
              <p className="px-3 py-4 text-xs text-neutral-400">
                No hay sesiones. Crea una nueva.
              </p>
            )}
          </nav>
        </div>
      </aside>

      {/* Chat area */}
      <div className="flex flex-1 flex-col">
        {/* Toolbar */}
        <div className="flex items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800">
          <button
            onClick={() => setSidebarOpen(!sidebarOpen)}
            className="rounded-md p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            title="Sesiones"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="3" y1="6" x2="21" y2="6" />
              <line x1="3" y1="12" x2="21" y2="12" />
              <line x1="3" y1="18" x2="21" y2="18" />
            </svg>
          </button>
          <span className="flex-1 truncate text-xs text-neutral-500">
            {activeSessionId ? "Sesion activa" : "Sin sesion"}
          </span>
          {activeSessionId && (
            <button
              onClick={handleClearSession}
              className="rounded-md px-2 py-1 text-xs text-red-500 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-900/20"
            >
              Limpiar
            </button>
          )}
        </div>

        {/* Messages */}
        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-4 py-6">
          <div className="mx-auto max-w-2xl space-y-4">
            {messages.length === 0 && (
              <div className="text-center text-sm text-neutral-400 py-20">
                <p className="text-lg font-medium text-neutral-600 dark:text-neutral-300">
                  {agentName ? `Hola! Soy ${agentName}` : "Hola!"}
                </p>
                <p className="mt-1">Escribe un mensaje para comenzar.</p>
              </div>
            )}
            {messages.map((msg, i) => (
              <div
                key={i}
                className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[80%] rounded-lg px-4 py-2.5 text-sm leading-relaxed ${
                    msg.role === "user"
                      ? "bg-blue-600 text-white"
                      : "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
                  }`}
                >
                  {msg.role === "user" ? (
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                  ) : (
                    <div>
                      {msg.toolCalls && msg.toolCalls.length > 0 && (
                        <p className="text-xs text-neutral-400 dark:text-neutral-500 mb-1 italic">
                          {msg.toolCalls.map(t => {
                            if (t.includes("buk")) return "Consultando BUK...";
                            if (t.includes("github")) return "Consultando GitHub...";
                            return `Ejecutando ${t}...`;
                          }).join(" · ")}
                        </p>
                      )}
                      {msg.content ? (
                        <p className="whitespace-pre-wrap">{msg.content}</p>
                      ) : msg.streaming ? (
                        <span className="animate-pulse text-neutral-400">▍</span>
                      ) : null}
                    </div>
                  )}
                  {msg.confirmation && msg.confirmationStatus === "pending" && (
                    <div className="mt-3 flex gap-2">
                      <button
                        onClick={() => handleConfirm(i, "approve")}
                        disabled={loading}
                        className="rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-700 disabled:opacity-50"
                      >
                        Aprobar
                      </button>
                      <button
                        onClick={() => handleConfirm(i, "reject")}
                        disabled={loading}
                        className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        Cancelar
                      </button>
                    </div>
                  )}
                  {msg.confirmation && msg.confirmationStatus === "approved" && (
                    <p className="mt-2 text-xs font-medium text-green-700 dark:text-green-400">Aprobado</p>
                  )}
                  {msg.confirmation && msg.confirmationStatus === "rejected" && (
                    <p className="mt-2 text-xs font-medium text-red-600 dark:text-red-400">Cancelado</p>
                  )}
                </div>
              </div>
            ))}
            {loading && !messages.some(m => m.streaming) && (
              <div className="flex justify-start">
                <div className="rounded-lg bg-neutral-100 px-4 py-2.5 text-sm dark:bg-neutral-800">
                  <span className="animate-pulse">Pensando...</span>
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </div>

        {/* Input — disabled while a confirmation is pending */}
        <div className="border-t border-neutral-200 px-4 py-3 dark:border-neutral-800">
          {hasPendingConfirmation && (
            <p className="mx-auto mb-2 max-w-2xl text-center text-xs text-amber-600 dark:text-amber-400">
              Aprueba o cancela la acción pendiente antes de continuar.
            </p>
          )}
          <form
            onSubmit={handleSend}
            className="mx-auto flex max-w-2xl gap-2"
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Escribe tu mensaje..."
              disabled={loading || isReadOnly || hasPendingConfirmation}
              className="flex-1 rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900"
            />
            <button
              type="submit"
              disabled={loading || !input.trim() || isReadOnly || hasPendingConfirmation}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              Enviar
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
