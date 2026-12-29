// Watches the UniFi Express 7 on store.ui.com and sends a Pushover alert on a restock.
// No dependencies. Node 22.18+ runs this TypeScript file directly.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const env = process.env;
const STORE_URL =
  env.STORE_URL ?? "https://store.ui.com/us/en/category/cloud-gateways-whole-home-wifi/products/ux7";
const PUSHOVER_URL = env.PUSHOVER_URL ?? "https://api.pushover.net/1/messages.json";
const STATE_FILE = env.STATE_FILE ?? "state.json";

const TIME_ZONE = "America/New_York";
const OPEN_HOUR = 7; // 7 AM
const CLOSE_HOUR = 23; // 11 PM
const CHECK_EVERY_MS = Number(env.CHECK_EVERY_MS ?? 5 * 60_000);
const PUBLIC_REPO_WATCH_MINUTES = 50; // must stay under timeout-minutes in the workflow
const FAILURES_BEFORE_WARNING = 3;
const REPEAT_WARNING_MS = 24 * 3_600_000;
const HEARTBEAT_MS = 30 * 24 * 3_600_000; // commit at least monthly: GitHub stops idle schedules at 60 days

export const TARGETS = [
  { key: "twoPack", sku: "UX7-2-US", short: "UX7-2", label: "2-pack", action: "Buy one 2-pack." },
  { key: "single", sku: "UX7-US", short: "UX7", label: "Single unit", action: "Set the quantity to 2." },
] as const;

type Key = (typeof TARGETS)[number]["key"];
type Status = "Available" | "SoldOut" | "ComingSoon";
const KNOWN_STATUSES: readonly string[] = ["Available", "SoldOut", "ComingSoon"];
type Json = Record<string, unknown>;
export type Stock = Record<Key, { status: Status; price?: string }>;

export type State = {
  inStock: Record<Key, boolean>;
  failures: number;
  warnedAt: string | null;
  savedAt: string | null;
};
export const emptyState = (): State => ({
  inStock: { twoPack: false, single: false },
  failures: 0,
  warnedAt: null,
  savedAt: null,
});

// ---------- Reading the page ----------

/** The page is a Next.js page, so its data sits in one JSON script tag. Throws if anything looks unfamiliar. */
export function parseStock(html: string): Stock {
  const raw = html.match(/<script[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!raw) throw new Error("The page has no __NEXT_DATA__ block. It may be a block page or a redesign.");

  const all: { node: Json; inVariants: boolean }[] = [];
  const walk = (value: unknown, inVariants: boolean): void => {
    if (Array.isArray(value)) return value.forEach((v) => walk(v, inVariants));
    if (value === null || typeof value !== "object") return;
    const node = value as Json;
    if (typeof node.status === "string") all.push({ node, inVariants });
    for (const [k, v] of Object.entries(node)) walk(v, k === "variants");
  };
  walk(JSON.parse(raw), false);

  const named = (node: Json, name: string) =>
    Object.values(node).some((v) => typeof v === "string" && v.toLowerCase() === name.toLowerCase());

  const read = (sku: string, short: string) => {
    let hits = all.filter(({ node }) => named(node, sku));
    // Short names also label whole products, so trust them only on entries of a "variants" list.
    if (!hits.length) hits = all.filter(({ node, inVariants }) => inVariants && named(node, short));
    if (!hits.length) throw new Error(`${sku} isn't in the page data.`);
    const known = hits.filter(({ node }) => KNOWN_STATUSES.includes(node.status as string));
    if (!known.length) throw new Error(`${sku} has an unfamiliar status: "${hits[0].node.status}".`);
    // If copies disagree, prefer Available: a false alarm costs less than a missed restock.
    const { node } = known.find((h) => h.node.status === "Available") ?? known[0];
    return { status: node.status as Status, price: readPrice(node) };
  };

  return Object.fromEntries(TARGETS.map((t) => [t.key, read(t.sku, t.short)])) as Stock;
}

function readPrice(node: Json): string | undefined {
  const p = (node.displayPrice ?? node.price) as Json | undefined;
  return typeof p?.amount === "number" && p.amount > 0 ? `$${(p.amount / 100).toFixed(2)}` : undefined;
}

async function fetchStock(): Promise<Stock> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(STORE_URL, {
        headers: { "user-agent": "ux7-monitor/1.0 (personal restock alert)", "cache-control": "no-cache" },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return parseStock(await res.text());
      const err = new Error(`The store answered HTTP ${res.status}.`);
      if (res.status < 500) throw Object.assign(err, { final: true });
      throw err;
    } catch (err) {
      // Retry a network error or a 5xx once. Never hammer a refusal (403, 429).
      if (attempt >= 2 || (err as { final?: boolean }).final) throw err;
      await sleep(Number(env.RETRY_MS ?? 5_000));
    }
  }
}

// ---------- Deciding what to send ----------

export type Push = { title: string; message: string; priority: number };

/** Pure: given the last state and this check's result, returns the push to send (if any) and the next state. */
export function decide(state: State, result: Stock | Error, now: Date): { push?: Push; next: State } {
  if (result instanceof Error) {
    const failures = Math.min(state.failures + 1, FAILURES_BEFORE_WARNING);
    const due = !state.warnedAt || now.getTime() - Date.parse(state.warnedAt) >= REPEAT_WARNING_MS;
    if (failures < FAILURES_BEFORE_WARNING || !due) return { next: { ...state, failures } };
    return {
      push: {
        title: "UX7 watch can't read the store",
        message: `${result.message} You won't get restock alerts until this is fixed.`.slice(0, 1000),
        priority: 0,
      },
      next: { ...state, failures, warnedAt: now.toISOString() },
    };
  }

  const inStock = { ...state.inStock };
  const back = TARGETS.filter((t) => {
    inStock[t.key] = result[t.key].status === "Available";
    return inStock[t.key] && !state.inStock[t.key];
  });
  const next: State = { ...state, inStock, failures: 0, warnedAt: null };

  if (back.length) {
    return {
      push: {
        title: `UX7 in stock: ${back.map((t) => t.label).join(" and ")}`,
        message: back
          .map((t) => `${t.label}${result[t.key].price ? ` ${result[t.key].price} before surcharge` : ""}. ${t.action}`)
          .join("\n"),
        priority: 1, // breaks through quiet hours
      },
      next,
    };
  }
  if (state.warnedAt) {
    return { push: { title: "UX7 watch is working again", message: describe(result), priority: -1 }, next };
  }
  return { next };
}

const describe = (s: Stock) => TARGETS.map((t) => `${t.label}: ${s[t.key].status}`).join(", ");

// ---------- Pushover ----------

async function sendPush(push: Push): Promise<void> {
  if (!env.PUSHOVER_TOKEN || !env.PUSHOVER_USER) {
    throw new Error("PUSHOVER_TOKEN or PUSHOVER_USER is missing. Add both as repository secrets.");
  }
  const body = JSON.stringify({
    token: env.PUSHOVER_TOKEN,
    user: env.PUSHOVER_USER,
    title: push.title,
    message: push.message,
    priority: push.priority,
    url: STORE_URL,
    url_title: "Open the UX7 page",
  });
  for (let attempt = 1; ; attempt++) {
    let problem: string;
    let retry = true;
    try {
      const res = await fetch(PUSHOVER_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return;
      problem = `Pushover answered HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      retry = res.status >= 500; // Pushover says a 4xx won't succeed on a retry
    } catch (err) {
      problem = `Pushover didn't answer: ${(err as Error).message}`;
    }
    if (!retry || attempt >= 3) throw new Error(problem);
    await sleep(Number(env.RETRY_MS ?? 5_000));
  }
}

// ---------- Running ----------

export function isOpen(now: Date): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", hourCycle: "h23" }).format(now),
  );
  return hour >= OPEN_HOUR && hour < CLOSE_HOUR;
}

/** 50 minutes on a public repo, where runners are free. One check per run anywhere else. */
async function watchMinutes(): Promise<number> {
  const set = Number(env.WATCH_MINUTES);
  if (env.WATCH_MINUTES && set >= 0) return set;
  if (!env.GITHUB_REPOSITORY) return 0;
  try {
    const res = await fetch(`${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}`, {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}` },
      signal: AbortSignal.timeout(10_000),
    });
    return ((await res.json()) as Json).private === false ? PUBLIC_REPO_WATCH_MINUTES : 0;
  } catch {
    return 0;
  }
}

const readStock = () => fetchStock().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function manualTest(): Promise<void> {
  const result = await readStock();
  const failed = result instanceof Error;
  const message = failed ? `Pushover works, but the store check failed. ${result.message}` : describe(result);
  console.log(message);
  await sendPush({ title: failed ? "UX7 test: store check failed" : "UX7 test: all working", message, priority: 0 });
  if (failed) process.exitCode = 1;
}

async function watch(): Promise<void> {
  let state = emptyState();
  try {
    state = { ...state, ...JSON.parse(await readFile(STATE_FILE, "utf8")) };
  } catch {
    console.log("No saved state yet, starting fresh.");
  }
  const until = Date.now() + (await watchMinutes()) * 60_000;

  for (;;) {
    const now = new Date();
    if (!isOpen(now) && !env.IGNORE_HOURS) return console.log("Outside 7 AM to 11 PM Eastern, stopping.");

    const result = await readStock();
    if (result instanceof Error) console.log(`::warning::${result.message}`);
    else console.log(`${now.toISOString()} ${describe(result)}`);

    const { push, next } = decide(state, result, now);
    try {
      if (push) {
        await sendPush(push);
        console.log(`Sent: ${push.title}`);
        if (result instanceof Error) process.exitCode = 1; // red run, once per warning
      }
      // Advance only after the push went out, so a failed push is tried again at the next check.
      const { savedAt, ...before } = state;
      const { savedAt: _, ...after } = next;
      const stale = !savedAt || now.getTime() - Date.parse(savedAt) >= HEARTBEAT_MS;
      if (stale || JSON.stringify(before) !== JSON.stringify(after)) {
        state = { ...next, savedAt: now.toISOString() };
        await writeFile(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
      }
    } catch (err) {
      console.log(`::error::${(err as Error).message}`);
      process.exitCode = 1;
    }

    if (Date.now() + CHECK_EVERY_MS > until) return;
    await sleep(CHECK_EVERY_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await (env.GITHUB_EVENT_NAME === "workflow_dispatch" ? manualTest() : watch());
}
