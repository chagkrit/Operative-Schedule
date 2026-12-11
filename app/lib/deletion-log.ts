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

export function createDeletionLog(storage: DeletionStorage) {
  return {
    async record(entry: DeletionEntry): Promise<boolean> {
      try {
        let created = false;
        const attempt = async () => {
          const stored = await storage.read();
          created = stored === "missing";
          await storage.write(appendDeletion(stored === "missing" ? [] : stored, entry));
        };
        try {
          await attempt();
        } catch (err) {
          // Someone else wrote the file between our read and write (stale etag, or a create-only
          // write that found the file already created): read again and retry once.
          if (!isPreconditionFailed(err) && !created) throw err;
          await attempt();
        }
        return true;
      } catch (err) {
        console.error("[deletion-log] could not record a deleted case:", describeStoreError(err));
        return false;
      }
    },

    async list(): Promise<DeletionEntry[]> {
      try {
        const stored = await storage.read();
        return stored === "missing" ? [] : stored;
      } catch (err) {
        console.error("[deletion-log] could not read the deleted-case log:", describeStoreError(err));
        return [];
      }
    },
  };
}

export const deletionLog: ReturnType<typeof createDeletionLog> = createDeletionLog(
  blobJsonStorage<DeletionEntry[]>(DELETION_LOG_BLOB_PATH, parseDeletionLog, serializeDeletionLog),
);
