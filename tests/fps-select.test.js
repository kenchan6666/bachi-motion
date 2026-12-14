/**
 * FPS selector: 30 / 60 / 120 / 144 fps pills in transport, URL ?fps=,
 * preview state, and export payload forwarding (web + batch-ui + render-server).
 *
 *   node tests/fps-select.test.js
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert");

const ROOT = path.resolve(process.env.BM_ROOT || path.join(__dirname, ".."));
const batchUi = require(path.join(ROOT, "js/batch-ui.js"));
const { materializeJobs } = require(path.join(ROOT, "js/render-server.js"));

function loadPuppeteer() {
  const candidates = [
    path.join(ROOT, "node_modules", "puppeteer-core"),
    "puppeteer-core",
  ];
  for (const c of candidates) {
    try { return require(c); } catch (e) { /* next */ }
  }
  throw new Error("Cannot find puppeteer-core");
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".tja": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

function startStaticServer(root) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname);
      if (rel === "/") rel = "/index.html";
      const file = path.normalize(path.join(root, rel));
      if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
      fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404); res.end("not found"); return; }
        res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
        res.end(buf);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  // 1. Unit checks for serializeJob & materializeJobs
  assert.strictEqual(batchUi.serializeJob({ tjaText: "TITLE:a\n", hits: false }).fps, 60, "default fps is 60");
  assert.strictEqual(batchUi.serializeJob({ tjaText: "TITLE:a\n", hits: false, fps: 120 }).fps, 120, "keeps fps 120");
  assert.strictEqual(batchUi.serializeJob({ tjaText: "TITLE:a\n", hits: false, fps: -5 }).fps, 60, "invalid fps falls back to 60");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bachi-fps-"));
  try {
    const mat = materializeJobs([{ tjaText: "TITLE:x\nBPM:120\n#START\n12,\n#END\n", fps: 120 }], tmp);
    assert.strictEqual(mat[0].fps, 120, "materializeJobs preserves fps=120");
    assert.throws(() => {
      materializeJobs([{ tjaText: "TITLE:x\nBPM:120\n#START\n12,\n#END\n", fps: 0 }], tmp);
    }, /帧率/, "materializeJobs rejects fps=0");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 2. Browser checks: pills, URL ?fps=, layout, and render POST payload
  const puppeteer = loadPuppeteer();
  const chrome = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/google-chrome";
  const { server, port } = await startStaticServer(ROOT);
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: chrome,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    await page.goto("http://127.0.0.1:" + port + "/index.html", { waitUntil: "networkidle0", timeout: 30000 });
    await page.waitForFunction(() => window.taikoAnim && window.BachiApp && document.getElementById("fpsGroup"), { timeout: 15000 });

    const initial = await page.evaluate(() => ({
      fps: window.taikoAnim.state.fps,
      buttons: [...document.querySelectorAll("#fpsGroup [data-fps]")].map((b) => ({
        v: Number(b.dataset.fps),
        on: b.classList.contains("on"),
        pressed: b.getAttribute("aria-pressed"),
      })),
    }));
    assert.strictEqual(initial.fps, 60);
    assert.deepStrictEqual(initial.buttons.map((b) => b.v), [30, 60, 120, 144]);
    assert.strictEqual(initial.buttons.find((b) => b.v === 60).on, true);
    assert.strictEqual(initial.buttons.find((b) => b.v === 60).pressed, "true");

    // Stub fetch & EventSource and verify clicking 120fps sends fps: 120 to /api/batch
    await page.evaluate(() => {
      window.__posts = [];
      window.fetch = (url, opts) => {
        if (String(url).includes("/api/batch") && opts && opts.method === "POST") {
          window.__posts.push(JSON.parse(opts.body));
          return Promise.resolve({ ok: true, text: () => Promise.resolve(JSON.stringify({ id: "ok" })) });
        }
        return Promise.resolve({ ok: false, text: () => Promise.resolve("") });
      };
      window.EventSource = function () {
        this.close = () => {};
        setTimeout(() => {
          if (this.onmessage) {
            this.onmessage({ data: JSON.stringify({ done: true, failed: 0, files: [], itemFraction: 1 }) });
          }
        }, 0);
      };
      document.getElementById("settingsPlay").open = true;
    });

    await page.click('#fpsGroup [data-fps="120"]');
    const after120 = await page.evaluate(() => ({
      fps: window.taikoAnim.state.fps,
      on: document.querySelector('#fpsGroup [data-fps="120"]').classList.contains("on"),
      off60: !document.querySelector('#fpsGroup [data-fps="60"]').classList.contains("on"),
    }));
    assert.strictEqual(after120.fps, 120);
    assert.strictEqual(after120.on, true);
    assert.strictEqual(after120.off60, true);

    await page.click("#renderStart");
    await page.waitForFunction(() => window.__posts.length === 1 && !document.getElementById("renderStart").disabled);
    const postedFps = await page.evaluate(() => window.__posts[0].jobs[0].fps);
    assert.strictEqual(postedFps, 120, "开始渲染 sends selected 120fps");

    // URL ?fps=30 initializes correctly
    await page.goto("http://127.0.0.1:" + port + "/index.html?fps=30", { waitUntil: "networkidle0", timeout: 30000 });
    await page.waitForFunction(() => window.taikoAnim && window.taikoAnim.state, { timeout: 15000 });
    const urlFps = await page.evaluate(() => ({
      fps: window.taikoAnim.state.fps,
      on30: document.querySelector('#fpsGroup [data-fps="30"]').classList.contains("on"),
    }));
    assert.strictEqual(urlFps.fps, 30);
    assert.strictEqual(urlFps.on30, true);

    // Check layout fits cleanly without overflow on desktop & mobile
    for (const vp of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 1 });
      const rect = await page.evaluate(() => {
        const el = document.getElementById("fpsGroup");
        const r = el.getBoundingClientRect();
        return { x: r.x, right: r.right, w: r.width, h: r.height, vw: window.innerWidth };
      });
      assert.ok(rect.w > 100 && rect.h > 20, "fpsGroup laid out on " + vp.width);
      assert.ok(rect.right <= rect.vw + 1, "fpsGroup does not overflow viewport " + vp.width);
    }

    console.log("ok  fps selector (30 / 60 / 120 / 144 fps, preview + export)");
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
