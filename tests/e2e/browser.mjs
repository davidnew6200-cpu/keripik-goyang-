// A tiny browser driver for the end-to-end tests: starts Chrome, Edge or Chromium headless and talks to it over the
// DevTools protocol (no npm packages). Set BROWSER_PATH to use a specific browser.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function findBrowser() {
  const candidates = [
    process.env.BROWSER_PATH, process.env.CHROME_PATH, process.env.EDGE_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/** Opens a page. Options: width, height, mobile (touch + phone user agent), dpr. */
export async function launch({ width = 1280, height = 900, mobile = false, dpr = 1 } = {}) {
  const exe = findBrowser();
  if (!exe) throw new Error("No Chrome, Edge or Chromium found. Set BROWSER_PATH.");
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "kg-e2e-"));
  const child = spawn(exe, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--disable-extensions", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });

  let wsUrl;
  for (let i = 0; i < 100 && !wsUrl; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      wsUrl = list.find((target) => target.type === "page")?.webSocketDebuggerUrl;
    } catch {
      /* still starting */
    }
    if (!wsUrl) await sleep(200);
  }
  if (!wsUrl) {
    child.kill();
    throw new Error("the browser did not start");
  }

  const socket = new WebSocket(wsUrl);
  await new Promise((resolve) => socket.addEventListener("open", resolve));
  let nextId = 1;
  const pending = new Map();
  const waiters = [];
  const problems = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") problems.push(`exception: ${message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text}`);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") problems.push(`console.error: ${message.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error" && !/favicon|Failed to load resource: the server responded with a status of (401|404|409|400|429|502|503)/.test(message.params.entry.text)) problems.push(`log: ${message.params.entry.text}`);
    for (let i = waiters.length - 1; i >= 0; i -= 1) if (waiters[i].name === message.method) waiters.splice(i, 1)[0].resolve();
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  await send("DOM.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile });
  if (mobile) await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

  const page = {
    problems,
    send,
    async goto(url) {
      // Same page, different "#..." part: that is not a page load, so just change the hash (the app listens for it).
      const current = await page.eval("location.href").catch(() => "");
      if (url.includes("#") && current.split("#")[0] === url.split("#")[0]) {
        await page.eval(`location.hash = ${JSON.stringify(url.slice(url.indexOf("#")))}`);
        return;
      }
      const loaded = new Promise((resolve) => waiters.push({ name: "Page.loadEventFired", resolve }));
      await send("Page.navigate", { url });
      await loaded;
      await send("Runtime.evaluate", { expression: "document.fonts.ready.then(() => true)", awaitPromise: true });
    },
    async eval(expression) {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
    /** Polls a JavaScript expression until it is truthy. */
    async waitFor(expression, { timeout = 10_000, label = expression } = {}) {
      const end = Date.now() + timeout;
      let last;
      while (Date.now() < end) {
        try {
          last = await page.eval(expression);
          if (last) return last;
        } catch {
          /* page is navigating */
        }
        await sleep(100);
      }
      throw new Error(`timed out waiting for: ${label} (last value: ${JSON.stringify(last)})`);
    },
    click: (selector) => page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("no element ${selector.replace(/"/g, "'")}"); el.click(); return true; })()`),
    fill: (selector, value) => page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("no element ${selector.replace(/"/g, "'")}"); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`),
    text: (selector) => page.eval(`document.querySelector(${JSON.stringify(selector)})?.innerText?.replace(/\\s+/g, " ").trim() ?? null`),
    count: (selector) => page.eval(`document.querySelectorAll(${JSON.stringify(selector)}).length`),
    scrollTo: (selector, offset = 100) => page.eval(`window.scrollTo({ top: document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().top + scrollY - ${offset}, behavior: "instant" })`),
    async setFiles(selector, files) {
      const { root } = await send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector });
      await send("DOM.setFileInputFiles", { files, nodeId });
      await page.eval(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new Event("change", { bubbles: true }))`);
    },
    async screenshot(file) {
      const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 80 });
      fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
    },
    async close() {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      child.kill();
      await sleep(500);
      try {
        fs.rmSync(profile, { recursive: true, force: true });
      } catch {
        /* the temp folder is cleaned up by the OS later */
      }
    },
  };
  return page;
}
