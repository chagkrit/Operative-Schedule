// calendar.ts imports next-auth (via ../../auth), which Node cannot load outside Next.js, so these
// checks read the source like tests/write-recovery.test.mjs and tests/app-rules.test.mjs do.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

function fnBody(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  return src.slice(start, src.indexOf("\n}\n", start));
}

function typeBody(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  return src.slice(start, src.indexOf("\n};\n", start));
}

test("CalendarBooking carries lastMoveBy as a string", async () => {
  const calendar = await read("app/lib/calendar.ts");
  assert.match(typeBody(calendar, "export type CalendarBooking = {"), /\n {2}lastMoveBy: string;/);
});

test("bookingFromEvent reads last_move_by, defaulting to an empty string", async () => {
  const fn = fnBody(await read("app/lib/calendar.ts"), "function bookingFromEvent(");
  assert.match(fn, /lastMoveBy: data\.last_move_by \|\| "",/);
});

test("bookingPrivateData writes last_move_by from the booking (round-trip with bookingFromEvent)", async () => {
  const fn = fnBody(await read("app/lib/calendar.ts"), "function bookingPrivateData(");
  assert.match(fn, /last_move_by: booking\.lastMoveBy,/);
});

test("moveCalendarBooking takes the mover email as a 4th parameter and stores it", async () => {
  const fn = fnBody(await read("app/lib/calendar.ts"), "export async function moveCalendarBooking(");
  assert.match(fn, /target: \{ date: string; queueType: QueueType; slotNo: number; durationMinutes\?: number \},\n {2}movedBy: string,\n\)/);
  assert.match(fn, /lastMoveBy: movedBy,/);
});

test("restoreCalendarBooking writes last_move_by from the 'before' booking next to last_move_* (empty included)", async () => {
  const fn = fnBody(await read("app/lib/calendar.ts"), "export async function restoreCalendarBooking(");
  assert.match(fn, /last_move_at: booking\.lastMoveAt,\n\s+last_move_by: booking\.lastMoveBy,/);
  // no fallback that would keep the newer mover when the restored state has none
  assert.doesNotMatch(fn, /last_move_by: booking\.lastMoveBy \|\|/);
});

test("new bookings start with an empty last_move_by", async () => {
  const calendar = await read("app/lib/calendar.ts");
  const fn = fnBody(calendar, "export async function createBookingEvent(");
  assert.match(fn, /lastMoveAt: "", lastMoveBy: "", moveCount: 0/);
  assert.match(fn, /last_move_at: "",\n\s+last_move_by: "",/);
  assert.match(fn, /"lastMoveAt" \| "lastMoveBy" \| "moveCount"/);
});

test("legacy calendar events parse with an empty lastMoveBy", async () => {
  const legacy = await read("app/lib/legacy-calendar.ts");
  assert.match(legacy, /lastMoveAt: "",\n\s+lastMoveBy: "",/);
});

test("move route passes the signed-in writer email to moveCalendarBooking", async () => {
  const route = await read("app/api/cases/[id]/move/route.ts");
  assert.match(route, /const writerEmail = await requestWriterEmail\(request\);/);
  assert.match(route, /moveCalendarBooking\(request, id, \{[\s\S]*?\}, writerEmail\);/);
});
