import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Logger } from "../../src/server/logger.js";
import { JobScheduler } from "../../src/server/job-scheduler.js";
import { PendingWork } from "../../src/server/shutdown.js";

test("scheduler stops new scheduled and manual jobs and drains the active run", async () => {
  const scheduler = new JobScheduler();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let runs = 0;
  let saves = 0;
  scheduler.setPersistence({ load: () => null, save: () => { saves++; } });
  scheduler.registerRecurringJob({
    id: "job",
    intervalMs: 60_000,
    task: async () => { runs++; await pending; }
  });
  assert.equal(scheduler.runNow("job"), true);
  assert.equal(scheduler.runNow("job"), false);
  assert.equal(runs, 1);
  let drained = false;
  const stopped = scheduler.stop().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  assert.equal(scheduler.runNow("job"), false);
  scheduler.updateJob("job", { enabled: true, intervalMs: 1_000 });
  assert.equal(scheduler.getNextRunAt("job"), null);
  release();
  await stopped;
  assert.equal(saves, 1);
  assert.equal(scheduler.isRunning("job"), false);
  await scheduler.stop();
});

test("unexpected background execution rejection is reported for manual and timer triggers", async () => {
  for (const scheduled of [false, true]) {
    const scheduler = new JobScheduler();
    let report!: (message: string) => void;
    const rejected = new Promise<string>(resolve => { report = resolve; });
    scheduler.setLogger({
      debug() {}, info() {}, warn() {},
      error(message: string) { report(message); }
    } as Logger);
    scheduler.setPersistence({
      load: () => null,
      save: () => { throw new Error("storage unavailable"); }
    });
    scheduler.registerRecurringJob({
      id: "job",
      intervalMs: 5,
      enabled: scheduled,
      task: async () => {}
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!scheduled) scheduler.runNow("job");
      const deadline = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Job rejection was not reported")), 2_000);
      });
      assert.equal(await Promise.race([rejected, deadline]), "Job execution rejected");
    } finally {
      clearTimeout(timeout);
      await scheduler.stop();
    }
  }
});

test("pending work drains tasks that spawn follow-up work and handle rejections", async () => {
  const work = new PendingWork();
  let release!: () => void;
  let releaseFollowUp!: () => void;
  const start = new Promise<void>(resolve => { release = resolve; });
  const followUp = new Promise<void>(resolve => { releaseFollowUp = resolve; });
  void work.track(start.then(() => { void work.track(followUp); }));
  const failed = work.track(Promise.reject(new Error("expected")));
  await assert.rejects(failed, /expected/);
  let drained = false;
  const drain = work.drain().then(() => { drained = true; });
  release();
  await start;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  releaseFollowUp();
  await drain;
  assert.equal(drained, true);
});

test("a rejected parallel operation remains fail-fast but shutdown drains surviving siblings", async () => {
  const work = new PendingWork();
  let release!: () => void;
  const remaining = new Promise<void>(resolve => { release = resolve; });
  await assert.rejects(work.all([Promise.reject(new Error("failed")), remaining]), /failed/);
  let drained = false;
  const drain = work.drain().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  release();
  await drain;
  assert.equal(drained, true);
});

test("signals drain active work, close resources once, and time out with a nonzero exit", async () => {
  for (const blocked of [false, true]) {
    const script = `
      import { createServer } from "node:http";
      import { registerShutdown } from "./src/server/shutdown.ts";
      const server = createServer((_req, res) => res.end("ok"));
      let release;
      const drained = new Promise(resolve => { release = resolve; });
      server.listen(0, () => {
        registerShutdown({
          server,
          timeoutMs: ${blocked ? 150 : 3000},
          stop: async () => {
            console.log("draining");
            await ${blocked ? "new Promise(() => {})" : "drained"};
          },
          close: async () => { console.log("closed"); }
        });
        // The success case begins with SIGINT and drains only on the repeated SIGTERM.
        process.on("SIGTERM", () => release());
        console.log("ready");
      });
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    const closed = once(child, "close");
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { errors += chunk; });
    let sent = false;
    let repeated = false;
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (!sent && output.includes("ready")) {
        sent = true;
        child.kill(blocked ? "SIGTERM" : "SIGINT");
      }
      if (!repeated && output.includes("draining")) {
        repeated = true;
        child.kill("SIGTERM");
      }
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      const [code, signal] = await closed;
      assert.equal(signal, null, output + errors);
      assert.equal(code, blocked ? 1 : 0, output + errors);
      assert.equal(output.match(/draining/g)?.length, 1);
      assert.equal(output.includes("closed"), !blocked);
      if (blocked) assert.match(errors, /Shutdown deadline exceeded/);
    } finally {
      clearTimeout(timeout);
    }
  }
});

test("shutdown closes a keep-alive connection as soon as its active response finishes", async () => {
  const script = `
    import { createServer } from "node:http";
    import { registerShutdown } from "./src/server/shutdown.ts";
    let completeResponse;
    const server = createServer((_req, res) => {
      completeResponse = () => res.end("ok");
      console.log("active");
    });
    server.keepAliveTimeout = 10_000;
    server.listen(0, "127.0.0.1", () => {
      registerShutdown({
        server,
        timeoutMs: 2_000,
        stop: async () => {},
        close: async () => { console.log("closed"); }
      });
      // Register after the shutdown handler so the response is active when close() begins.
      process.on("SIGTERM", () => completeResponse());
      console.log("ready:" + server.address().port);
    });
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  const closed = once(child, "close");
  let output = "";
  let errors = "";
  let response: Promise<string> | undefined;
  let sent = false;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { errors += chunk; });
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
    const port = output.match(/ready:(\d+)\r?\n/)?.[1];
    if (port && !response) {
      response = fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(5000) }).then(res => res.text());
      // Keep failures observed even if the process exits before the fetch does.
      void response.catch(() => {});
    }
    if (!sent && output.includes("active")) {
      sent = true;
      child.kill("SIGTERM");
    }
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [code, signal] = await closed;
    assert.equal(signal, null, output + errors);
    assert.equal(code, 0, output + errors);
    assert.equal(await response, "ok");
    assert.match(output, /closed/);
  } finally {
    clearTimeout(timeout);
  }
});


test("ShelfBridge drains queued cover work and prevents new browser sign-ins during shutdown", async () => {
  const { runtimeWork } = await import("../../src/server/runtime-work.js");
  const { enqueueImageCacheTask } = await import("../../src/server/image-cache.js");
  const { shutdownGoodreadsBrowser, startGoodreadsSignIn } = await import("../../src/server/sync/goodreads-browser.js");
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  let completed = 0;
  for (let key = 0; key < 6; key++) {
    assert.equal(enqueueImageCacheTask(`shutdown-test-${key}`, async () => {
      started++;
      await pending;
      completed++;
    }), true);
  }
  assert.equal(started, 4);
  let drained = false;
  const drain = runtimeWork.drain().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  release();
  await drain;
  assert.equal(completed, 6);
  await shutdownGoodreadsBrowser();
  await shutdownGoodreadsBrowser();
  await assert.rejects(startGoodreadsSignIn("test-owner", "test-revision"), { status: 503 });
});


test("discarded stalled Grimmory responses and unused outbound bodies do not delay shutdown", async () => {
  for (const status of [503, 302]) {
    const fixture = mkdtempSync(path.join(tmpdir(), "shelfbridge-shutdown-"));
    let discarded = false;
    let ready = false;
    let child: ReturnType<typeof spawn> | undefined;
    let sent = false;
    const signalWhenReady = () => {
      if (!sent && discarded && ready && child) {
        sent = true;
        child.kill("SIGTERM");
      }
    };
    const upstream = createServer((req, res) => {
      if (req.url === "/abandoned") {
        res.writeHead(200, { "Content-Type": "text/plain" });
      } else {
        res.once("close", () => { discarded = true; signalWhenReady(); });
        res.writeHead(status, {
          "Content-Type": "text/plain",
          ...(status === 302 ? { Location: "http://[" } : {})
        });
      }
      res.write("unavailable");
      // Deliberately never end the body.
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    assert.ok(address && typeof address !== "string");
    const script = `
      import { createServer } from "node:http";
      import { fetchGrimmoryCoverBuffer } from "./src/server/sync/covers.ts";
      import { closeOutboundDispatchers } from "./src/server/security/outbound.ts";
      import { runtimeWork } from "./src/server/runtime-work.ts";
      import { logger } from "./src/server/logger.ts";
      import { registerShutdown } from "./src/server/shutdown.ts";
      const server = createServer((_req, res) => res.end("ok"));
      server.listen(0, async () => {
        registerShutdown({
          server,
          timeoutMs: 2_000,
          stop: () => runtimeWork.drain(),
          close: async () => {
            await closeOutboundDispatchers();
            await new Promise(resolve => { logger.once("finish", resolve); logger.end(); });
          }
        });
        const result = await fetchGrimmoryCoverBuffer("http://127.0.0.1:${address.port}", "fixture", 1);
        if (result !== null) throw new Error("unexpected cover");
        // Represent a response an integration did not consume. Closing outbound
        // dispatchers after tracked work drains must release this connection too.
        await fetch("http://127.0.0.1:${address.port}/abandoned");
        console.log("ready-to-shutdown");
      });
    `;
    const processUnderTest = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, DATA_DIR: fixture },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child = processUnderTest;
    const closed = once(processUnderTest, "close");
    let output = "";
    let errors = "";
    processUnderTest.stdout.setEncoding("utf8");
    processUnderTest.stderr.setEncoding("utf8");
    processUnderTest.stderr.on("data", (chunk: string) => { errors += chunk; });
    processUnderTest.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("ready-to-shutdown")) {
        ready = true;
        signalWhenReady();
      }
    });
    const timeout = setTimeout(() => processUnderTest.kill("SIGKILL"), 10_000);
    try {
      const [code, signal] = await closed;
      assert.equal(signal, null, output + errors);
      assert.equal(code, 0, output + errors);
      assert.equal(discarded, true);
      assert.match(output, /Shutdown complete/);
    } finally {
      clearTimeout(timeout);
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      rmSync(fixture, { recursive: true, force: true });
    }
  }
});
