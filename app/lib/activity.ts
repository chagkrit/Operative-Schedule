// Pure merge/limit logic for the alerts feed (swap-day moves + deleted cases).
// No Google / Blob imports here on purpose: callers do the I/O.

export const ACTIVITY_LIMIT = 10;
export const DELETION_LOG_LIMIT = 50;

export type MoveActivity = {
  kind: "move";
  id: string;
  hn: string;
  patientName: string;
  operation: string;
  fromDate: string;
  toDate: string;
  movedAt: string;
  movedBy: string;
  moveCount: number;
};

// No full HN by design: only the last 4 digits are kept for deleted cases.
export type DeleteActivity = {
  kind: "delete";
  id: string;
  hn4: string;
  patientName: string;
  operation: string;
  fromDate: string;
  movedAt: string /* = deletedAt */;
  movedBy: string /* = deletedBy */;
};

export type Activity = MoveActivity | DeleteActivity;

export type DeletionEntry = {
  id: string;
  patientName: string;
  hn4: string;
  operation: string;
  fromDate: string;
  deletedBy: string;
  deletedAt: string;
};

const DELETION_FIELDS = ["id", "patientName", "hn4", "operation", "fromDate", "deletedBy", "deletedAt"] as const;

function timeValue(iso: string): number {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function compareActivity(a: Activity, b: Activity): number {
  const ta = timeValue(a.movedAt);
  const tb = timeValue(b.movedAt);
  if (ta !== tb) return ta > tb ? -1 : 1;
  if (a.kind !== b.kind) return a.kind === "delete" ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function toDeleteActivity(entry: DeletionEntry): DeleteActivity {
  return {
    kind: "delete",
    id: entry.id,
    hn4: entry.hn4,
    patientName: entry.patientName,
    operation: entry.operation,
    fromDate: entry.fromDate,
    movedAt: entry.deletedAt,
    movedBy: entry.deletedBy,
  };
}

export function mergeActivity(moves: MoveActivity[], deletions: DeletionEntry[], limit: number = ACTIVITY_LIMIT): Activity[] {
  const all: Activity[] = [...moves, ...deletions.map(toDeleteActivity)];
  all.sort(compareActivity);
  return all.slice(0, Math.max(0, limit));
}

// legacy-bundle compat: remove once no pre-2026-12-11 client is open.
// Old SchedulerApp bundles render every feed item as a move (`move.hn.slice(-4)`,
// `displayDate(move.toDate)`), so a delete item without those keys would crash them. The API adds
// `hn` = the 4-character hn4 (never the full HN) and `toDate` = fromDate; the stored entry and the
// DeleteActivity type stay without `hn`, and the new client narrows on `kind` and ignores both.
export type LegacySafeActivity = MoveActivity | (DeleteActivity & { hn: string; toDate: string });

export function withLegacyFields(item: Activity): LegacySafeActivity {
  if (item.kind !== "delete") return item;
  return { ...item, hn: item.hn4, toDate: item.fromDate };
}

export function appendDeletion(log: DeletionEntry[], entry: DeletionEntry, limit: number = DELETION_LOG_LIMIT): DeletionEntry[] {
  return [entry, ...log.filter((existing) => existing.id !== entry.id)].slice(0, Math.max(0, limit));
}

function isDeletionEntry(value: unknown): value is DeletionEntry {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return DELETION_FIELDS.every((field) => typeof record[field] === "string");
}

export function parseDeletionLog(text: string): DeletionEntry[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data.filter(isDeletionEntry).map((entry) => {
    const picked = {} as DeletionEntry;
    for (const field of DELETION_FIELDS) picked[field] = entry[field];
    return picked;
  });
}

export function serializeDeletionLog(log: DeletionEntry[]): string {
  return JSON.stringify(log);
}
