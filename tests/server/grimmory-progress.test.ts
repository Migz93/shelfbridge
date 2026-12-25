import assert from "node:assert/strict";
import test from "node:test";
import { fetchGrimmoryProgress } from "../../src/server/sync/grimmory.js";

const latest = "2026-01-02T10:00:00Z";
const earlier = "2026-01-01T10:00:00Z";

test("Grimmory converts only current KOReader fractions to percent", async t => {
  const ko = { percentage: 0.25, lastSyncTime: latest };
  const cases = [
    { data: { readProgress: 0.25, koreaderProgress: ko }, expected: 25 },
    { data: { koreaderProgress: { ...ko, percentage: 1 } }, expected: 100 },
    { data: { readProgress: 20, koreaderProgress: { ...ko, percentage: 0 } }, expected: 0 },
    { data: { readProgress: 0.25, koreaderProgress: { ...ko, lastSyncTime: earlier } }, expected: 0.25 },
    { data: { readProgress: 0.25, koreaderProgress: { percentage: 0.25 }, lastReadTime: null }, expected: 0.25 },
    { data: { readProgress: 35, koreaderProgress: { ...ko, percentage: 35 } }, expected: 35 },
    { data: { epubProgress: { percentage: 0.4, updatedAt: latest }, koreaderProgress: { ...ko, lastSyncTime: earlier } }, expected: 0.4 }
  ];
  for (const { data, expected } of cases) {
    t.mock.method(globalThis, "fetch", async () => Response.json({ lastReadTime: latest, ...data }));
    const result = await fetchGrimmoryProgress("https://books.example.test", "test", 1);
    assert.equal(result.readProgress, expected, JSON.stringify(data));
    t.mock.restoreAll();
  }
});
