// The Vercel entry point (api/index.js): the settings it fills in, and that on a host that wipes files the shop runs
// closed with the admin switched off.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/lib/config.js";
import { boot } from "./helpers/harness.js";

test("vercelEnv fills in what Vercel needs and keeps what the project sets itself", async () => {
  const { vercelEnv } = await import("../api/index.js");
  const env = vercelEnv({ VERCEL_PROJECT_PRODUCTION_URL: "keripik-goyang.vercel.app" });
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.DATA_DIR, "/tmp/keripik-goyang");
  assert.equal(env.TRUST_PROXY, "1");
  assert.equal(env.EPHEMERAL_STORAGE, "1");
  assert.equal(env.PUBLIC_BASE_URL, "https://keripik-goyang.vercel.app");
  const own = vercelEnv({ PUBLIC_BASE_URL: "https://keripikgoyang.example", VERCEL_PROJECT_PRODUCTION_URL: "x.vercel.app", DATA_DIR: "/tmp/other" });
  assert.equal(own.PUBLIC_BASE_URL, "https://keripikgoyang.example");
  assert.equal(own.DATA_DIR, "/tmp/other");
});

test("EPHEMERAL_STORAGE=1 is read from the environment", () => {
  assert.equal(loadConfig({ EPHEMERAL_STORAGE: "1" }).ephemeralStorage, true);
  assert.equal(loadConfig({}).ephemeralStorage, false);
});

test("on a host that wipes files the shop stays closed even with every owner setting filled in", async (t) => {
  const shop = await boot({ overrides: { ephemeralStorage: true } }); // boot() also fills in every go-live setting
  t.after(() => shop.close());
  const { readiness } = shop.app.checkout.snapshot();
  const failing = readiness.checks.filter((c) => c.required && !c.ok).map((c) => c.id);
  assert.deepEqual(failing, ["storage"], "storage is the only, and a blocking, problem");
  assert.equal(readiness.orderingOpen, false);
  assert.match(await (await fetch(`${shop.base}/`)).text(), /data-shop="closed"/);
});

test("the Vercel handler serves the shop closed, with the admin switched off", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-vercel-"));
  Object.assign(process.env, { DATA_DIR: dir, LOG_LEVEL: "error", VERCEL_PROJECT_PRODUCTION_URL: "keripik-goyang.vercel.app" });
  delete process.env.NODE_ENV;
  delete process.env.PUBLIC_BASE_URL;
  const { default: handler } = await import("../api/index.js");
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* the database file stays open until the process ends on Windows */
    }
  });

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /data-shop="closed"/, "direct ordering is closed");
  assert.match(html, /https:\/\/keripik-goyang\.vercel\.app/, "links use the production address");
  assert.doesNotMatch(html, /\{\{|\}\}|<!--#include/, "templates are filled in");

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const admin = await fetch(`${base}/admin/`);
  assert.equal(admin.status, 200);

  const login = await fetch(`${base}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "x", password: "y" }) });
  assert.equal(login.status, 503);
  const body = await login.json();
  assert.equal(body.error.code, "admin_unavailable");
  assert.match(body.error.message, /Admin tidak tersedia/);

  const robots = await (await fetch(`${base}/robots.txt`)).text();
  assert.match(robots, /Sitemap: https:\/\/keripik-goyang\.vercel\.app\/sitemap\.xml/);
});
