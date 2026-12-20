import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";

export const CHAPTARR_API_KEY = "chaptarr.apiKey";
export const GOODREADS_SESSION_COOKIE = "goodreads.sessionCookie";
export const GOODREADS_SESSION_REVISION = "goodreads.sessionRevision";

export function readGoodreadsSessionRevision(db: Database.Database): string {
  return db.prepare("SELECT value FROM app_settings WHERE key = ?").pluck().get(GOODREADS_SESSION_REVISION) as string | undefined ?? "";
}

export function isGlobalCredential(key: string): key is typeof CHAPTARR_API_KEY | typeof GOODREADS_SESSION_COOKIE {
  return key === CHAPTARR_API_KEY || key === GOODREADS_SESSION_COOKIE;
}
const PREFIX = "sbenc:v2:";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

type CredentialField =
  | "grimmory.password"
  | "grimmory.refreshToken"
  | "hardcover.apiToken"
  | "audiobookshelf.apiKey"
  | typeof CHAPTARR_API_KEY
  | typeof GOODREADS_SESSION_COOKIE;
type CredentialOwner = number | "global";

export class CredentialStorageError extends Error {}

export function createCredentialKey(db: Database.Database): void {
  db.exec(`
    CREATE TABLE integration_credential_key (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      key_material BLOB NOT NULL CHECK (typeof(key_material) = 'blob' AND length(key_material) = ${KEY_BYTES})
    )
  `);
  db.prepare("INSERT INTO integration_credential_key (id, key_material) VALUES (1, ?)").run(randomBytes(KEY_BYTES));
}

export function readCredentialKey(db: Database.Database): Buffer {
  // Check the schema first so a missing table reports the same recovery
  // instructions as a missing row.
  const keyTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'integration_credential_key'").get();
  const row = keyTable
    ? db.prepare("SELECT key_material FROM integration_credential_key WHERE id = 1").get() as { key_material: unknown } | undefined
    : undefined;
  const key = row?.key_material;
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new CredentialStorageError("The integration credential key is missing or invalid. Restore a complete database backup.");
  }
  return key;
}

function authenticatedContext(field: CredentialField, owner: CredentialOwner): Buffer {
  return Buffer.from(JSON.stringify([PREFIX, field, owner]), "utf8");
}

export function encryptCredential(
  db: Database.Database, field: CredentialField, owner: CredentialOwner, plaintext: string
): string {
  if (plaintext === "") return "";
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", readCredentialKey(db), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(authenticatedContext(field, owner));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function decryptCredential(
  db: Database.Database, field: CredentialField, owner: CredentialOwner, stored: string
): string {
  if (stored === "") return "";
  const key = readCredentialKey(db);
  const error = new CredentialStorageError("A stored integration credential could not be decrypted. Restore a complete database backup or replace the credential.");
  if (typeof stored !== "string" || !stored.startsWith(PREFIX)) throw error;
  const encoded = stored.slice(PREFIX.length);
  const payload = Buffer.from(encoded, "base64url");
  const ciphertextOffset = NONCE_BYTES + TAG_BYTES;
  if (payload.length <= ciphertextOffset || payload.toString("base64url") !== encoded) throw error;

  try {
    const nonce = payload.subarray(0, NONCE_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(authenticatedContext(field, owner));
    decipher.setAuthTag(payload.subarray(NONCE_BYTES, ciphertextOffset));
    return Buffer.concat([decipher.update(payload.subarray(ciphertextOffset)), decipher.final()]).toString("utf8");
  } catch {
    throw error;
  }
}
