// Task 3 wiring: move route returns the mover, DELETE logs the deletion (best-effort, HN 4 chars only),
// GET /api/schedule merges moves + deletions. The routes import calendar.ts (next-auth), which Node
// cannot load outside Next.js, so route checks read the source; the entry builder is tested by behavior.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "./ts-resolve.mjs";

const { buildDeletionEntry } = await import("../app/lib/deletion-log.ts");

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

function fnBody(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const end = src.indexOf("\n}\n", start);
  assert.ok(end > start, `no end for ${signature}`);
  return src.slice(start, end);
}

const booking = {
  firstName: "สมหญิง",
  lastName: "ใจดี",
  hn: " 1234567890 ",
  operation: "MRM",
  scheduleDate: "2026-12-15",
};

// ---------- buildDeletionEntry (behavior) ----------

test("buildDeletionEntry keeps only the last 4 HN characters and no full hn key", () => {
  const entry = buildDeletionEntry(booking, "a@example.com", "uuid-1", "2026-12-11T03:00:00.000Z");
  assert.equal(entry.hn4, "7890");
  assert.equal(entry.hn4.length, 4);
  assert.equal(Object.hasOwn(entry, "hn"), false);
  assert.equal(JSON.stringify(entry).includes("1234567890"), false);
});

test("buildDeletionEntry fills every DeletionEntry field from the booking, actor, id and time", () => {
  const entry = buildDeletionEntry(booking, "a@example.com", "uuid-1", "2026-12-11T03:00:00.000Z");
  assert.deepEqual(entry, {
    id: "uuid-1",
    patientName: "สมหญิง ใจ.",
    hn4: "7890",
    operation: "MRM",
    fromDate: "2026-12-15",
    deletedBy: "a@example.com",
    deletedAt: "2026-12-11T03:00:00.000Z",
  });
  assert.deepEqual(Object.keys(entry).sort(), ["deletedAt", "deletedBy", "fromDate", "hn4", "id", "operation", "patientName"]);
});

test("buildDeletionEntry source uses toHn4 and patientDisplayName", async () => {
  const whole = fnBody(await read("app/lib/deletion-log.ts"), "export function buildDeletionEntry(");
  const fn = whole.slice(whole.indexOf("): DeletionEntry {")); // body only, not the parameter type
  assert.match(fn, /hn4: toHn4\(booking\.hn\)/);
  assert.match(fn, /patientName: patientDisplayName\(booking\.firstName, booking\.lastName\)/);
  assert.doesNotMatch(fn, /\bhn: /);
});

// ---------- PATCH /api/cases/[id]/move ----------

test("move response carries movedBy from the written booking", async () => {
  const route = await read("app/api/cases/[id]/move/route.ts");
  const response = route.slice(route.indexOf('message: "สลับวันผ่าตัดและอัปเดต Google Calendar แล้ว"'));
  assert.match(response, /move: \{[\s\S]*?movedAt: move\.after\.lastMoveAt,\n\s+movedBy: move\.after\.lastMoveBy,\n\s+\},/);
});

// ---------- DELETE /api/cases/[id] ----------

async function deleteBody() {
  return fnBody(await read("app/api/cases/[id]/route.ts"), "export async function DELETE(");
}

test("DELETE keeps the writer email and builds the entry with the helper (uuid, ISO time, booking)", async () => {
  const fn = await deleteBody();
  assert.match(fn, /const writerEmail = await requestWriterEmail\(request\);/);
  assert.match(fn, /buildDeletionEntry\(booking, writerEmail, crypto\.randomUUID\(\), new Date\(\)\.toISOString\(\)\)/);
});

test("DELETE never puts the full HN into the log entry", async () => {
  const fn = await deleteBody();
  assert.doesNotMatch(fn, /hn4?: booking\.hn\b/);
  assert.doesNotMatch(fn, /hn4: (?!toHn4)/);
  // the entry goes through buildDeletionEntry, whose hn4 comes from toHn4 (asserted above)
  const route = await read("app/api/cases/[id]/route.ts");
  assert.match(route, /import \{ buildDeletionEntry, deletionLog \} from "..\/..\/..\/lib\/deletion-log";/);
});

test("DELETE records the deletion only after deleteBookingEvent succeeds", async () => {
  const fn = await deleteBody();
  const del = fn.indexOf("await deleteBookingEvent(request, id);");
  const build = fn.indexOf("buildDeletionEntry(");
  const record = fn.indexOf("deletionLog.record(");
  assert.ok(del >= 0 && build >= 0 && record >= 0, "missing delete/build/record");
  assert.ok(del < build, "entry must be built after the calendar delete");
  assert.ok(build < record, "record must come after the entry is built");
});

test("DELETE ignores a failed log write: record result is not used to fail, and .catch guards a throw", async () => {
  const fn = await deleteBody();
  assert.match(fn, /await deletionLog\.record\(entry\)\.catch\(\(\) => false\);/);
  const afterRecord = fn.slice(fn.indexOf("deletionLog.record("));
  // no early error response between the record call and the success response
  const success = afterRecord.indexOf('message: "ลบเคสออกจาก Google Calendar แล้ว"');
  assert.ok(success > 0, "success response must follow the record call");
  assert.doesNotMatch(afterRecord.slice(0, success), /status: (4|5)\d\d/);
});

test("DELETE response always includes deleted: { id, deletedAt } with the message", async () => {
  const fn = await deleteBody();
  assert.match(
    fn,
    /return Response\.json\(\{ message: "ลบเคสออกจาก Google Calendar แล้ว", deleted: \{ id: entry\.id, deletedAt: entry\.deletedAt \} \}\);/,
  );
});

// ---------- GET /api/schedule ----------

async function getBody() {
  return fnBody(await read("app/api/schedule/route.ts"), "export async function GET(");
}

test("schedule GET loads the deletion log in the same Promise.all, guarded with .catch(() => [])", async () => {
  const fn = await getBody();
  assert.match(
    fn,
    /await Promise\.all\(\[\n\s+getSchedule\(request, today, horizonEnd\),\n\s+listRecentMoves\(request, addDays\(today, -730\), horizonEnd\),\n\s+deletionLog\.list\(\)\.catch\(\(\): DeletionEntry\[\] => \[\]\),\n\s+\]\);/,
  );
  const route = await read("app/api/schedule/route.ts");
  assert.match(route, /import \{ deletionLog \} from "..\/..\/lib\/deletion-log";/);
});

test("schedule GET maps moves to MoveActivity (kind, movedBy, full hn kept) and merges with deletions", async () => {
  const fn = await getBody();
  const route = await read("app/api/schedule/route.ts");
  assert.match(route, /import \{ mergeActivity, type DeletionEntry, type MoveActivity \} from "..\/..\/lib\/activity";/);
  assert.match(fn, /const moves: MoveActivity\[\] = recentMoveBookings\.map\(\(booking\) => \(\{\n\s+kind: "move",/);
  for (const field of [
    "id: booking.id,",
    "hn: booking.hn,",
    "patientName: patientDisplayName(booking.firstName, booking.lastName),",
    "operation: booking.operation,",
    "fromDate: booking.lastMoveFrom,",
    "toDate: booking.lastMoveTo,",
    "movedAt: booking.lastMoveAt,",
    "movedBy: booking.lastMoveBy,",
    "moveCount: booking.moveCount,",
  ]) {
    assert.ok(fn.slice(fn.indexOf("const moves: MoveActivity[]")).includes(field), `move mapping missing ${field}`);
  }
  assert.match(fn, /recentMoves: mergeActivity\(moves, deletions\),/);
  // the old inline mapping is gone
  assert.doesNotMatch(fn, /recentMoves: recentMoves\.map\(/);
});
