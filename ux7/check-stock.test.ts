// Run with: node --test
// The page samples below are built by hand from the store's known field names, not captured from the live page.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decide, emptyState, isOpen, parseStock } from "./check-stock.ts";

const page = (single: string, twoPack: string, threePack = "SoldOut") => {
  const variant = (sku: string, status: string, amount: number) => ({
    id: `id-${sku}`, sku, status, displayPrice: { amount, currency: "USD" }, soldOutAt: "2026-12-29T18:50:00Z",
  });
  const data = {
    buildId: "abc",
    props: { pageProps: { collection: { products: [
      { slug: "ux7", status: "Active", variants: [
        variant("UX7-3-US", threePack, 55900), variant("UX7-2-US", twoPack, 37900), variant("UX7-US", single, 19900) ] },
      { slug: "uacc-fm", variants: [variant("UACC-FM-16cm", "Available", 2900)] },
    ] } } },
  };
  return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
};
const at = (iso: string) => new Date(iso);
const NOON = at("2026-12-30T17:00:00Z");

test("reads each variant's own status, ignoring the 3-pack and accessories", () => {
  assert.deepEqual(parseStock(page("SoldOut", "SoldOut", "Available")), {
    single: { status: "SoldOut", price: "$199.00" }, twoPack: { status: "SoldOut", price: "$379.00" } });
  assert.equal(parseStock(page("Available", "SoldOut")).single.status, "Available");
  assert.equal(parseStock(page("SoldOut", "Available")).twoPack.status, "Available");
});

test("accepts short SKUs, but only inside a variants list", () => {
  const short = page("Available", "SoldOut").replaceAll("-US", "");
  assert.equal(parseStock(short).single.status, "Available");
  assert.throws(() => parseStock(short.replaceAll('"variants"', '"things"')), /isn't in the page data/);
});

test("a changed or blocked page throws instead of reading as sold out", () => {
  assert.throws(() => parseStock("<html>Just a moment...</html>"), /no __NEXT_DATA__/);
  assert.throws(() => parseStock(page("SoldOut", "SoldOut").replaceAll("UX7-2-US", "NEW")), /UX7-2-US isn't/);
  assert.throws(() => parseStock(page("Backorder", "SoldOut")), /unfamiliar status: "Backorder"/);
  assert.throws(() => parseStock('<script id="__NEXT_DATA__">{oops</script>'), SyntaxError);
});

test("one alert per restock, and a new one after it sells out", () => {
  let state = emptyState();
  const titles = [["SoldOut", "SoldOut"], ["Available", "SoldOut"], ["Available", "SoldOut"], ["Available", "Available"],
    ["SoldOut", "SoldOut"], ["Available", "Available"]].map(([s, t]) => {
    const { push, next } = decide(state, parseStock(page(s, t)), NOON);
    state = next;
    return push?.title ?? null;
  });
  assert.deepEqual(titles, [null, "UX7 in stock: Single unit", null, "UX7 in stock: 2-pack", null,
    "UX7 in stock: 2-pack and Single unit"]);
});

test("warns after 3 failures, then daily, then says it recovered, and never forgets stock", () => {
  let state = { ...emptyState(), inStock: { single: true, twoPack: false } };
  const step = (r: Error | string, when: Date) => {
    const { push, next } = decide(state, r instanceof Error ? r : parseStock(r), when);
    state = next;
    return push?.title ?? null;
  };
  const bad = new Error("HTTP 403");
  assert.deepEqual([1, 2, 3, 4].map(() => step(bad, NOON)), [null, null, "UX7 watch can't read the store", null]);
  assert.equal(step(bad, at("2026-12-31T17:00:00Z")), "UX7 watch can't read the store");
  assert.equal(step(page("Available", "SoldOut"), at("2026-12-31T17:05:00Z")), "UX7 watch is working again");
});

test("7 AM to 11 PM Eastern in winter and in summer", () => {
  assert.deepEqual(["2027-01-06T11:59Z", "2027-01-06T12:00Z", "2027-01-07T03:59Z", "2027-01-07T04:00Z"].map((t) => isOpen(at(t))),
    [false, true, true, false]);
  assert.deepEqual(["2027-07-06T10:59Z", "2027-07-06T11:00Z", "2027-07-07T02:59Z", "2027-07-07T03:00Z"].map((t) => isOpen(at(t))),
    [false, true, true, false]);
});

test("whole script against a stub store and a stub Pushover", async (t) => {
  const pages: (string | number)[] = [];
  const pushes: Record<string, unknown>[] = [];
  let pushStatus = 200;
  let isPrivate = true;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/push") {
      if (pushStatus === 200) pushes.push(JSON.parse(body));
      return void res.writeHead(pushStatus).end("{}");
    }
    if (req.url?.startsWith("/repos/")) return void res.end(JSON.stringify({ private: isPrivate }));
    const next = pages.shift() ?? 500;
    if (typeof next === "number") res.writeHead(next).end();
    else res.end(next);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stateFile = join(await mkdtemp(join(tmpdir(), "ux7-")), "state.json");

  // killAfter stops a run that is meant to keep waiting, and resolves with code null.
  const run = (extra: Record<string, string> = {}, killAfter?: number) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, ["check-stock.ts"], { cwd: import.meta.dirname, env: {
        PATH: process.env.PATH, STORE_URL: `${base}/ux7`, PUSHOVER_URL: `${base}/push`, STATE_FILE: stateFile,
        GITHUB_API_URL: base, GITHUB_REPOSITORY: "me/repo", GITHUB_EVENT_NAME: "schedule",
        PUSHOVER_TOKEN: "t", PUSHOVER_USER: "u", IGNORE_HOURS: "1", RETRY_MS: "1", ...extra } });
      if (killAfter) setTimeout(() => child.kill(), killAfter);
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code, out }));
    });

  pages.push(page("SoldOut", "SoldOut"));
  assert.equal((await run()).code, 0);
  assert.equal(pushes.length, 0);

  // A push that fails is not marked as sent, so the next run tries again.
  pushStatus = 400;
  pages.push(page("Available", "SoldOut"));
  assert.equal((await run()).code, 1);
  pushStatus = 200;
  pages.push(page("Available", "SoldOut"));
  assert.equal((await run()).code, 0);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].priority, 1);
  assert.match(String(pushes[0].message), /Single unit \$199\.00 before surcharge\. Set the quantity to 2\./);

  // Still in stock on the next run: state came from the file, no repeat.
  pages.push(page("Available", "SoldOut"));
  await run();
  assert.equal(pushes.length, 1);

  // Refused by the store: three runs, one warning, one red run.
  pages.push(403, 403, 403);
  assert.deepEqual([(await run()).code, (await run()).code, (await run()).code], [0, 0, 1]);
  assert.equal(pushes.length, 2);

  // A public repo keeps watching inside one run and catches a restock midway.
  await writeFile(stateFile, JSON.stringify(emptyState()));
  isPrivate = false;
  pages.push(page("SoldOut", "SoldOut"));
  assert.equal((await run({ CHECK_EVERY_MS: "60000" }, 1500)).code, null, "should still be waiting");
  isPrivate = true;
  pages.push(page("SoldOut", "SoldOut"));
  assert.equal((await run({ CHECK_EVERY_MS: "60000" }, 5000)).code, 0, "a private repo checks once");
  pages.push(page("SoldOut", "SoldOut"), page("SoldOut", "Available"), page("SoldOut", "Available"));
  await run({ WATCH_MINUTES: "0.02", CHECK_EVERY_MS: "400" });
  assert.equal(pushes.length, 3);
  assert.equal(pushes[2].title, "UX7 in stock: 2-pack");
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).inStock.twoPack, true);

  // Manual test: always pushes, reports what it read, goes red when the store can't be read.
  pages.push(page("SoldOut", "SoldOut"), 403);
  assert.equal((await run({ GITHUB_EVENT_NAME: "workflow_dispatch" })).code, 0);
  assert.equal(pushes[3].message, "2-pack: SoldOut, Single unit: SoldOut");
  assert.equal((await run({ GITHUB_EVENT_NAME: "workflow_dispatch" })).code, 1);
  assert.equal(pushes[4].title, "UX7 test: store check failed");
});
