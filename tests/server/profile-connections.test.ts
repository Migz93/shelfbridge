import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const dataDir = mkdtempSync(path.join(os.tmpdir(), "shelfbridge-profile-routes-"));
process.env["DATA_DIR"] = dataDir;

const { getDb } = await import("../../src/server/db/index.js");
const { readGoodreadsSessionRevision } = await import("../../src/server/security/credentials.js");
const { goodreadsTrustedProxy } = await import("../../src/server/security/goodreads-transport.js");
const { logger } = await import("../../src/server/logger.js");
const profilesRouter = (await import("../../src/server/routes/profiles.js")).default;
const settingsRouter = (await import("../../src/server/routes/settings.js")).default;
const { seedProfile } = await import("./test-helpers.js");

const db = getDb();
test.after(async () => {
  await new Promise<void>((resolve) => {
    logger.once("finish", resolve);
    logger.end();
  });
  logger.close();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function withServer(
  run: (baseUrl: string) => Promise<void>,
  configure?: (app: ReturnType<typeof express>) => void
): Promise<void> {
  const app = express();
  app.set("listener address", "127.0.0.1");
  app.use(express.json());
  app.use("/api/profiles", profilesRouter);
  app.use("/api/settings", settingsRouter);
  configure?.(app);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("Grimmory connection tests return only the connection result", async () => {
  const profileId = seedProfile(db);
  await withServer(async (baseUrl) => {
    const profileUrl = `${baseUrl}/api/profiles/${profileId}`;
    const headers = { "Content-Type": "application/json" };
    const saved = await fetch(profileUrl, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ grimmory: { baseUrl } })
    });
    assert.equal(saved.status, 200);

    const unsaved = await fetch(`${profileUrl}/test/grimmory`, {
      method: "POST",
      headers,
      body: JSON.stringify({ baseUrl, username: "test-user", password: "test-password" })
    });
    assert.equal(unsaved.status, 400);

    for (const [username, expected] of [
      ["test-user", { ok: true, message: "Logged in as test-user" }],
      ["invalid-json", { ok: false, message: "Could not complete Grimmory login" }]
    ] as const) {
      const response = await fetch(`${baseUrl}/api/profiles/${profileId}/test/grimmory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: "test-password" })
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected);
    }
  }, (app) => {
    app.post("/api/v1/auth/login", (req, res) => {
      if (req.body.username === "invalid-json") {
        res.type("json").send('{"accessToken":"provided-by-upstream","refreshToken":"also-provided-by-upstream"');
        return;
      }
      res.json({ accessToken: "provided-by-upstream", refreshToken: "also-provided-by-upstream" });
    });
  });
});

test("saved integration credentials stay encrypted and work through connection routes", async (t) => {
  const profileId = seedProfile(db, "Integration test profile");
  const secrets = {
    grimmory: "grimmory-test-secret",
    hardcover: "hc_pat_test-secret",
    audiobookshelf: "audiobookshelf-test-secret",
    chaptarr: "chaptarr-test-secret",
    legacyHardcover: "legacy-test-token",
    unsaved: "unsaved-test-secret"
  };
  const upstream = "https://integration.example";
  const originalFetch = globalThis.fetch;
  const authByPath = new Map<string, string>();
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    const headers = new Headers(init?.headers);

    if (url.hostname === "api.hardcover.app") {
      authByPath.set(url.pathname, headers.get("authorization") ?? "");
      return Response.json({ data: { me: [{ id: 1, username: "Reader", lists: [{ id: 2, name: "Reading", slug: "reading" }] }] } });
    }

    assert.equal(url.origin, upstream);
    switch (url.pathname) {
      case "/api/v1/auth/login":
        authByPath.set(url.pathname, JSON.parse(String(init?.body)).password);
        return Response.json({ accessToken: "mock-access-token", refreshToken: "mock-refresh-token" });
      case "/api/me":
        authByPath.set(url.pathname, headers.get("authorization") ?? "");
        return Response.json({ id: "reader", username: "Reader", type: "user" });
      case "/api/v1/system/status": {
        const key = headers.get("x-api-key") ?? "";
        authByPath.set(url.pathname, key);
        return key === secrets.unsaved
          ? new Response(`Rejected key: ${key}`, { status: 401 })
          : Response.json({ appName: "Chaptarr", version: "1" });
      }
      default:
        throw new Error("Unexpected test request");
    }
  });

  await withServer(async (baseUrl) => {
    const profile = `/api/profiles/${profileId}`;
    async function request(pathname: string, method = "GET", body?: object) {
      const response = await fetch(baseUrl + pathname, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      assert.equal(response.status, 200, pathname);
      const text = await response.text();
      for (const secret of Object.values(secrets)) assert.equal(text.includes(secret), false, pathname);
      assert.equal(text.includes("sbenc:v2:"), false, pathname);
      assert.equal(text.includes("goodreads-test-secret"), false, pathname);
      return JSON.parse(text);
    }

    assert.deepEqual(await request(profile, "PATCH", {
      grimmory: { baseUrl: upstream, username: "reader", password: secrets.grimmory },
      hardcover: { apiToken: secrets.hardcover },
      audiobookshelf: { apiKey: secrets.audiobookshelf }
    }), { ok: true });
    const settings = await request("/api/settings", "PATCH", {
      audiobookshelf: { baseUrl: upstream },
      chaptarr: { baseUrl: upstream, apiKey: secrets.chaptarr },
      goodreads: { sessionCookie: "Cookie: session=goodreads-test-secret" }
    });
    assert.equal(settings.chaptarr.apiKeyConfigured, true);
    assert.deepEqual(settings.goodreads, { sessionConfigured: true });
    assert.deepEqual((await request("/api/settings")).goodreads, { sessionConfigured: true });

    const grimmory = db.prepare("SELECT password FROM grimmory_connections WHERE profile_id = ?").pluck();
    const hardcover = db.prepare("SELECT api_token FROM hardcover_connections WHERE profile_id = ?").pluck();
    const audiobookshelf = db.prepare("SELECT api_key FROM audiobookshelf_connections WHERE profile_id = ?").pluck();
    const chaptarr = db.prepare("SELECT value FROM app_settings WHERE key = 'chaptarr.apiKey'").pluck();
    const goodreads = db.prepare("SELECT value FROM app_settings WHERE key = 'goodreads.sessionCookie'").pluck();
    for (const [value, secret] of [
      [grimmory.get(profileId), secrets.grimmory],
      [hardcover.get(profileId), secrets.hardcover],
      [audiobookshelf.get(profileId), secrets.audiobookshelf],
      [chaptarr.get(), secrets.chaptarr],
      [goodreads.get(), "session=goodreads-test-secret"]
    ]) {
      assert.match(String(value), /^sbenc:v2:/);
      assert.notEqual(value, secret);
    }

    assert.equal((await request(profile)).hardcover.usesLegacyToken, false);
    assert.equal((await request(profile + "/test/grimmory", "POST", {})).ok, true);
    assert.equal(authByPath.get("/api/v1/auth/login"), secrets.grimmory);
    assert.equal((await request(profile + "/test/grimmory", "POST", { password: secrets.unsaved })).ok, true);
    assert.equal(authByPath.get("/api/v1/auth/login"), secrets.unsaved);
    assert.deepEqual(await request(profile + "/hardcover/lists"), { lists: [{ id: 2, name: "Reading", slug: "reading" }] });
    assert.equal(authByPath.get("/v1/graphql"), `Bearer ${secrets.hardcover}`);
    assert.equal((await request(profile + "/test/audiobookshelf", "POST", {})).ok, true);
    assert.equal(authByPath.get("/api/me"), `Bearer ${secrets.audiobookshelf}`);
    assert.equal((await request("/api/settings/chaptarr/test", "POST", {})).ok, true);
    assert.equal(authByPath.get("/api/v1/system/status"), secrets.chaptarr);
    assert.deepEqual(await request("/api/settings/chaptarr/test", "POST", {
      expectedBaseUrl: upstream, apiKey: secrets.unsaved
    }), { ok: false, message: "Chaptarr /api/v1/system/status → HTTP 401" });
    assert.equal(authByPath.get("/api/v1/system/status"), secrets.unsaved);

    authByPath.delete("/api/v1/system/status");
    await request("/api/settings", "PATCH", { chaptarr: { baseUrl: "https://new-integration.example" } });
    for (const [body, status] of [
      [{ apiKey: secrets.unsaved }, 400],
      [{ expectedBaseUrl: upstream, apiKey: secrets.unsaved }, 409],
      [{ expectedBaseUrl: upstream }, 409]
    ] as const) {
      const response = await fetch(baseUrl + "/api/settings/chaptarr/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      assert.equal(response.status, status);
    }
    assert.equal(authByPath.has("/api/v1/system/status"), false);

    const previous = grimmory.get(profileId);
    await request(profile, "PATCH", { displayName: "Renamed profile" });
    assert.equal(grimmory.get(profileId), previous);
    await request(profile, "PATCH", { grimmory: { password: secrets.grimmory }, hardcover: { apiToken: secrets.legacyHardcover } });
    assert.notEqual(grimmory.get(profileId), previous);
    assert.equal((await request(profile)).hardcover.usesLegacyToken, true);
    assert.equal((await request(profile + "/test/hardcover", "POST", {})).ok, true);
    assert.equal(authByPath.get("/v1/graphql"), secrets.legacyHardcover);
    await request(profile, "PATCH", {
      grimmory: { password: "" }, hardcover: { apiToken: "" }, audiobookshelf: { apiKey: "" }
    });
    assert.equal((await request("/api/settings", "PATCH", { chaptarr: { apiKey: "" } })).chaptarr.apiKeyConfigured, false);
    assert.deepEqual((await request("/api/settings", "PATCH", { goodreads: { sessionCookie: "" } })).goodreads, { sessionConfigured: false });
    assert.deepEqual([grimmory.get(profileId), hardcover.get(profileId), audiobookshelf.get(profileId), chaptarr.get(), goodreads.get()], ["", "", "", "", ""]);
  });
});

test("a Goodreads test from an old session cannot replace the reset connection status", { timeout: 10_000 }, async (t) => {
  const profileId = seedProfile(db, "Credential change during Goodreads test");
  db.prepare("INSERT INTO goodreads_connections (profile_id, goodreads_user_id, enabled) VALUES (?, '42', 1)").run(profileId);
  const originalFetch = globalThis.fetch;
  let announceRequest: () => void;
  let releaseRequest: () => void;
  const requestStarted = new Promise<void>((resolve) => { announceRequest = resolve; });
  const release = new Promise<void>((resolve) => { releaseRequest = resolve; });
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    if (new URL(input).hostname === "127.0.0.1") return originalFetch(input, init);
    assert.equal(new URL(input).hostname, "www.goodreads.com");
    const cookie = new Headers(init?.headers).get("cookie");
    if (cookie === "session=original") {
      announceRequest();
      await release;
    } else assert.equal(cookie, "session=replacement");
    return new Response(`<title>Reader's books on Goodreads (0 books)</title>
      <div id="paginatedShelfList"><a class="selectedShelf" href="/review/list/42?shelf=%23ALL%23">All (0)</a></div>`);
  });
  await withServer(async (baseUrl) => {
    const changeSession = (sessionCookie: string) => originalFetch(baseUrl + "/api/settings", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goodreads: { sessionCookie } })
    });
    const testConnection = () => originalFetch(baseUrl + `/api/profiles/${profileId}/test/goodreads`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
    });
    assert.equal((await changeSession("session=original")).status, 200);
    const pending = testConnection();
    try {
      await Promise.race([
        requestStarted,
        pending.then((response) => { throw new Error(`Goodreads test returned HTTP ${response.status} before requesting Goodreads.`); })
      ]);
      assert.equal((await changeSession("session=replacement")).status, 200);
    } finally { releaseRequest(); }
    const stale = await (await pending).json();
    assert.equal(stale.ok, false);
    assert.match(stale.message, /session changed/);
    const status = db.prepare("SELECT status FROM goodreads_connections WHERE profile_id = ?").pluck();
    assert.equal(status.get(profileId), "untested");
    assert.equal((await (await testConnection()).json()).ok, true);
    assert.equal(status.get(profileId), "connected");
  });
});

test("unreadable Hardcover and Chaptarr credentials can be replaced through their editors", async () => {
  const profileId = seedProfile(db, "Credential recovery profile");
  const damaged = "sbenc:v2:damaged";
  db.prepare("INSERT INTO hardcover_connections (profile_id, api_token, status) VALUES (?, ?, 'connected')").run(profileId, damaged);
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('chaptarr.apiKey', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(damaged);

  await withServer(async (baseUrl) => {
    const profilePath = `/api/profiles/${profileId}`;
    async function request(pathname: string, body?: object) {
      const response = await fetch(baseUrl + pathname, {
        method: body === undefined ? "GET" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      assert.equal(response.status, 200, pathname);
      const text = await response.text();
      assert.equal(text.includes("sbenc:"), false);
      assert.equal(text.includes("replacement-credential"), false);
      return JSON.parse(text);
    }

    const profile = (await request(profilePath)).hardcover;
    assert.equal(profile.status, "failed");
    assert.equal(profile.usesLegacyToken, false);
    assert.equal((await request("/api/settings")).chaptarr.apiKeyConfigured, false);
    assert.equal(db.prepare("SELECT api_token FROM hardcover_connections WHERE profile_id = ?").pluck().get(profileId), damaged);
    assert.equal(db.prepare("SELECT value FROM app_settings WHERE key = 'chaptarr.apiKey'").pluck().get(), damaged);

    await request(profilePath, { hardcover: { apiToken: "hc_pat_replacement-credential" } });
    const replaced = (await request(profilePath)).hardcover;
    assert.equal(replaced.status, "untested");
    assert.equal(replaced.usesLegacyToken, false);
    const settings = await request("/api/settings", { chaptarr: { apiKey: "replacement-credential" } });
    assert.equal(settings.chaptarr.apiKeyConfigured, true);
  });
});

test("Goodreads credentials require secure transport and each save or clear changes their revision", async () => {
  let app: ReturnType<typeof express>;
  await withServer(async (baseUrl) => {
    const patchCookie = (sessionCookie: string, forwarded?: "http" | "https") => fetch(baseUrl + "/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...(forwarded ? { "X-Forwarded-Proto": forwarded } : {}) },
      body: JSON.stringify({ goodreads: { sessionCookie } })
    });

    assert.equal((await patchCookie("")).status, 200);
    const clearedBefore = readGoodreadsSessionRevision(db);
    assert.equal((await patchCookie("session=plaintext")).status, 403);
    assert.equal((await patchCookie("session=untrusted-forwarded", "https")).status, 403);
    assert.equal(readGoodreadsSessionRevision(db), clearedBefore);

    app.set("listener address", "127.0.0.1");
    assert.equal((await patchCookie("session=untrusted-forwarded", "http")).status, 403);
    app.set("goodreads trusted proxy", goodreadsTrustedProxy("127.0.0.1"));
    assert.equal((await patchCookie("session=trusted-plaintext", "http")).status, 403);
    assert.equal((await patchCookie("session=secure", "https")).status, 200);
    const saved = readGoodreadsSessionRevision(db);
    assert.notEqual(saved, clearedBefore);
    assert.equal((await patchCookie("Cookie:", "https")).status, 400);
    assert.equal(readGoodreadsSessionRevision(db), saved);

    assert.equal((await patchCookie("")).status, 200);
    const clearedAfter = readGoodreadsSessionRevision(db);
    assert.notEqual(clearedAfter, clearedBefore);
    assert.notEqual(clearedAfter, saved);
  }, (configuredApp) => {
    app = configuredApp;
    app.set("listener address", undefined);
    app.set("trust proxy", 1);
    app.set("goodreads trusted proxy", goodreadsTrustedProxy("192.0.2.8"));
  });
});
