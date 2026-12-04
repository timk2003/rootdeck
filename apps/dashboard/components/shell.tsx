"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, Archive, ArrowUpRight, Bell, Brain, ChevronRight, Cpu, FolderGit2, Gauge, LayoutGrid, LogOut, Menu, Moon, Search, Server, Settings, Sun, TerminalSquare, X } from "lucide-react";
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
      <div className="rd-panel w-full max-w-sm p-6 sm:p-8">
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
            <h1 className="text-[27px] leading-tight font-bold tracking-tight">Sign in to your workstation</h1>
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

function Wordmark() {
  return (
    <div className="flex items-center gap-2.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-[#e9f4e8]">
        {/* The daemon serves this local brand asset in the static export. */}
        <img src="/logo.png" width={26} height={26} alt="" />
      </span>
      <span className="text-[21px] font-bold tracking-[-0.06em]">Rootdeck</span>
    </div>
  );
}

function NavigationSearch({ close }: { close: () => void }) {
  const [query, setQuery] = useState("");
  const router = useRouter();
  const matches = NAV.filter(({ label }) => label.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (matches[0]) {
          router.push(matches[0].href);
          close();
        }
      }}>
        <Input aria-label="Find a dashboard page" autoFocus placeholder="Search pages…" value={query} onChange={(event) => setQuery(event.target.value)} />
      </form>
      {matches.length ? (
        <ul className="grid max-h-[45dvh] gap-1 overflow-y-auto sm:grid-cols-2">
          {matches.map(({ label, href, icon: Icon }) => (
            <li key={href}>
              <Link className="rd-nav-link" href={href} onClick={close}>
                <Icon size={17} aria-hidden /> {label} <ArrowUpRight size={14} className="ml-auto" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      ) : <p className="text-muted">No matching pages.</p>}
    </>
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
      <button onClick={() => setOpen(true)} className="rd-icon-button relative" aria-label={`Notifications (${unread} unread)`}>
        <Bell size={18} />
        {unread > 0 ? <span className="absolute top-1 right-1 min-w-4 rounded-full bg-signal px-1 text-center text-[10.5px] leading-4 font-semibold text-white dark:text-accent-ink">{unread > 99 ? "99+" : unread}</span> : null}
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
  const [search, setSearch] = useState(false);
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
  useEffect(() => {
    if (!auth?.authenticated) return;
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k" || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      setSearch(true);
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [auth?.authenticated]);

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
  const currentPage = NAV.find(({ href }) => isActive(href))?.label ?? "Terminal";
  const navList = (items: typeof NAV) => (
    <ul className="space-y-0.5">
      {items.map(({ href, label, icon: Icon }) => (
        <li key={href}>
          <Link href={href} aria-current={isActive(href) ? "page" : undefined} onClick={() => setDrawer(false)} className="rd-nav-link">
            <Icon size={17} strokeWidth={1.75} aria-hidden />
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
    <div className="min-h-dvh md:grid md:grid-cols-[200px_minmax(0,1fr)] xl:grid-cols-[222px_minmax(0,1fr)]">
      <aside className="rd-sidebar sticky top-0 hidden h-dvh flex-col px-4 py-5 md:flex">
        <Link href="/" className="mb-9 block px-1" aria-label="Rootdeck overview"><Wordmark /></Link>
        <nav className="flex-1 space-y-6 overflow-y-auto" aria-label="Main">
          <div>
            <p className="mb-1.5 px-2.5 text-[11px] font-semibold tracking-[.13em] text-[#aebcaf] uppercase">Workspace</p>
            {navList(NAV.slice(0, 5))}
          </div>
          <div>
            <p className="mb-1.5 px-2.5 text-[11px] font-semibold tracking-[.13em] text-[#aebcaf] uppercase">Operations</p>
            {navList(NAV.slice(5))}
          </div>
        </nav>
        <div className="mt-4 border-t border-[#3b493e] pt-3">
          <button onClick={() => void logout()} className="flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-[#becbbf] hover:bg-[#2a392e] hover:text-white">
            <LogOut size={16} aria-hidden /> Sign out
          </button>
        </div>
      </aside>

      <div className="min-w-0">
        <header className="rd-topbar sticky top-0 z-20 border-b border-rule">
          <div className="mx-auto flex min-h-16 max-w-[1512px] items-center justify-between gap-3 px-4 md:px-7 xl:px-9">
            <Link href="/" className="md:hidden" aria-label="Rootdeck overview"><Wordmark /></Link>
            <div className="hidden items-center gap-2.5 text-[13px] md:flex">
              <span className="text-muted">Workstation</span>
              <ChevronRight size={13} className="text-faint" aria-hidden />
              <span className="font-bold">{currentPage}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="mr-2 hidden items-center gap-2 rounded-full bg-surface px-3 py-1.5 text-[12px] font-semibold text-muted lg:flex" title={live ? "Receiving live updates" : "Live updates disconnected. Pages still refresh periodically."}>
                <span className={cx("lamp", live ? "bg-ok" : "bg-signal")} aria-hidden />
                {live ? "Live connection" : "Reconnecting…"}
              </span>
              <button onClick={() => setSearch(true)} className="rd-icon-button rd-search-button" aria-label="Search navigation" aria-keyshortcuts="Meta+K Control+K">
                <Search size={16} aria-hidden /> <span className="hidden md:inline">Search</span>
                <kbd className="hidden rounded border border-rule bg-raised px-1.5 py-0.5 font-mono text-[10px] lg:inline">⌘ K</kbd>
              </button>
              <NotificationsButton />
              <button onClick={theme.toggle} className="rd-icon-button" aria-label="Toggle colour theme">
                {theme.dark ? <Sun size={17} /> : <Moon size={17} />}
              </button>
            </div>
          </div>
        </header>
        <main className="mx-auto max-w-[1512px] px-4 pt-6 pb-28 md:px-7 md:pt-8 md:pb-12 xl:px-9">{children}</main>
      </div>

      {/* mobile tab bar */}
      <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-rule bg-surface pb-[env(safe-area-inset-bottom)] md:hidden" aria-label="Main">
        {NAV.filter((n) => MOBILE_PRIMARY.includes(n.href)).map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} aria-current={isActive(href) ? "page" : undefined} className={cx("flex flex-col items-center gap-0.5 py-2 text-[11px]", isActive(href) ? "bg-accent-soft font-bold text-ink" : "text-muted")}>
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
          <div className="rd-drawer absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-[18px] border-t border-rule bg-surface p-4 pb-[calc(16px+env(safe-area-inset-bottom))]" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold">All sections</span>
              <button onClick={() => setDrawer(false)} aria-label="Close" className="p-1 text-muted">
                <X size={18} />
              </button>
            </div>
            {navList(NAV)}
            <button onClick={() => void logout()} className="mt-3 w-full rounded border border-rule py-2 text-muted">
              Sign out
            </button>
          </div>
        </div>
      ) : null}
      <Dialog title="Find a page" open={search} onClose={() => setSearch(false)}>
        {search ? <NavigationSearch close={() => setSearch(false)} /> : null}
      </Dialog>
      <ElevationPrompt resolver={resolver} />
    </div>
  );
}

