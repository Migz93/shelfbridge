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
const { logger } = await import("../../src/server/logger.js");
const profilesRouter = (await import("../../src/server/routes/profiles.js")).default;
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

test("Grimmory connection tests return only the connection result", async () => {
  const profileId = seedProfile(db);
  const app = express();
  app.use(express.json());
  app.use("/api/profiles", profilesRouter);
  app.post("/api/v1/auth/login", (req, res) => {
    if (req.body.username === "invalid-json") {
      res.type("json").send('{"accessToken":"provided-by-upstream","refreshToken":"also-provided-by-upstream"');
      return;
    }
    res.json({ accessToken: "provided-by-upstream", refreshToken: "also-provided-by-upstream" });
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const [username, expected] of [
      ["test-user", { ok: true, message: "Logged in as test-user" }],
      ["invalid-json", { ok: false, message: "Could not complete Grimmory login" }]
    ] as const) {
      const response = await fetch(`${baseUrl}/api/profiles/${profileId}/test/grimmory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl, username, password: "test-password" })
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
