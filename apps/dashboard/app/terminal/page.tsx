"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSession } from "@rootdeck/shared";
import { post } from "@/lib/api";
import { useApi, useEvent, useQueryParam } from "@/lib/hooks";
import { Button, cx, ErrorNote, SessionState } from "@/components/ui";
import { AGENT_LABEL } from "@/components/sessions";

type Status = "connecting" | "open" | "closed" | "error";

// Extra keys for phones and tablets, which lack Esc, Tab, Ctrl and arrows.
const KEYS: [string, string][] = [
  ["Esc", "\x1b"],
  ["Tab", "\t"],
  ["Ctrl-C", "\x03"],
  ["↑", "\x1b[A"],
  ["↓", "\x1b[B"],
  ["←", "\x1b[D"],
  ["→", "\x1b[C"],
  ["Enter", "\r"],
  ["y", "y"],
  ["n", "n"],
];

export default function TerminalPage() {
  const id = useQueryParam("session");
  const sessions = useApi<{ sessions: AgentSession[] }>("/sessions?ended=1");
  useEvent("sessions", () => void sessions.reload());
  const session = sessions.data?.sessions.find((s) => s.id === id) ?? null;
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<import("@xterm/xterm").Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<Status>("connecting");
  const [error, setError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);

  const send = useCallback((d: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "i", d }));
  }, []);

  useEffect(() => {
    if (!id || !host.current || !session || session.endedAt || !session.tmuxSession) return;
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      setStatus("connecting");
      setError(null);
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (disposed || !host.current) return;
      const dark = document.documentElement.classList.contains("dark");
      const term = new Terminal({
        fontFamily: '"IBM Plex Mono", ui-monospace, monospace',
        fontSize: window.innerWidth < 640 ? 12 : 13.5,
        cursorBlink: true,
        scrollback: 5000,
        allowProposedApi: false,
        theme: dark
          ? { background: "#0f161d", foreground: "#dce4ea", cursor: "#f0a53a", selectionBackground: "#2f4a63" }
          : { background: "#fbfcfd", foreground: "#16202a", cursor: "#b86e00", selectionBackground: "#cfe0f0", black: "#16202a", brightBlack: "#5b6b7a", white: "#cbd4dc", brightWhite: "#eef1f4" },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host.current);
      fit.fit();
      termRef.current = term;

      let timer: ReturnType<typeof setTimeout>;
      let connectionTimeout: ReturnType<typeof setTimeout>;
      let failures = 0;
      const retry = (error?: Error) => {
        if (disposed) return;
        setStatus("closed");
        setError(error ?? null);
        const delay = Math.min(20_000, 750 * 2 ** failures++);
        timer = setTimeout(() => void connect(), delay);
      };
      async function connect() {
        if (disposed) return;
        setStatus("connecting");
        let ticket: string;
        try {
          ticket = (await post<{ ticket: string }>("/terminal/ticket", { sessionId: id })).ticket;
        } catch (e) {
          if (disposed) return;
          const status = (e as { status?: number }).status;
          if (status && status < 500 && status !== 429) {
            setError(e as Error);
            setStatus("error");
          } else {
            retry(e as Error);
          }
          return;
        }
        if (disposed) return;
        const proto = location.protocol === "https:" ? "wss" : "ws";
        const query = new URLSearchParams({ session: id!, ticket, cols: String(term.cols), rows: String(term.rows) });
        const ws = new WebSocket(`${proto}://${location.host}/api/v1/terminal/ws?${query}`);
        wsRef.current = ws;
        ws.binaryType = "arraybuffer";
        connectionTimeout = setTimeout(() => ws.close(), 12_000);
        ws.onopen = () => {
          clearTimeout(connectionTimeout);
          if (disposed) return;
          failures = 0;
          term.reset();
          setStatus("open");
          setError(null);
        };
        ws.onmessage = (e) => {
          if (!disposed) term.write(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
        };
        ws.onclose = (e) => {
          clearTimeout(connectionTimeout);
          if (disposed) return;
          wsRef.current = null;
          if (e.code === 4001) {
            setStatus("error");
            setError(new Error("Your dashboard session ended. Sign in again to reconnect."));
          } else {
            retry();
          }
        };
      }
      const onData = term.onData(send);
      const onResize = term.onResize(({ cols, rows }) => {
        const ws = wsRef.current;
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "r", c: cols, r: rows }));
      });
      const ro = new ResizeObserver(() => {
        try {
          fit.fit();
        } catch {
          /* hidden */
        }
      });
      ro.observe(host.current);
      const detachOffline = () => wsRef.current?.close(1000, "Network unavailable");
      window.addEventListener("offline", detachOffline);
      cleanup = () => {
        ro.disconnect();
        window.removeEventListener("offline", detachOffline);
        onData.dispose();
        onResize.dispose();
        clearTimeout(timer);
        clearTimeout(connectionTimeout);
        wsRef.current?.close();
        term.dispose();
        termRef.current = null;
        wsRef.current = null;
      };
      void connect();
    })().catch((e) => {
      if (!disposed) {
        setError(e as Error);
        setStatus("error");
      }
    });
    return () => {
      disposed = true;
      cleanup();
    };
    // reconnect only on explicit attempt changes, not on every sessions refresh
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, attempt, send, Boolean(session && !session.endedAt && session.tmuxSession)]);

  if (!id) return <p className="text-muted">No session selected. <Link className="underline" href="/sessions/">Choose a session</Link>.</p>;
  if (sessions.data && !session) return <p className="text-muted">This session no longer exists. <Link className="underline" href="/sessions/">Back to sessions</Link>.</p>;

  return (
    <div className="-mx-4 flex h-[calc(100dvh-128px)] flex-col md:mx-0 md:h-[calc(100dvh-88px)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3 md:px-0">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <Link href="/sessions/" className="text-muted hover:text-ink">
              Sessions
            </Link>
            <span className="text-faint">/</span>
            <h1 className="truncate text-[17px] font-semibold">{session?.name ?? "…"}</h1>
          </div>
          {session ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[12.5px] text-muted">
              <span>{AGENT_LABEL[session.agent] ?? session.agent}</span>
              <span className="font-mono">{session.cwd}</span>
              <SessionState {...session.state} />
            </div>
          ) : null}
        </div>
        <div className="flex items-center gap-2 text-[12.5px]">
          <span className={cx("lamp", status === "open" ? "bg-ok" : status === "connecting" ? "bg-signal lamp-pulse" : "bg-fail")} aria-hidden />
          <span className="text-muted">{{ connecting: "Connecting", open: "Attached", closed: "Reconnecting", error: "Not connected" }[status]}</span>
          {status !== "open" && status !== "connecting" && session && !session.endedAt ? (
            <Button size="sm" onClick={() => setAttempt((a) => a + 1)}>
              Reconnect
            </Button>
          ) : null}
        </div>
      </div>
      {error ? (
        <div className="px-4 pb-3 md:px-0">
          <ErrorNote error={error} />
        </div>
      ) : null}
      {session?.endedAt ? (
        <p className="px-4 text-muted md:px-0">This session has ended. {session.agentSessionId ? "Resume it from the sessions list to continue the conversation." : ""}</p>
      ) : (
        <div ref={host} className="min-h-0 flex-1 overflow-hidden border-y border-rule bg-[#fbfcfd] md:rounded-[var(--radius-panel)] md:border dark:bg-[#0f161d]" />
      )}
      <div className="flex gap-1 overflow-x-auto px-4 pt-2 md:hidden" aria-label="Terminal keys">
        {KEYS.map(([label, seq]) => (
          <button key={label} onClick={() => { send(seq); termRef.current?.focus(); }} className="h-9 min-w-11 flex-none rounded-[var(--radius-control)] border border-rule-strong bg-raised px-2.5 text-[13px]">
            {label}
          </button>
        ))}
      </div>
      <p className="hidden px-0 pt-2 text-[12.5px] text-muted md:block">Closing this tab detaches without stopping the session. The terminal runs with your workstation user's permissions.</p>
    </div>
  );
}
