// SERVER-ONLY: best-effort log of deleted cases for the alerts feed, kept in one private
// Vercel Blob JSON file. A failure here must never fail the delete itself, so `record`
// never throws (it returns false) and `list` falls back to [].
// Privacy: entries hold the last 4 HN characters only (build them with toHn4), never a full HN.
import {
  appendDeletion,
  parseDeletionLog,
  serializeDeletionLog,
  type DeletionEntry,
} from "./activity";
import { patientDisplayName } from "./privacy";
import { BlobPreconditionFailedError } from "@vercel/blob";
import { blobJsonStorage, describeStoreError } from "./user-store";

export const DELETION_LOG_BLOB_PATH = "or-queue/deletion-log.json";
// list() is called on every schedule load; caching it keeps Blob reads well inside the plan quota
// (same 30 s idea as the users and calendar-settings stores). Only successful reads are cached.
export const DELETION_LOG_CACHE_TTL_MS = 30_000;

// read() resolves "missing" only when the file does not exist yet; write() is a conditional
// write on the etag of the last read (create-only when the last read was "missing").
export type DeletionStorage = {
  read(): Promise<DeletionEntry[] | "missing">;
  write(v: DeletionEntry[]): Promise<void>;
};

export function toHn4(hn: string): string {
  return hn.trim().slice(-4);
}

// The log entry for a just-deleted booking. Takes the booking's full HN but stores only its
// last 4 characters (toHn4); the caller supplies the entry id and the deletion time.
export function buildDeletionEntry(
  booking: { firstName: string; lastName: string; hn: string; operation: string; scheduleDate: string },
  deletedBy: string,
  id: string,
  deletedAt: string,
): DeletionEntry {
  return {
    id,
    patientName: patientDisplayName(booking.firstName, booking.lastName),
    hn4: toHn4(booking.hn),
    operation: booking.operation,
    fromDate: booking.scheduleDate,
    deletedBy,
    deletedAt,
  };
}

// A stale etag on put() throws the SDK's BlobPreconditionFailedError (same check as admin-http.ts).
// The SDK's BlobError does not set `name` or an HTTP status, so instanceof is the real test; the
// message match is a fallback in case two copies of the SDK are loaded.
function isPreconditionFailed(err: unknown): boolean {
  if (err instanceof BlobPreconditionFailedError) return true;
  return err instanceof Error && /Precondition failed/i.test(err.message);
}

function copyEntries(list: readonly DeletionEntry[]): DeletionEntry[] {
  return list.map((entry) => ({ ...entry }));
}

export function createDeletionLog(
  storage: DeletionStorage,
  { now = Date.now, ttlMs = DELETION_LOG_CACHE_TTL_MS }: { now?: () => number; ttlMs?: number } = {},
) {
  let cache: { value: DeletionEntry[]; at: number } | null = null;
  // Bumped whenever record() replaces or drops the cache, so a list() read that started earlier
  // cannot overwrite a newer cache when it finishes.
  let generation = 0;
  let inflight: Promise<DeletionEntry[]> | null = null;

  function setCache(value: DeletionEntry[] | null, at: number) {
    generation += 1;
    cache = value ? { value: copyEntries(value), at } : null;
  }

  return {
    async record(entry: DeletionEntry): Promise<boolean> {
      try {
        let created = false;
        let written: DeletionEntry[] = [];
        const attempt = async () => {
          const stored = await storage.read();
          created = stored === "missing";
          written = appendDeletion(stored === "missing" ? [] : stored, entry);
          await storage.write(written);
        };
        try {
          await attempt();
        } catch (err) {
          // Someone else wrote the file between our read and write (stale etag, or a create-only
          // write that found the file already created): read again and retry once.
          if (!isPreconditionFailed(err) && !created) throw err;
          await attempt();
        }
        // The deleter sees their own entry at once, without another Blob read.
        setCache(written, now());
        return true;
      } catch (err) {
        // The file may or may not have changed: drop the cache so the next list() reads it fresh.
        setCache(null, 0);
        console.error("[deletion-log] could not record a deleted case:", describeStoreError(err));
        return false;
      }
    },

    // Cached for ttlMs after a successful read or record; concurrent calls share one read.
    // A failed read returns [] and is not cached (the next call reads again).
    list(): Promise<DeletionEntry[]> {
      if (cache && now() - cache.at < ttlMs) return Promise.resolve(copyEntries(cache.value));
      if (!inflight) {
        const startedAt = generation;
        const startedAtMs = now();
        const load: Promise<DeletionEntry[]> = (async () => {
          try {
            const stored = await storage.read();
            const value = stored === "missing" ? [] : stored;
            if (generation === startedAt) setCache(value, startedAtMs);
            return value;
          } catch (err) {
            console.error("[deletion-log] could not read the deleted-case log:", describeStoreError(err));
            return [];
          }
        })();
        // never rejects (the catch above returns []), so one cleanup handler is enough
        void load.then(() => {
          if (inflight === load) inflight = null;
        });
        inflight = load;
      }
      return inflight.then(copyEntries);
    },
  };
}

export const deletionLog: ReturnType<typeof createDeletionLog> = createDeletionLog(
  blobJsonStorage<DeletionEntry[]>(DELETION_LOG_BLOB_PATH, parseDeletionLog, serializeDeletionLog),
);
