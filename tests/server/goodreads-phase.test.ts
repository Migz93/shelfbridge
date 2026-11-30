import assert from "node:assert/strict";
import test from "node:test";
import { syncGoodreadsEnrichment } from "../../src/server/sync/goodreads-phase.js";
import { reconcileBookIdentities } from "../../src/server/db/bookIdentity.js";
import { cacheSourceCover } from "../../src/server/sync/covers.js";
import { getUserState, upsertBookSource } from "../../src/server/sync/repository.js";
import { pruneGoodreadsUserStatesMissingFromFetch } from "../../src/server/sync/pruning.js";
import { hardcoverToGrimmoryRating, hasMeaningfulGoodreadsChange, sameNumber, sqliteNow, shouldGoodreadsOverwriteGrimmory } from "../../src/server/sync/sync-utils.js";
import { applySettingsPatch } from "../../src/server/routes/settings.js";
import { createTestDatabase } from "./test-db.js";
import { seedProfile } from "./test-helpers.js";

test("Goodreads status writes respect update times and stop if the session changes", async (t) => {
  for (const { title, updatedAt, grimmoryTime, changeSession } of [
    { title: "newer Goodreads update", updatedAt: "2025-01-02T00:00:00Z", grimmoryTime: "2025-01-01T00:00:00Z", changeSession: false },
    { title: "unknown Goodreads update time", updatedAt: null, grimmoryTime: "2025-01-01T00:00:00Z", changeSession: false },
    { title: "no Grimmory timestamp", updatedAt: null, grimmoryTime: null, changeSession: false },
    { title: "session replaced during status write", updatedAt: "2025-01-02T00:00:00Z", grimmoryTime: "2025-01-01T00:00:00Z", changeSession: true }
  ]) await t.test(title, async () => {
    const { db, cleanup } = createTestDatabase();
    try {
      const profileId = seedProfile(db);
      db.prepare("INSERT INTO goodreads_connections (profile_id, goodreads_user_id, enabled) VALUES (?, 'user', 1)").run(profileId);
      const bookId = Number(db.prepare("INSERT INTO books (title) VALUES ('Book')").run().lastInsertRowid);
      db.prepare("INSERT INTO book_sources (book_id, source_type, source_instance_id, external_id, grimmory_goodreads_id) VALUES (?, 'grimmory', ?, '10', 'gr-1')").run(bookId, profileId);
      db.prepare("INSERT INTO user_book_states (book_id, profile_id, source_type, status, rating, grimmory_last_read_time) VALUES (?, ?, 'grimmory', 'UNREAD', 4, ?)").run(bookId, profileId, grimmoryTime);
      db.prepare("INSERT INTO user_book_states (book_id, profile_id, source_type, goodreads_shelf) VALUES (?, ?, 'goodreads', 'to-read')").run(bookId, profileId);
      const writes: Array<{ id: number; status: string }> = [];
      const events: Array<{ title: string; eventType: string; decision: string }> = [];
      const ratings: number[] = [];
      await syncGoodreadsEnrichment({
        db, profileId, runId: 1,
        profile: { goodreads_enabled: 1, goodreads_user_id: "user", sync_goodreads_status_enabled: 1 },
        adapters: {
          fetchAllGoodreadsBooks: async () => [
            { goodreadsId: "gr-1", title: "Book", author: null, coverUrl: null, isbn13: null, isbn10: null, seriesName: null, seriesNumber: null, shelf: "currently-reading", rating: 3, readAt: null, updatedAt, bookLink: null },
            { goodreadsId: "gr-2", title: "Second book", author: null, coverUrl: null, isbn13: null, isbn10: null, seriesName: null, seriesNumber: null, shelf: "to-read", rating: null, readAt: null, updatedAt, bookLink: null },
          ],
          updateGrimmoryStatus: async (_base: string, _token: string, id: number, status: string) => {
            writes.push({ id, status });
            if (changeSession) applySettingsPatch(db, { goodreads: { sessionCookie: "" } });
          },
          updateGrimmoryRating: async (_base: string, _token: string, _id: number, rating: number) => { ratings.push(rating); }
        },
        counters: { written: 0, skipped: 0 }, dryRun: false, grimmoryAvailable: true, hasGrimmory: true, baseUrl: "https://grim", grimmoryToken: "token",
        recordEvent: (_db: unknown, _runId: number, _profileId: number, title: string, eventType: string, _source: string, decision: string) => {
          events.push({ title, eventType, decision });
        },
        pruneGoodreadsUserStatesMissingFromFetch, getUserState, hardcoverToGrimmoryRating,
        writeTagEnabled: false, taggedSourceGrimmoryIds: new Set(), taggedSourceTitles: new Map(), goodreadsSourceGrimmoryIds: new Set(),
        hasMeaningfulGoodreadsChange, upsertBookSource, sqliteNow, cacheSourceCover, shouldGoodreadsOverwriteGrimmory, sameNumber,
        syncGoodreadsShelvesToGrimmory: async () => false
      });
      const canWrite = Boolean(updatedAt) || grimmoryTime === null;
      assert.deepEqual(writes, canWrite ? [{ id: 10, status: "READING" }] : []);
      assert.deepEqual(ratings, canWrite && !changeSession ? [6] : []);
      const state = db.prepare("SELECT status FROM user_book_states WHERE book_id = ? AND profile_id = ? AND source_type = 'grimmory'").get(bookId, profileId) as { status: string };
      assert.equal(state.status, canWrite && !changeSession ? "READING" : "UNREAD");
      const secondBook = db.prepare("SELECT id FROM book_sources WHERE source_goodreads_book_id = 'gr-2'").get();
      assert.equal(Boolean(secondBook), !changeSession);
      assert.ok(!events.some((e) => e.eventType === "api_failure"), "phase should not have swallowed a failure");
      if (canWrite && !changeSession) assert.ok(events.some((e) => e.decision === "goodreads_latest_status"));
      if (!canWrite) assert.ok(events.some((e) => e.decision === "goodreads_update_time_unknown"));
    } finally { cleanup(); }
  });
});

test("a matched Goodreads book's updated ISBN is reconciled, merging it with the book that now shares that ISBN", async () => {
  const { db, cleanup } = createTestDatabase();
  try {
    const profileId = seedProfile(db);
    db.prepare("INSERT INTO goodreads_connections (profile_id, goodreads_user_id, enabled) VALUES (?, 'user', 1)").run(profileId);

    // Book A: already matched to Goodreads via gr-1, no ISBN yet.
    const bookA = Number(db.prepare("INSERT INTO books (title) VALUES ('Old Title')").run().lastInsertRowid);
    db.prepare(`
      INSERT INTO book_sources (book_id, source_type, source_instance_id, external_id, title, source_media_type, source_goodreads_book_id)
      VALUES (?, 'goodreads', ?, 'gr-1', 'Old Title', 'book', 'gr-1')
    `).run(bookA, profileId);

    // Book B: an unrelated existing book that happens to carry the ISBN
    // Goodreads is about to report for gr-1.
    const bookB = Number(db.prepare("INSERT INTO books (title) VALUES ('New Title')").run().lastInsertRowid);
    db.prepare(`
      INSERT INTO book_sources (book_id, source_type, source_instance_id, external_id, title, source_media_type, isbn13)
      VALUES (?, 'hardcover', 1, 'hc-1', 'New Title', 'book', '9780000000019')
    `).run(bookB);
    // Establishes book_identity_keys for both pre-existing books (a scoped
    // reconcile discovers candidates only through already-persisted keys —
    // see bookIdentity.ts's expandScopeToRows), matching what a real prior
    // sync would have already done for both.
    reconcileBookIdentities(db);

    await syncGoodreadsEnrichment({
      db, profileId, runId: 1,
      profile: { goodreads_enabled: 1, goodreads_user_id: "user", sync_goodreads_status_enabled: 0 },
      adapters: {
        fetchAllGoodreadsBooks: async () => [
          { goodreadsId: "gr-1", title: "New Title", author: null, coverUrl: null, isbn13: "9780000000019", isbn10: null, seriesName: null, seriesNumber: null, shelf: "to-read", rating: 0, readAt: null, updatedAt: null, bookLink: null }
        ],
        updateGrimmoryStatus: async () => {}
      },
      counters: { written: 0, skipped: 0 }, dryRun: false, grimmoryAvailable: false, hasGrimmory: false, baseUrl: "https://grim", grimmoryToken: null,
      recordEvent: () => {}, pruneGoodreadsUserStatesMissingFromFetch, getUserState, hardcoverToGrimmoryRating,
      writeTagEnabled: false, taggedSourceGrimmoryIds: new Set(), taggedSourceTitles: new Map(), goodreadsSourceGrimmoryIds: new Set(),
      hasMeaningfulGoodreadsChange, upsertBookSource, sqliteNow, cacheSourceCover, shouldGoodreadsOverwriteGrimmory, sameNumber,
      syncGoodreadsShelvesToGrimmory: async () => false
    });

    const books = db.prepare("SELECT id FROM books ORDER BY id").all() as { id: number }[];
    assert.equal(books.length, 1, "the matched Goodreads update's new ISBN must be reconciled, merging it with the book that shares it, not left stale");
  } finally { cleanup(); }
});

test("Goodreads enrichment does not match a stored source through an invalid ISBN", async () => {
  const { db, cleanup } = createTestDatabase();
  try {
    const profileId = seedProfile(db);
    db.prepare("INSERT INTO goodreads_connections (profile_id, goodreads_user_id, enabled) VALUES (?, 'user', 1)").run(profileId);
    const existingBookId = Number(db.prepare("INSERT INTO books (title) VALUES ('Stored title')").run().lastInsertRowid);
    db.prepare("INSERT INTO book_sources (book_id, source_type, source_instance_id, external_id, title, isbn13) VALUES (?, 'hardcover', ?, 'hc-1', 'Stored title', '9781402894629')").run(existingBookId, profileId);

    await syncGoodreadsEnrichment({
      db, profileId, runId: 1,
      profile: { goodreads_enabled: 1, goodreads_user_id: "user", sync_goodreads_status_enabled: 0 },
      adapters: {
        fetchAllGoodreadsBooks: async () => [{ goodreadsId: "gr-1", title: "Unrelated title", author: null, coverUrl: null, isbn13: "9781402894629", isbn10: null, seriesName: null, seriesNumber: null, shelf: "to-read", rating: 0, readAt: null, updatedAt: null, bookLink: null }],
        updateGrimmoryStatus: async () => {}
      },
      counters: { written: 0, skipped: 0 }, dryRun: false, grimmoryAvailable: false, hasGrimmory: false, baseUrl: "https://grim", grimmoryToken: null,
      recordEvent: () => {}, pruneGoodreadsUserStatesMissingFromFetch, getUserState, hardcoverToGrimmoryRating,
      writeTagEnabled: false, taggedSourceGrimmoryIds: new Set(), taggedSourceTitles: new Map(), goodreadsSourceGrimmoryIds: new Set(),
      hasMeaningfulGoodreadsChange, upsertBookSource, sqliteNow, cacheSourceCover, shouldGoodreadsOverwriteGrimmory, sameNumber,
      syncGoodreadsShelvesToGrimmory: async () => false
    });

    const goodreadsSource = db.prepare("SELECT book_id FROM book_sources WHERE source_type = 'goodreads' AND source_instance_id = ?").get(profileId) as { book_id: number };
    assert.notEqual(goodreadsSource.book_id, existingBookId, "an invalid ISBN must not match an unrelated stored source");
  } finally { cleanup(); }
});

test("multiple unmatched Goodreads books each become their own canonical book in one batched reconcile", async () => {
  const { db, cleanup } = createTestDatabase();
  try {
    const profileId = seedProfile(db);
    db.prepare("INSERT INTO goodreads_connections (profile_id, goodreads_user_id, enabled) VALUES (?, 'user', 1)").run(profileId);
    await syncGoodreadsEnrichment({
      db, profileId, runId: 1,
      profile: { goodreads_enabled: 1, goodreads_user_id: "user", sync_goodreads_status_enabled: 0 },
      adapters: {
        fetchAllGoodreadsBooks: async () => [
          { goodreadsId: "gr-100", title: "First Unmatched", author: null, coverUrl: null, isbn13: null, isbn10: null, seriesName: null, seriesNumber: null, shelf: "to-read", rating: 0, readAt: null, updatedAt: null, bookLink: null },
          { goodreadsId: "gr-200", title: "Second Unmatched", author: null, coverUrl: null, isbn13: null, isbn10: null, seriesName: null, seriesNumber: null, shelf: "to-read", rating: 0, readAt: null, updatedAt: null, bookLink: null }
        ],
        updateGrimmoryStatus: async () => {}
      },
      counters: { written: 0, skipped: 0 }, dryRun: false, grimmoryAvailable: false, hasGrimmory: false, baseUrl: "https://grim", grimmoryToken: null,
      recordEvent: () => {}, pruneGoodreadsUserStatesMissingFromFetch, getUserState, hardcoverToGrimmoryRating,
      writeTagEnabled: false, taggedSourceGrimmoryIds: new Set(), taggedSourceTitles: new Map(), goodreadsSourceGrimmoryIds: new Set(),
      hasMeaningfulGoodreadsChange, upsertBookSource, sqliteNow, cacheSourceCover, shouldGoodreadsOverwriteGrimmory, sameNumber,
      syncGoodreadsShelvesToGrimmory: async () => false
    });

    const states = db.prepare(`
      SELECT bs.source_goodreads_book_id as goodreadsId, ubs.book_id as bookId
      FROM book_sources bs
      JOIN user_book_states ubs ON ubs.book_id = bs.book_id AND ubs.profile_id = ? AND ubs.source_type = 'goodreads'
      WHERE bs.source_type = 'goodreads'
      ORDER BY bs.source_goodreads_book_id
    `).all(profileId) as { goodreadsId: string; bookId: number }[];

    assert.equal(states.length, 2);
    assert.notEqual(states[0]!.bookId, states[1]!.bookId, "unrelated Goodreads-only books must not be merged into the same canonical book");
  } finally { cleanup(); }
});

test("one book throwing during processing does not abort the rest of the Goodreads phase", async () => {
  const { db, cleanup } = createTestDatabase();
  try {
    const profileId = seedProfile(db);
    db.prepare("INSERT INTO goodreads_connections (profile_id, goodreads_user_id, enabled) VALUES (?, 'user', 1)").run(profileId);
    const events: Array<{ eventType: string; decision: string }> = [];
    const counters = { written: 0, skipped: 0, sourceFailures: 0 };

    // upsertBookSource throws for the first (poisoned) book's external id and
    // succeeds normally for everything else, simulating an unexpected failure
    // isolated to one book's write rather than the whole Goodreads source.
    const flakyUpsertBookSource: typeof upsertBookSource = (...args) => {
      if (args[3] === "gr-poison") throw new Error("simulated write failure");
      return upsertBookSource(...args);
    };

    await syncGoodreadsEnrichment({
      db, profileId, runId: 1,
      profile: { goodreads_enabled: 1, goodreads_user_id: "user", sync_goodreads_status_enabled: 0 },
      adapters: {
        fetchAllGoodreadsBooks: async () => [
          { goodreadsId: "gr-poison", title: "Poisoned Book", author: null, coverUrl: null, isbn13: null, isbn10: null, seriesName: null, seriesNumber: null, shelf: "to-read", rating: 0, readAt: null, updatedAt: null, bookLink: null },
          { goodreadsId: "gr-fine", title: "Fine Book", author: null, coverUrl: null, isbn13: null, isbn10: null, seriesName: null, seriesNumber: null, shelf: "to-read", rating: 0, readAt: null, updatedAt: null, bookLink: null }
        ],
        updateGrimmoryStatus: async () => {}
      },
      counters, dryRun: false, grimmoryAvailable: false, hasGrimmory: false, baseUrl: "https://grim", grimmoryToken: null,
      recordEvent: (_db: unknown, _runId: number, _profileId: number, _title: string, eventType: string, _source: string, decision: string) => {
        events.push({ eventType, decision });
      },
      pruneGoodreadsUserStatesMissingFromFetch, getUserState, hardcoverToGrimmoryRating,
      writeTagEnabled: false, taggedSourceGrimmoryIds: new Set(), taggedSourceTitles: new Map(), goodreadsSourceGrimmoryIds: new Set(),
      hasMeaningfulGoodreadsChange, upsertBookSource: flakyUpsertBookSource, sqliteNow, cacheSourceCover, shouldGoodreadsOverwriteGrimmory, sameNumber,
      syncGoodreadsShelvesToGrimmory: async () => false
    });

    const fineSource = db.prepare("SELECT book_id FROM book_sources WHERE source_goodreads_book_id = 'gr-fine'").get() as { book_id: number } | undefined;
    assert.ok(fineSource, "the book after the poisoned one must still be processed");
    assert.equal(counters.sourceFailures, 0, "a single book's failure must not be reported as a Goodreads source outage");
    assert.ok(events.some((e) => e.eventType === "api_failure" && e.decision === "book_processing_failed"), "the poisoned book's failure should still be recorded as an event");
  } finally { cleanup(); }
});

test("only a verified non-dry-run fetch prunes the selected Goodreads shelf", async () => {
  const { db, cleanup } = createTestDatabase();
  try {
    const profileId = seedProfile(db);
    db.prepare("INSERT INTO goodreads_connections (profile_id, goodreads_user_id, enabled, sync_shelf_name) VALUES (?, '42', 1, 'want-on-kindle')").run(profileId);
    const insertBook = db.prepare("INSERT INTO books (title) VALUES (?)");
    const seedSource = db.prepare("INSERT INTO book_sources (book_id, source_type, source_instance_id, external_id) VALUES (?, 'goodreads', ?, ?)");
    const seedState = db.prepare("INSERT INTO user_book_states (book_id, profile_id, source_type, goodreads_shelf) VALUES (?, ?, 'goodreads', ?)");
    for (const [id, shelf] of [["41", "want-on-kindle"], ["42", "read"]]) {
      const bookId = Number(insertBook.run(id).lastInsertRowid);
      seedSource.run(bookId, profileId, id);
      seedState.run(bookId, profileId, shelf);
    }
    const savedShelves = () => db.prepare("SELECT goodreads_shelf FROM user_book_states ORDER BY id").pluck().all();
    const run = (dryRun: boolean, complete: boolean) => syncGoodreadsEnrichment({
      db, profileId, runId: 1,
      profile: { goodreads_enabled: 1, goodreads_user_id: "42", goodreads_sync_shelf_name: "want-on-kindle" },
      adapters: {
        fetchAllGoodreadsBooks: async () => {
          if (!complete) throw new Error("Incomplete page.");
          return [];
        }
      },
      counters: { written: 0, skipped: 0, sourceFailures: 0 }, dryRun,
      grimmoryAvailable: false, hasGrimmory: false, baseUrl: "", grimmoryToken: null,
      recordEvent: () => {}, pruneGoodreadsUserStatesMissingFromFetch, getUserState, hardcoverToGrimmoryRating,
      writeTagEnabled: false, taggedSourceGrimmoryIds: new Set(), taggedSourceTitles: new Map(), goodreadsSourceGrimmoryIds: new Set(),
      hasMeaningfulGoodreadsChange, upsertBookSource, sqliteNow, cacheSourceCover, shouldGoodreadsOverwriteGrimmory, sameNumber,
      syncGoodreadsShelvesToGrimmory: async () => {}
    });

    await run(false, false);
    assert.deepEqual(savedShelves(), ["want-on-kindle", "read"]);
    await run(true, true);
    assert.deepEqual(savedShelves(), ["want-on-kindle", "read"]);
    await run(false, true);
    assert.deepEqual(savedShelves(), ["read"]);
    assert.equal(db.prepare("SELECT COUNT(*) FROM book_sources").pluck().get(), 2);
  } finally { cleanup(); }
});
