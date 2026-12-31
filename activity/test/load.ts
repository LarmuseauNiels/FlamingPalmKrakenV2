/**
 * Compiles src with the Vite the app is built with, so the tests run the real
 * modules in Node (import.meta.env, extensionless imports, CSS and all). The
 * output keeps one file per module and its source maps, for coverage.
 *
 * There is no DOM: `document` and `window` below are only what the modules
 * touch while loading and what toast() and the music player's polling need.
 */
import { after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const src = join(root, "src");

/** Logic that is private to a feature, made importable in the compiled copy only. */
const PRIVATE: Record<string, string[]> = {
  "features/raids.ts": ["describeBoard", "toLocalInputValue", "deepLinkedRaidId"],
  "features/servers.ts": ["formatBytes", "formatUptime", "stateOf"],
  "features/store.ts": ["applyFilters"],
};

const SDK = "\0discord-sdk";

/** Compiles the given modules ("features/raids.ts") and returns an importer for them. */
export async function compile(entries: string[], env: Record<string, string> = {}): Promise<(entry: string) => Promise<any>> {
  const dir = mkdtempSync(join(tmpdir(), "activity-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  await build({
    root,
    configFile: false,
    envFile: false,
    logLevel: "error",
    cacheDir: join(dir, "cache"),
    define: Object.fromEntries(Object.entries(env).map(([name, value]) => [`import.meta.env.${name}`, JSON.stringify(value)])),
    plugins: [
      {
        name: "activity-test",
        enforce: "pre",
        resolveId: (id: string) => (id === "@discord/embedded-app-sdk" ? SDK : undefined),
        // Tests put their stand-in on globalThis.DiscordSDK.
        load: (id: string) =>
          id === SDK ? "export function DiscordSDK(...args) { return new globalThis.DiscordSDK(...args); }" : undefined,
        transform(code: string, id: string) {
          const names = PRIVATE[relative(src, id).split(sep).join("/")];
          // Appended on the last line, so the original line numbers still hold.
          return names ? { code: `${code}\nexport { ${names.join(", ")} };`, map: null } : undefined;
        },
      },
    ],
    build: {
      ssr: true,
      outDir: join(dir, "out"),
      emptyOutDir: false,
      sourcemap: true,
      minify: false,
      rollupOptions: {
        input: entries.map((entry) => join(src, entry)),
        output: { format: "es", preserveModules: true, preserveModulesRoot: src, entryFileNames: "[name].mjs" },
      },
    },
  });
  return (entry) => import(pathToFileURL(join(dir, "out", entry.replace(/\.ts$/, ".mjs"))).href);
}

/** Messages toast() put on the page, oldest first. */
export const toasts: { text: string; kind: "ok" | "bad" }[] = [];

function node() {
  const self = {
    className: "",
    textContent: "",
    children: [] as any[],
    setAttribute() {},
    append: (...children: any[]) => void self.children.push(...children),
    remove() {},
  };
  return self;
}

export const page = Object.assign(new EventTarget(), {
  hidden: false,
  getElementById: () => node(),
  querySelector: () => null,
  createElement: node,
  createElementNS: node,
  body: {
    append(toast: ReturnType<typeof node>) {
      toasts.push({
        text: toast.children.map((child) => child.textContent).join(""),
        kind: toast.className.includes("toast-bad") ? "bad" : "ok",
      });
    },
  },
});

(globalThis as any).document = page;
// Looked up on every call, so mocked timers are used.
(globalThis as any).window = { setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args) };

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Parsed JSON, undefined when there was none. */
  body: any;
  signal: AbortSignal | undefined;
}

/** Answers every fetch with `reply` and returns the calls made. */
export function stubFetch(reply: (call: Call) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      url,
      headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body === undefined ? undefined : JSON.parse(init.body as string),
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return calls;
}

export const json = (value: unknown): Response => Response.json(value);

/** Lets promise chains finish without waiting on a clock. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}
