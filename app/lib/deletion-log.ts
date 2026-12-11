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

// A stale etag on put() is BlobPreconditionFailedError (HTTP 412). Checked by name/status so
// this module does not import the Blob SDK (keeps it loadable in unit tests).
function isPreconditionFailed(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; status?: unknown; statusCode?: unknown };
  return e.name === "BlobPreconditionFailedError" || e.status === 412 || e.statusCode === 412;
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
