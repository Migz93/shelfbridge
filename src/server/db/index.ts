import BetterSqlite3 from "better-sqlite3";
import path from "path";
import { CHAPTARR_API_KEY, decryptCredential, encryptCredential } from "../security/credentials.js";
import { initSchema } from "./schema.js";

const DATA_DIR = process.env["DATA_DIR"] ?? "./data";
const DB_PATH = path.join(DATA_DIR, "shelfbridge.db");

let _db: BetterSqlite3.Database | null = null;

export function getDb(): BetterSqlite3.Database {
  if (!_db) {
    const db = new BetterSqlite3(DB_PATH);
    try {
      initSchema(db);
      _db = db;
    } catch (err) {
      db.close();
      throw err;
    }
  }
  return _db;
}

// ─── Settings helpers ─────────────────────────────────────────────────────────

export function getSetting(key: string, fallback: string): string {
  const db = getDb();
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | undefined;
  if (!row) return fallback;
  return key === CHAPTARR_API_KEY ? decryptCredential(db, CHAPTARR_API_KEY, "global", row.value) : row.value;
}

export function setSetting(key: string, value: string): void {
  setSettingForDb(getDb(), key, value);
}

export function setSettingForDb(db: BetterSqlite3.Database, key: string, value: string): void {
  const stored = key === CHAPTARR_API_KEY ? encryptCredential(db, CHAPTARR_API_KEY, "global", value) : value;
  db
    .prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, stored);
}
