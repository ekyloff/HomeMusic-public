import { Component, lazy, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import { report } from '../lib/ui';

const CHUNK_ERR = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|ChunkLoadError/i;
const RELOAD_KEY = 'hm:chunk-reload';
const UPDATE_RELOADED_FOR = 'hm-reloaded-for';
const failedGuards = new Set<string>();
let reloadInFlight = false;
let lastWorkingHash = '#/home';
let activeHash = typeof window !== 'undefined' ? (window.location?.hash || '#/home') : '#/home';

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('hashchange', () => {
    const next = window.location?.hash || '#/home';
    if (next !== activeHash) {
      lastWorkingHash = activeHash;
      activeHash = next;
    }
  });
}

function isOfflineFailure(error: Error): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const msg = error.message || '';
  return CHUNK_ERR.test(msg) && typeof navigator !== 'undefined' && !navigator.onLine;
}

function currentRoutePath(): string {
  return (window.location.hash.replace(/^#/, '') || '/').split('?')[0];
}

function reloadGuardKey(): string {
  return `${__HM_BUILD__}:${currentRoutePath()}`;
}

/** Update the controlling service worker first (otherwise `sw.js` serves the old hardcoded SHELL_HTML with the same
 * stale chunk hashes again), record the server build so `lib/update.ts` avoids a double reload, then reload once. */
async function reloadWithFreshWorker(): Promise<void> {
  try {
    const res = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const build = ((await res.json()) as { web_build?: string | null }).web_build;
      if (build && build !== __HM_BUILD__) {
        sessionStorage.setItem(UPDATE_RELOADED_FOR, build);
      }
    }
  } catch (e) {
    console.debug('healthz build check before chunk reload failed', e);
  }
  const sw = 'serviceWorker' in navigator ? navigator.serviceWorker : null;
  if (sw) {
    try {
      const reg = await sw.getRegistration();
      if (reg) {
        let changed = false;
        const taken = new Promise<void>((resolve) =>
          sw.addEventListener('controllerchange', () => {
            changed = true;
            resolve();
          }, { once: true }),
        );
        await Promise.race([
          reg.update().then(() => (!changed && (reg.installing || reg.waiting) ? taken : undefined)),
          new Promise<void>((r) => setTimeout(r, 6000)),
        ]);
      }
    } catch (e) {
      console.debug('service worker update before chunk reload failed', e);
    }
  }
  window.location.reload();
}

/** Reload once per build and route on a stale lazy-loaded chunk after a deploy; returns true if a reload is running. */
export function reloadOnStaleChunk(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!CHUNK_ERR.test(msg)) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  if (reloadInFlight) return true;
  const guard = reloadGuardKey();
  if (failedGuards.has(guard)) return false;
  try {
    const raw = sessionStorage.getItem(RELOAD_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const seen = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : raw ? [raw] : [];
    if (seen.includes(guard)) return false;
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify([...seen.slice(-9), guard]));
  } catch (e) {
    console.debug('chunk reload guard storage unavailable', e);
  }
  failedGuards.add(guard);
  reloadInFlight = true;
  void reloadWithFreshWorker();
  return true;
}

/** Code-split named export wrapper: triggers a single SW-refreshed reload on stale deploy chunks and keeps
 * `<Suspense>` pending while the reload runs instead of flashing ErrorBoundary or crashing on undefined modules. */
export const lazyNamed = <M, K extends keyof M>(load: () => Promise<M>, key: K) =>
  lazy(async () => {
    try {
      const mod = await load();
      if (!mod && reloadInFlight) {
        return new Promise<never>(() => {});
      }
      return {
        default: mod[key] as M[K] extends ComponentType<infer P> ? ComponentType<P> : never,
      };
    } catch (err) {
      if (reloadOnStaleChunk(err)) {
        return new Promise<never>(() => {});
      }
      throw err;
    }
  });

/** The last word of the page: an error thrown while drawing unmounts the whole React tree, and what is left is the
 * manifest's background — a black screen with nothing to tap. Here the error is said, with a way back. Kept plain
 * (no shared components): whatever threw may be among them. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; reloading: boolean }> {
  state: { error: Error | null; reloading: boolean } = { error: null, reloading: false };

  static getDerivedStateFromError(error: Error) {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return { error, reloading: !offline && CHUNK_ERR.test(error.message || '') };
  }

  componentDidMount() {
    window.addEventListener?.('online', this.handleOnline);
  }

  componentWillUnmount() {
    window.removeEventListener?.('online', this.handleOnline);
  }

  private handleOnline = () => {
    if (this.state.error && CHUNK_ERR.test(this.state.error.message || '')) {
      this.setState({ error: null, reloading: false });
    }
  };

  private goBack = () => {
    const cur = window.location.hash || '#/home';
    const fallback = lastWorkingHash && lastWorkingHash !== cur ? lastWorkingHash : '#/home';
    this.setState({ error: null, reloading: false }, () => {
      if (window.location.hash !== fallback) {
        window.location.hash = fallback;
      }
    });
  };

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (reloadOnStaleChunk(error)) return;
    if (this.state.reloading) this.setState({ reloading: false });
    if (isOfflineFailure(error)) return;
    console.error('render failed', error, info.componentStack);
    // the Hub's log is told where it broke too — the bundle's place of the throw and the components around it — so
    // that «что-то сломалось» is looked up there, not asked of the listener's console
    const at = (error.stack ?? '').split('\n').slice(1, 3).map((l) => l.trim()).join(' ');
    const within = (info.componentStack ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join(' ');
    report(`render failed: ${error.message || String(error)} | ${at} | ${within}`);
  }

  render() {
    const { error, reloading } = this.state;
    if (!error) return this.props.children;
    if (reloading) {
      return (
        <div className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
          <img src="/icons/icon.svg" alt="" width={56} height={56} className="rounded-2xl opacity-60" />
          <div className="text-sm text-muted">Обновляем приложение…</div>
        </div>
      );
    }
    const offlineChunk = isOfflineFailure(error) || (CHUNK_ERR.test(error.message || '') && typeof navigator !== 'undefined' && navigator.onLine === false);
    if (offlineChunk) {
      return (
        <div className="flex min-h-[70dvh] flex-col items-center justify-center gap-3 p-6 text-center">
          <img src="/icons/icon.svg" alt="" width={52} height={52} className="rounded-2xl opacity-65" />
          <div className="text-base font-semibold">Нет подключения к интернету</div>
          <p className="max-w-xs text-sm text-muted">
            Этот экран ещё не сохранён на устройстве — он откроется автоматически, когда появится связь.
          </p>
          <div className="flex flex-wrap justify-center gap-2.5 pt-1">
            <button
              type="button"
              className="min-h-11 cursor-pointer rounded-full bg-accent px-5 py-2 text-sm font-semibold text-on-accent transition hover:brightness-105 active:scale-95"
              onClick={this.goBack}
            >
              Вернуться назад
            </button>
            <button
              type="button"
              className="min-h-11 cursor-pointer rounded-full bg-white/10 px-4 py-2 text-sm transition hover:bg-white/15 active:scale-95"
              onClick={() => this.setState({ error: null })}
            >
              Повторить
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        <img src="/icons/icon.svg" alt="" width={56} height={56} className="rounded-2xl opacity-60" />
        <div className="text-base font-semibold">Что-то сломалось</div>
        <pre className="max-w-full overflow-auto whitespace-pre-wrap break-words text-xs opacity-60">{error.message || String(error)}</pre>
        <div className="flex flex-wrap justify-center gap-3">
          <button
            type="button"
            className="min-h-11 cursor-pointer rounded-full bg-accent px-5 py-2 text-sm font-semibold text-on-accent transition hover:brightness-105 active:scale-95"
            onClick={this.goBack}
          >
            Вернуться назад
          </button>
          <button
            type="button"
            className="min-h-11 cursor-pointer rounded-full bg-white/10 px-4 py-2 text-sm transition hover:bg-white/15 active:scale-95 active:bg-white/25"
            onClick={() => this.setState({ error: null })}
          >
            Попробовать снова
          </button>
          <button
            type="button"
            className="min-h-11 cursor-pointer rounded-full bg-white/10 px-4 py-2 text-sm transition hover:bg-white/15 active:scale-95 active:bg-white/25"
            onClick={() => {
              this.setState({ reloading: true });
              void reloadWithFreshWorker();
            }}
          >
            Перезагрузить
          </button>
        </div>
      </div>
    );
  }
}
