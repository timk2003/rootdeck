"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, Archive, Bell, Brain, Cpu, FolderGit2, Gauge, LayoutGrid, Menu, Moon, Server, Settings, Sun, TerminalSquare, X } from "lucide-react";
import { get, onAuthLost, onElevationRequired, post, setCsrf } from "@/lib/api";
import { closeEvents, useApi, useEvent, useLive } from "@/lib/hooks";
import { Button, cx, Dialog, ErrorNote, Field, Input, Code } from "./ui";

const NAV = [
  { href: "/", label: "Overview", icon: LayoutGrid },
  { href: "/sessions/", label: "Sessions", icon: TerminalSquare },
  { href: "/projects/", label: "Projects", icon: FolderGit2 },
  { href: "/usage/", label: "AI usage", icon: Gauge },
  { href: "/memory/", label: "Memory", icon: Brain },
  { href: "/infrastructure/", label: "Infrastructure", icon: Cpu },
  { href: "/services/", label: "Services", icon: Server },
  { href: "/backups/", label: "Backups", icon: Archive },
  { href: "/activity/", label: "Activity", icon: Activity },
  { href: "/settings/", label: "Settings", icon: Settings },
];
const MOBILE_PRIMARY = ["/", "/sessions/", "/usage/", "/projects/"];

interface AuthState {
  setupRequired: boolean;
  authenticated: boolean;
  elevated: boolean;
  csrf: string | null;
}

function useTheme() {
  const [dark, setDark] = useState(false);
  useEffect(() => setDark(document.documentElement.classList.contains("dark")), []);
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    localStorage.setItem("rd-theme", next ? "dark" : "light");
  };
  return { dark, toggle };
}

function Login({ setupRequired, onDone }: { setupRequired: boolean; onDone: () => void }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ csrf: string }>("/auth/login", { password: pw });
      setCsrf(r.csrf);
      onDone();
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="grid min-h-dvh place-items-center px-4">
      <div className="w-full max-w-sm">
        <Wordmark />
        {setupRequired ? (
          <div className="mt-6 space-y-3 text-[14px]">
            <p className="font-medium">Set a dashboard password first.</p>
            <p className="text-muted">On the workstation, run:</p>
            <pre className="rounded-[var(--radius-control)] border border-rule bg-surface px-3 py-2 font-mono text-[13px]">rootdeck auth set-password</pre>
            <Button variant="secondary" onClick={onDone}>
              I have set it
            </Button>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-6 space-y-4">
            <Field label="Password">
              <Input type="password" autoComplete="current-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} required />
            </Field>
            <ErrorNote error={error} />
            <Button variant="primary" type="submit" busy={busy} className="w-full">
              Sign in
            </Button>
            <p className="text-[12.5px] text-muted">Being on your tailnet lets you reach this page. Signing in is what lets you use it.</p>
          </form>
        )}
      </div>
    </main>
  );
}

function Wordmark({ compact }: { compact?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <svg viewBox="0 0 24 24" className="h-6 w-6 flex-none" aria-hidden>
        <rect x="2" y="3" width="20" height="18" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M6 9l3 3-3 3M11 15h7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="18" cy="7" r="1.6" className="fill-signal" />
      </svg>
      {!compact ? <span className="text-[17px] font-semibold tracking-[-0.01em]">Rootdeck</span> : null}
    </div>
  );
}

function ElevationPrompt({ resolver }: { resolver: { resolve: (ok: boolean) => void } | null }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    setPw("");
    setError(null);
  }, [resolver]);
  if (!resolver) return null;
  const confirm = async () => {
    setBusy(true);
    try {
      await post("/auth/elevate", { password: pw });
      resolver.resolve(true);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title="Confirm it's you"
      onClose={() => resolver.resolve(false)}
      footer={
        <>
          <Button variant="ghost" onClick={() => resolver.resolve(false)}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={confirm}>
            Confirm
          </Button>
        </>
      }
    >
      <p className="text-muted">This action can change the workstation or open a shell. Enter your password to continue; it stays confirmed for a few minutes.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <Field label="Password">
          <Input type="password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
        </Field>
      </form>
      <ErrorNote error={error} />
    </Dialog>
  );
}

function NotificationsButton() {
  const n = useApi<{ notifications: { id: number; at: string; title: string; body: string | null; severity: string; read: boolean }[]; unread: number }>("/notifications", { refreshOn: ["notifications"] });
  const [open, setOpen] = useState(false);
  const unread = n.data?.unread ?? 0;
  useEvent("notifications", (d: { unread: number; latest: { title: string; body?: string; read: boolean }[] }) => {
    if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.visibilityState !== "visible" && d.latest[0] && !d.latest[0].read) {
      new Notification(d.latest[0].title, { body: d.latest[0].body ?? undefined, tag: "rootdeck" });
    }
  });
  return (
    <>
      <button onClick={() => setOpen(true)} className="relative rounded-[var(--radius-control)] p-2 text-muted hover:bg-rule/50 hover:text-ink" aria-label={`Notifications (${unread} unread)`}>
        <Bell size={18} />
        {unread > 0 ? <span className="absolute top-1 right-1 min-w-4 rounded-full bg-signal px-1 text-center text-[10.5px] leading-4 font-semibold text-paper">{unread > 99 ? "99+" : unread}</span> : null}
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Notifications"
        footer={
          <>
            {typeof Notification !== "undefined" && Notification.permission === "default" ? (
              <Button variant="ghost" onClick={() => void Notification.requestPermission()}>
                Allow browser notifications
              </Button>
            ) : null}
            <Button
              onClick={async () => {
                await post("/notifications/read", {});
                await n.reload();
              }}
            >
              Mark all read
            </Button>
          </>
        }
      >
        <ul className="-my-2 max-h-[60vh] divide-y divide-rule overflow-y-auto">
          {(n.data?.notifications ?? []).map((x) => (
            <li key={x.id} className="py-2.5">
              <div className="flex items-baseline justify-between gap-3">
                <span className={cx("font-medium", !x.read && "text-ink", x.read && "text-muted", x.severity === "error" && "text-fail")}>{x.title}</span>
                <time className="flex-none text-[12px] text-faint">{new Date(x.at).toLocaleString()}</time>
              </div>
              {x.body ? <p className="text-[13px] text-muted">{x.body}</p> : null}
            </li>
          ))}
          {n.data && !n.data.notifications.length ? <li className="py-3 text-muted">Nothing yet. You will be notified when a session needs input, a limit is close, a backup fails or disk space runs low.</li> : null}
        </ul>
      </Dialog>
    </>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authError, setAuthError] = useState<Error | null>(null);
  const [resolver, setResolver] = useState<{ resolve: (ok: boolean) => void } | null>(null);
  const [drawer, setDrawer] = useState(false);
  const pathname = usePathname();
  const live = useLive();
  const theme = useTheme();
  const pending = useRef<Promise<boolean> | null>(null);

  const loadAuth = useCallback(async () => {
    try {
      const s = await get<AuthState>("/auth/state");
      setCsrf(s.csrf);
      setAuth(s);
      setAuthError(null);
    } catch (e) {
      setAuthError(e as Error);
    }
  }, []);

  useEffect(() => {
    void loadAuth();
    onAuthLost(() => {
      closeEvents();
      setAuth((a) => (a ? { ...a, authenticated: false } : a));
    });
    onElevationRequired(() => {
      pending.current ??= new Promise<boolean>((resolve) =>
        setResolver({
          resolve: (ok) => {
            setResolver(null);
            pending.current = null;
            resolve(ok);
          },
        }),
      );
      return pending.current;
    });
    if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js").catch(() => {});
    return () => {
      onAuthLost(null);
      onElevationRequired(null);
    };
  }, [loadAuth]);

  useEffect(() => setDrawer(false), [pathname]);

  if (authError && !auth) {
    return (
      <main className="grid min-h-dvh place-items-center px-4 text-center">
        <div className="space-y-3">
          <p className="font-medium">The workstation daemon is not responding.</p>
          <p className="text-muted">
            On the server, check <Code>systemctl status rootdeck</Code>.
          </p>
          <Button onClick={() => void loadAuth()}>Try again</Button>
        </div>
      </main>
    );
  }
  if (!auth) return <main className="min-h-dvh" aria-busy />;
  if (!auth.authenticated) return <Login setupRequired={auth.setupRequired} onDone={() => void loadAuth()} />;

  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));
  const navList = (onMobile: boolean) => (
    <ul className="space-y-0.5">
      {NAV.map(({ href, label, icon: Icon }) => (
        <li key={href}>
          <Link
            href={href}
            className={cx(
              "flex items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 text-[14px]",
              onMobile ? "py-2.5" : "py-1.5",
              isActive(href) ? "bg-raised font-semibold text-ink shadow-[inset_2px_0_0_var(--color-ink)]" : "text-muted hover:bg-rule/40 hover:text-ink",
            )}
          >
            <Icon size={16} strokeWidth={1.8} />
            {label}
          </Link>
        </li>
      ))}
    </ul>
  );

  const logout = async () => {
    await post("/auth/logout", {}).catch(() => {});
    closeEvents();
    setCsrf(null);
    await loadAuth();
  };

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[220px_1fr]">
      <aside className="sticky top-0 hidden h-dvh flex-col border-r border-rule px-3 py-4 md:flex">
        <div className="mb-5 px-1.5">
          <Wordmark />
        </div>
        <nav className="flex-1 overflow-y-auto" aria-label="Main">
          {navList(false)}
        </nav>
        <div className="space-y-2 border-t border-rule pt-3 text-[12.5px] text-muted">
          <div className="flex items-center gap-2 px-1.5" title={live ? "Receiving live updates" : "Live updates disconnected; pages still refresh periodically"}>
            <span className={cx("lamp", live ? "bg-ok" : "bg-faint")} aria-hidden />
            {live ? "Live" : "Reconnecting…"}
          </div>
          <div className="flex items-center justify-between">
            <button onClick={theme.toggle} className="flex items-center gap-1.5 rounded px-1.5 py-1 hover:text-ink" aria-label="Toggle colour theme">
              {theme.dark ? <Sun size={14} /> : <Moon size={14} />} {theme.dark ? "Light" : "Dark"}
            </button>
            <button onClick={() => void logout()} className="rounded px-1.5 py-1 hover:text-ink">
              Sign out
            </button>
          </div>
        </div>
      </aside>

      <div className="min-w-0">
        <div className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-rule bg-paper px-4 py-2 md:justify-end md:border-b-0 md:bg-transparent md:px-8 md:pt-4 md:pb-0">
          <div className="md:hidden">
            <Wordmark />
          </div>
          <div className="flex items-center gap-1">
            <NotificationsButton />
            <button onClick={theme.toggle} className="rounded-[var(--radius-control)] p-2 text-muted hover:bg-rule/50 md:hidden" aria-label="Toggle colour theme">
              {theme.dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
          </div>
        </div>
        <main className="mx-auto max-w-[1280px] px-4 pt-4 pb-28 md:px-8 md:pb-12">{children}</main>
      </div>

      {/* mobile tab bar */}
      <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-rule bg-surface pb-[env(safe-area-inset-bottom)] md:hidden" aria-label="Main">
        {NAV.filter((n) => MOBILE_PRIMARY.includes(n.href)).map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} className={cx("flex flex-col items-center gap-0.5 py-2 text-[11px]", isActive(href) ? "font-semibold text-ink" : "text-muted")}>
            <Icon size={20} strokeWidth={1.8} />
            {label}
          </Link>
        ))}
        <button onClick={() => setDrawer(true)} className="flex flex-col items-center gap-0.5 py-2 text-[11px] text-muted">
          <Menu size={20} strokeWidth={1.8} />
          More
        </button>
      </nav>
      {drawer ? (
        <div className="fixed inset-0 z-40 bg-ink/40 md:hidden" onClick={() => setDrawer(false)}>
          <div className="absolute inset-x-0 bottom-0 rounded-t-[10px] border-t border-rule bg-surface p-4 pb-[calc(16px+env(safe-area-inset-bottom))]" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold">All sections</span>
              <button onClick={() => setDrawer(false)} aria-label="Close" className="p-1 text-muted">
                <X size={18} />
              </button>
            </div>
            {navList(true)}
            <button onClick={() => void logout()} className="mt-3 w-full rounded border border-rule py-2 text-muted">
              Sign out
            </button>
          </div>
        </div>
      ) : null}
      <ElevationPrompt resolver={resolver} />
    </div>
  );
}

