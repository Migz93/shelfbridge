import { CredentialStorageError, decryptCredential } from "../security/credentials.js";
import { getDb, getSetting } from "../db/index.js";
import { reconcileBookIdentities } from "../db/bookIdentity.js";
import { logger } from "../logger.js";
import { buildGrimmoryIndex } from "./matcher.js";
import { enqueueImageCacheTask } from "../image-cache.js";
import { defaultAdapters, type SyncAdapters } from "./adapters.js";
import { computeSyncDecision, type ConflictStrategy } from "./conflict-policy.js";
import {
  cleanupAfterSourceRemoval,
  pruneGoodreadsUserStatesMissingFromFetch,
  pruneGrimmorySourcesMissingFromFetch,
  pruneGrimmoryUserStatesMissingFromFetch,
  pruneHardcoverSourcesMissingFromFetch,
  pruneHardcoverUserStatesMissingFromFetch,
  pruneOrphanedHardcoverUserStates,
  pruneOrphanedHardcoverUserStatesForBooks
} from "./pruning.js";
import { cacheGrimmoryCover, cacheSourceCover, refreshStaleGrimmoryCovers } from "./covers.js";
import { syncGoodreadsShelvesToGrimmory, syncListsToShelves } from "./shelves.js";
import { normalizeTitle, normalizeSeriesNumber } from "./normalization.js";
import {
  getUserState,
  localGrimmoryBookForBookId,
  upsertBookSource
} from "./repository.js";
import { syncAudiobookshelfLibrary } from "./audiobookshelf-phase.js";
import { syncAudiobookshelfProgress } from "./audiobookshelf-progress.js";
import { syncHardcoverState } from "./hardcover-phase.js";
import { syncGrimmoryState } from "./grimmory-state.js";
import { syncGoodreadsEnrichment } from "./goodreads-phase.js";
import { fetchSourceSnapshots } from "./source-snapshots.js";
import { persistGrimmorySources } from "./grimmory-sources.js";
import { persistHardcoverSources } from "./hardcover-sources.js";
import { cleanupLegacyHardcoverSources } from "./hardcover-legacy-cleanup.js";
import { applySourceTags } from "./source-tags.js";
import { recordSyncEvent } from "./events.js";
import { getActiveSyncStatus, trackActiveSyncRun, untrackActiveSyncRun, runExclusiveOfSyncs } from "./sync-queue.js";

import * as syncUtils from "./sync-utils.js";

// Compatibility exports while callers migrate to the focused modules.
export { defaultAdapters, computeSyncDecision };
export { normalizeTitle, normalizeSeriesNumber };
export const newerSource = syncUtils.newerSource;
export const shouldGoodreadsOverwriteGrimmory = syncUtils.shouldGoodreadsOverwriteGrimmory;
export { refreshStaleGrimmoryCovers };
export type { SyncAdapters, ConflictStrategy };
export {
  pruneGoodreadsUserStatesMissingFromFetch,
  pruneGrimmorySourcesMissingFromFetch,
  pruneGrimmoryUserStatesMissingFromFetch,
  pruneHardcoverSourcesMissingFromFetch,
  pruneHardcoverUserStatesMissingFromFetch
};

interface SyncCounters {
  written: number;
  skipped: number;
  superseded: number;
  sourceFailures: number;
}

const { sameNumber, positiveRating, grimmoryToHardcoverRating, hardcoverToGrimmoryRating, hasMeaningfulHcChange, hasMeaningfulGrChange, hasMeaningfulGoodreadsChange, hardcoverDate, hardcoverPages, firstHardcoverSeries, latestHardcoverRead, cleanupDuplicateBlankHardcoverReads, meaningfulProgress, audiobookRuntimeForBook, hardcoverProgressPercent, effectiveAbsCurrentTimeSeconds, persistResolvedHardcoverAudioEdition, progressPagesFromPercent, todayDate, sqliteNow, sourceTagName, hardcoverFieldsFromGrimmory, normalizeEditionFormat, inferHardcoverMediaType, hasGrimmoryUserActivity, clampPercent } = syncUtils;

export { getActiveSyncStatus, runExclusiveOfSyncs };

// runSyncImpl catches everything inside its own try block and records the
// failure on the sync_runs row rather than rejecting — but an error can still
// escape from outside that try (getDb(), called before the try starts).
// Callers rely on runSync never rejecting — routes/sync.ts awaits it in a
// fire-and-forget loop with nothing to catch a rejection, which would
// otherwise surface as an unhandled promise rejection and abort every
// profile still queued behind it. The .catch() is chained onto runSyncImpl's
// own promise, inside the task passed to runExclusiveOfSyncs, rather than
// making this function async and awaiting — that would add extra microtask
// hops after runExclusiveOfSyncs settles, breaking the queue's synchronous,
// call-time ordering other callers (e.g. the full-reconcile job) depend on.
export function runSync(profileId: number, runId: number, dryRun: boolean): Promise<void> {
  trackActiveSyncRun(runId, profileId);
  return runExclusiveOfSyncs(() =>
    runSyncImpl(profileId, runId, dryRun).catch((err) => {
      logger.error("Sync failed outside its own error handling", {
        profileId, runId, error: err instanceof Error ? err.message : String(err)
      });
    }).finally(() => {
      untrackActiveSyncRun(runId);
    })
  );
}

export async function runSyncImpl(
  profileId: number,
  runId: number,
  dryRun: boolean,
  adapters: SyncAdapters = defaultAdapters
): Promise<void> {
  const db = getDb();

  try {
    logger.info("Sync started", { profileId, runId, dryRun });

    const profile = db.prepare(`
      SELECT p.*, g.id AS grimmory_connection_id, g.username, g.password, g.base_url as grimmory_base_url,
             h.api_token as hardcover_token,
             h.sync_list_id as hardcover_sync_list_id,
             h.sync_list_name as hardcover_sync_list_name,
             h.target_shelf_name as hardcover_target_shelf_name,
             h.owned_import_enabled as hardcover_owned_import_enabled,
             gr.goodreads_user_id, gr.enabled as goodreads_enabled,
             gr.sync_shelf_name as goodreads_sync_shelf_name,
             gr.target_shelf_name as goodreads_target_shelf_name,
             ss.sync_status_enabled, ss.sync_progress_enabled,
             ss.sync_shelves_enabled, ss.sync_goodreads_enabled,
             ss.sync_goodreads_status_enabled, ss.sync_goodreads_shelves_enabled,
             ss.sync_write_tag_enabled,
             ss.conflict_strategy,
             abs_conn.api_key as abs_api_key
      FROM profiles p
      LEFT JOIN grimmory_connections g ON g.profile_id = p.id
      LEFT JOIN hardcover_connections h ON h.profile_id = p.id
      LEFT JOIN goodreads_connections gr ON gr.profile_id = p.id
      LEFT JOIN sync_settings ss ON ss.profile_id = p.id
      LEFT JOIN audiobookshelf_connections abs_conn ON abs_conn.profile_id = p.id
      WHERE p.id = ?
    `).get(profileId) as Record<string, unknown> | undefined;

    if (!profile) throw new Error(`Profile ${profileId} not found`);

    const counters: SyncCounters = { written: 0, skipped: 0, superseded: 0, sourceFailures: 0 };
    const recordEvent = recordSyncEvent;
    const readOptionalCredential = (source: "Grimmory" | "Audiobookshelf", read: () => string): string => {
      try {
        return read();
      } catch (err) {
        if (!(err instanceof CredentialStorageError)) throw err;
        counters.sourceFailures++;
        const direction = source.toLowerCase();
        logger.warn(`${source} unavailable; preserving existing data for this sync run`, { profileId, runId, error: err.message });
        recordEvent(db, runId, profileId, source, "credential_failure", direction, "source_unavailable", {
          source: direction, message: err.message
        });
        return "";
      }
    };

    const baseUrl = (profile["grimmory_base_url"] as string | null) || getSetting("grimmory.baseUrl", "");
    const username = profile["username"] as string | null;
    const storedPassword = (profile["password"] as string | null) ?? "";
    const hasGrimmoryCredentials = Boolean(baseUrl && username && storedPassword);
    const password = hasGrimmoryCredentials
      ? readOptionalCredential("Grimmory", () => decryptCredential(db, "grimmory.password", profileId, storedPassword))
      : "";
    const hardcoverToken = decryptCredential(db, "hardcover.apiToken", profileId, (profile["hardcover_token"] as string | null) ?? "");
    const conflictStrategy = (profile["conflict_strategy"] as ConflictStrategy | null)
      ?? (getSetting("sync.conflictStrategy", "latest_wins") as ConflictStrategy);
    const writeTagEnabled = !!(profile["sync_write_tag_enabled"] as number | null);
    const ownedImportEnabled = !!(profile["hardcover_owned_import_enabled"] as number | null);
    const writeTagName = sourceTagName(username, profile["display_name"] as string | null);

    const hasGrimmory = Boolean(password);
    const hasGrimmoryConnection = profile["grimmory_connection_id"] !== null;
    const hasHardcover = !!hardcoverToken;

    const absBaseUrl = getSetting("audiobookshelf.baseUrl", "");
    const absApiKey = absBaseUrl
      ? readOptionalCredential("Audiobookshelf", () => decryptCredential(db, "audiobookshelf.apiKey", profileId, (profile["abs_api_key"] as string | null) ?? ""))
      : "";
    const hasAbs = !!(absBaseUrl && absApiKey);

    const { hcBooks, hcEditions, hcLists, hardcoverSnapshotStatus, grimmoryBooks, grimmoryAvailable, grimmorySnapshotStatus, grimmoryToken, absOwnedBookIds, sharedHardcoverOwnership, grimmoryProgressById } = await fetchSourceSnapshots({
      db, profileId, runId, profile, adapters, counters, recordEvent,
      hasHardcover, hardcoverToken, baseUrl, username, password, hasGrimmory
    });
    // Tracks every book_sources row upserted by the two persist calls below, so
    // Phase D's reconcile can be scoped to just what this profile's sync touched
    // instead of the whole catalog. upsertBookSource is injected as plain context
    // data by both persist* functions (see grimmory-sources.ts/hardcover-sources.ts),
    // so wrapping it here needs no changes to either. Must forward every
    // parameter, including bucket — dropping it would silently collapse
    // hardcover-sources.ts's 'owned' bucket writes onto the 'primary' row.
    const phaseDTouchedSourceIds = new Set<number>();
    const trackingUpsertBookSource: typeof upsertBookSource = (db, sourceType, instanceId, externalId, fields, bucket) => {
      const id = upsertBookSource(db, sourceType, instanceId, externalId, fields, bucket);
      phaseDTouchedSourceIds.add(id);
      return id;
    };

    await persistGrimmorySources({ db, profileId, grimmoryAvailable, grimmoryBooks, upsertBookSource: trackingUpsertBookSource, enqueueImageCacheTask, cacheSourceCover, sqliteNow, grimmoryToken, cacheGrimmoryCover, baseUrl });

    const hardcoverSourcesResult = await persistHardcoverSources({ db, profileId, hcBooks, hcEditions, hcLists, ownedImportEnabled, upsertBookSource: trackingUpsertBookSource, cacheSourceCover, sqliteNow,
      hasHardcover, hasGrimmoryConnection, grimmoryAvailable, sharedHardcoverOwnership,
      inferHardcoverMediaType, firstHardcoverSeries, normalizeEditionFormat, enqueueImageCacheTask,
      pruneHardcoverUserStatesMissingFromFetch, pruneHardcoverSourcesMissingFromFetch, hardcoverSnapshotStatus });

    // ── Phase D: Reconcile identities ────────────────────────────────────────
    // Cleaned up before reconciling, not just in the once-daily full-reconcile
    // job: a legacy instance-less row left in place can still be sitting on a
    // book's id when this sync's freshly-resolved live row needs to merge into
    // its canonical book, and reconciliation will (correctly, conservatively)
    // refuse to touch a book id it doesn't know is safe to reclaim — stranding
    // the real merge instead of completing it. Running the cleanup right here,
    // before every sync's own reconcile, means that stale row is never present
    // to cause the conflict in the first place.
    if (hasHardcover) {
      // Same reasoning as the legacy-row cleanup right below: a book left with
      // a removed 'owned' row and no other surviving source needs the same
      // immediate reconcile-or-remove treatment, not just whatever the next
      // daily full reconcile happens to notice.
      if (hardcoverSourcesResult.deletedSecondarySourceIds.length > 0) {
        // Must run before cleanupAfterSourceRemoval: a book whose only
        // book_sources row was just deleted this run (an 'owned'/'shared' row
        // no longer justified) can still be carrying a stale local-only
        // Hardcover state from a previous run. deleteOrphanedBooks (inside
        // cleanupAfterSourceRemoval) only removes a book once it has BOTH
        // zero sources and zero user states — without pruning that state
        // first, the now-sourceless book survives as a permanent ghost
        // canonical, since nothing re-checks it once the later, post-reconcile
        // prune finally clears the stale state.
        //
        // Scoped to affectedBookIds specifically, NOT the profile-wide
        // pruneOrphanedHardcoverUserStates below — a blanket sweep this early
        // would also delete state still stranded on a legacy
        // (source_instance_id IS NULL) Hardcover row, before
        // cleanupLegacyHardcoverSources gets its own chance, right below, to
        // migrate that state onto a live counterpart instead of losing it.
        pruneOrphanedHardcoverUserStatesForBooks(db, profileId, hardcoverSourcesResult.affectedBookIds);
        cleanupAfterSourceRemoval(db, hardcoverSourcesResult.affectedBookIds, hardcoverSourcesResult.deletedSecondarySourceIds);
      }

      const legacyCleanup = cleanupLegacyHardcoverSources(db);
      if (legacyCleanup.deleted > 0) {
        // A deleted legacy row's book can end up with zero remaining sources —
        // the scoped reconcile below only knows about phaseDTouchedSourceIds, so
        // without this it wouldn't notice that book exists until the next daily
        // full reconcile. cleanupAfterSourceRemoval both deletes it if it's now
        // truly orphaned (no sources, no user state) and reconciles it if it
        // instead has surviving sibling sources (e.g. a Chaptarr row) that now
        // need their identity recomputed.
        cleanupAfterSourceRemoval(db, legacyCleanup.affectedBookIds, legacyCleanup.deletedSourceIds);
      }
    }

    // Now that both Grimmory and HC sources are written, reconcile so every
    // book_sources row gets a book_id. This is what links HC sources to
    // Grimmory sources for the HC sync loop below.
    reconcileBookIdentities(db, { sourceIds: Array.from(phaseDTouchedSourceIds) });
    if (hasHardcover) pruneOrphanedHardcoverUserStates(db, profileId);

    // ── Phase E: Build Grimmory in-memory match index (for HC loop) ─────────
    const grimmoryIndex = buildGrimmoryIndex(grimmoryBooks);
    const matchedGrimmoryIds = new Set<number>();
    const taggedSourceGrimmoryIds = new Set<number>();
    const hardcoverSourceGrimmoryIds = new Set<number>();
    const goodreadsSourceGrimmoryIds = new Set<number>();
    const taggedSourceTitles = new Map<number, string>();

    await syncHardcoverState({
      db, profileId, runId, dryRun, adapters, counters, hcBooks, hcEditions,
      grimmoryBooks, grimmoryAvailable, hasGrimmoryCredentials, baseUrl, grimmoryToken,
      hardcoverToken, profile, recordEvent, getUserState, localGrimmoryBookForBookId,
      cacheSourceCover, cacheGrimmoryCover, computeSyncDecision, cleanupDuplicateBlankHardcoverReads,
      hasMeaningfulHcChange, hasMeaningfulGrChange, sameNumber, grimmoryToHardcoverRating,
      hardcoverToGrimmoryRating, hardcoverFieldsFromGrimmory, progressPagesFromPercent,
      latestHardcoverRead, hardcoverPages,
      persistResolvedHardcoverAudioEdition, todayDate, sqliteNow
      , conflictStrategy, grimmoryIndex, matchedGrimmoryIds, writeTagEnabled,
      taggedSourceGrimmoryIds, taggedSourceTitles, hardcoverSourceGrimmoryIds,
      audiobookRuntimeForBook, hardcoverProgressPercent, absOwnedBookIds,
      positiveRating, newerSource, meaningfulProgress, hardcoverDate,
      sharedHardcoverOwnership
    });

    await syncGrimmoryState({
      db, profileId, runId, grimmoryBooks, grimmoryAvailable, counters, recordEvent,
      getUserState, hasMeaningfulGrChange, dryRun, hasGrimmoryUserActivity,
      matchedGrimmoryIds, hardcoverFieldsFromGrimmory, grimmoryToHardcoverRating,
      sharedHardcoverOwnership, hasHardcover,
      profile, adapters, hardcoverToken, pruneGrimmoryUserStatesMissingFromFetch,
      pruneGrimmorySourcesMissingFromFetch, grimmorySnapshotStatus
    });

    const grimmoryShelvesCleared = await syncGoodreadsEnrichment({
      db, profileId, runId, profile, adapters, counters, dryRun, grimmoryAvailable,
      hasGrimmory: hasGrimmoryCredentials, baseUrl, grimmoryToken, recordEvent,
      pruneGoodreadsUserStatesMissingFromFetch, getUserState, hardcoverToGrimmoryRating, writeTagEnabled, taggedSourceGrimmoryIds, taggedSourceTitles,
      goodreadsSourceGrimmoryIds, hasMeaningfulGoodreadsChange, upsertBookSource, sqliteNow, cacheSourceCover,
      shouldGoodreadsOverwriteGrimmory, sameNumber, syncGoodreadsShelvesToGrimmory });

    await applySourceTags({ db, profileId, grimmoryAvailable, grimmoryBooks, taggedSourceGrimmoryIds, taggedSourceTitles, writeTagEnabled, hasGrimmory, grimmoryToken, writeTagName, dryRun, recordEvent, counters, adapters, baseUrl, runId, profile, hardcoverSourceGrimmoryIds, goodreadsSourceGrimmoryIds });

    // ── Phase J: Hardcover list → Grimmory shelf sync ────────────────────────
    if (hasHardcover && grimmoryAvailable && hasGrimmory && grimmoryToken) {
      await syncListsToShelves(db, profileId, baseUrl, grimmoryToken, hcLists, hardcoverToken, dryRun, !grimmoryShelvesCleared, adapters);
    }

    // ── Phase K: Chaptarr status pass ───────────────────────────────────────
    const chaptarrTouchedSourceIds = await adapters.syncChaptarrStatus(profileId);

    // ── Phase M: Audiobookshelf library sync ─────────────────────────────────
    await syncAudiobookshelfLibrary({
      db, profileId, runId, hasAbs, absBaseUrl, absApiKey, adapters, counters, recordEvent
    });

    const resolvedAudioEditionSourceIds = await syncAudiobookshelfProgress({
      db, profileId, runId, hasAbs, hasHardcover, grimmoryAvailable, adapters,
      absBaseUrl, absApiKey, profile, baseUrl, grimmoryToken, hardcoverToken,
      dryRun, counters, grimmoryBooks, grimmoryProgressById, hcBooks, recordEvent, getUserState, localGrimmoryBookForBookId,
      sameNumber, meaningfulProgress, effectiveAbsCurrentTimeSeconds,
      audiobookRuntimeForBook, hardcoverProgressPercent, progressPagesFromPercent,
      persistResolvedHardcoverAudioEdition, latestHardcoverRead, clampPercent,
      sharedHardcoverOwnership, hardcoverPages, todayDate
    });

    // ── Phase L: Reconcile Chaptarr writes and resolved audio editions ───────
    // Two things after Phase D can change a book_sources row's identity-format
    // bucket without going through a scoped reconcile of their own: Chaptarr's
    // own matching resolves a book_id directly but still needs union-find's
    // stronger conflict/file-path-bridge checks, and Phase N's
    // persistResolvedHardcoverAudioEdition flips an existing Hardcover row's
    // source_media_type to 'audiobook', which can change that row's identity
    // keys and the book's canonical media_type. (Phase M's Audiobookshelf
    // library sync reconciles its own scope internally.)
    const phaseLTouchedSourceIds = [...chaptarrTouchedSourceIds, ...resolvedAudioEditionSourceIds];
    if (phaseLTouchedSourceIds.length > 0) {
      reconcileBookIdentities(db, { sourceIds: phaseLTouchedSourceIds });
    }

    const summary = dryRun
      ? `Dry run: ${counters.written} would write, ${counters.skipped} skipped${counters.sourceFailures ? `, ${counters.sourceFailures} source unavailable` : ""}, ${grimmoryBooks.length ? `matched against ${grimmoryBooks.length} Grimmory books` : "no Grimmory connection"}`
      : `${counters.written} written, ${counters.skipped} skipped${counters.sourceFailures ? `, ${counters.sourceFailures} source unavailable` : ""}`;

    db.prepare(`
      UPDATE sync_runs
      SET status = 'success', finished_at = datetime('now'), summary = ?,
          changes_written = ?, changes_skipped = ?, changes_superseded = ?
      WHERE id = ?
    `).run(summary, counters.written, counters.skipped, counters.superseded, runId);

    logger.info("Sync completed", { profileId, runId, dryRun, ...counters, hcBooks: hcBooks.length, grBooks: grimmoryBooks.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("Sync failed", { profileId, runId, error: message });
    recordSyncEvent(db, runId, profileId, "Sync", "api_failure", null, "source_unavailable", { error: message });
    db.prepare(`
      UPDATE sync_runs
      SET status = 'error', finished_at = datetime('now'),
          summary = 'Sync failed', error = ?
      WHERE id = ?
    `).run(message, runId);
  }
}

// ── Shelf sync helpers ────────────────────────────────────────────────────────
