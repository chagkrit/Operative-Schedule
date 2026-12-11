import assert from "node:assert/strict";
import test from "node:test";
import "./ts-resolve.mjs";

const {
  ACTIVITY_LIMIT,
  DELETION_LOG_LIMIT,
  appendDeletion,
  mergeActivity,
  parseDeletionLog,
  serializeDeletionLog,
  withLegacyFields,
} = await import("../app/lib/activity.ts");

const move = (id, movedAt, extra = {}) => ({
  kind: "move",
  id,
  hn: "1234567",
  patientName: `P ${id}`,
  operation: "MRM",
  fromDate: "2026-12-01",
  toDate: "2026-12-02",
  movedAt,
  movedBy: "a@example.com",
  moveCount: 1,
  ...extra,
});

const del = (id, deletedAt, extra = {}) => ({
  id,
  patientName: `D ${id}`,
  hn4: "4567",
  operation: "WLE",
  fromDate: "2026-12-03",
  deletedBy: "b@example.com",
  deletedAt,
  ...extra,
});

const ts = (minute) => `2026-12-11T10:${String(minute).padStart(2, "0")}:00.000Z`;

test("limits match the spec", () => {
  assert.equal(ACTIVITY_LIMIT, 10);
  assert.equal(DELETION_LOG_LIMIT, 50);
});

test("mergeActivity sorts newest first across kinds", () => {
  const out = mergeActivity([move("m1", ts(1)), move("m3", ts(3))], [del("d2", ts(2)), del("d4", ts(4))]);
  assert.deepEqual(
    out.map((a) => [a.kind, a.id]),
    [
      ["delete", "d4"],
      ["move", "m3"],
      ["delete", "d2"],
      ["move", "m1"],
    ],
  );
});

test("mergeActivity truncates to default limit 10 and to an explicit limit", () => {
  const moves = Array.from({ length: 8 }, (_, i) => move(`m${i}`, ts(i * 2)));
  const deletions = Array.from({ length: 8 }, (_, i) => del(`d${i}`, ts(i * 2 + 1)));
  const out = mergeActivity(moves, deletions);
  assert.equal(out.length, 10);
  assert.equal(out[0].id, "d7"); // minute 15 is newest
  assert.equal(mergeActivity(moves, deletions, 3).length, 3);
});

test("equal timestamps: deletes before moves, then id string order; stable across calls", () => {
  const t = ts(5);
  const moves = [move("mb", t), move("ma", t)];
  const deletions = [del("db", t), del("da", t)];
  const first = mergeActivity(moves, deletions);
  assert.deepEqual(
    first.map((a) => a.id),
    ["da", "db", "ma", "mb"],
  );
  const again = mergeActivity([...moves].reverse(), [...deletions].reverse());
  assert.deepEqual(again, first);
});

test("deletions are mapped to delete activities; empty movedBy on moves passes through", () => {
  const out = mergeActivity([move("m1", ts(1), { movedBy: "" })], [del("d1", ts(2))]);
  assert.deepEqual(out[0], {
    kind: "delete",
    id: "d1",
    hn4: "4567",
    patientName: "D d1",
    operation: "WLE",
    fromDate: "2026-12-03",
    movedAt: ts(2),
    movedBy: "b@example.com",
  });
  assert.equal("hn" in out[0], false);
  assert.equal(out[1].kind, "move");
  assert.equal(out[1].movedBy, "");
});

test("mergeActivity does not mutate its inputs", () => {
  const moves = [move("m1", ts(1)), move("m2", ts(2))];
  const deletions = [del("d1", ts(3))];
  const snapshot = JSON.stringify([moves, deletions]);
  mergeActivity(moves, deletions);
  assert.equal(JSON.stringify([moves, deletions]), snapshot);
});

test("appendDeletion puts the new entry first", () => {
  const log = [del("d1", ts(1))];
  const out = appendDeletion(log, del("d2", ts(2)));
  assert.deepEqual(
    out.map((e) => e.id),
    ["d2", "d1"],
  );
  assert.equal(log.length, 1);
});

test("appendDeletion caps at 50 by default and honours an explicit limit", () => {
  let log = [];
  for (let i = 0; i < 60; i += 1) log = appendDeletion(log, del(`d${i}`, ts(i % 60)));
  assert.equal(log.length, 50);
  assert.equal(log[0].id, "d59");
  assert.equal(log[49].id, "d10");
  assert.equal(appendDeletion(log, del("x", ts(0)), 5).length, 5);
});

test("appendDeletion with a duplicate id does not stack", () => {
  const log = [del("d2", ts(2)), del("d1", ts(1))];
  const out = appendDeletion(log, del("d1", ts(9)));
  assert.deepEqual(
    out.map((e) => [e.id, e.deletedAt]),
    [
      ["d1", ts(9)],
      ["d2", ts(2)],
    ],
  );
});

test("parseDeletionLog: bad or non-array data gives []", () => {
  assert.deepEqual(parseDeletionLog("not json"), []);
  assert.deepEqual(parseDeletionLog("{}"), []);
  assert.deepEqual(parseDeletionLog(""), []);
  assert.deepEqual(parseDeletionLog("null"), []);
});

test("parseDeletionLog skips only entries with missing fields", () => {
  const good = del("d1", ts(1));
  const missing = { ...del("d2", ts(2)) };
  delete missing.deletedBy;
  const wrongType = { ...del("d3", ts(3)), hn4: 4567 };
  const out = parseDeletionLog(JSON.stringify([good, missing, null, "x", wrongType, del("d4", ts(4))]));
  assert.deepEqual(
    out.map((e) => e.id),
    ["d1", "d4"],
  );
});

test("serializeDeletionLog round-trips through parseDeletionLog", () => {
  const log = [del("d2", ts(2)), del("d1", ts(1))];
  assert.deepEqual(parseDeletionLog(serializeDeletionLog(log)), log);
});

// ---- withLegacyFields (legacy-bundle compat for the GET /api/schedule feed) ----

test("withLegacyFields gives a delete item hn = hn4 (4 chars) and toDate = fromDate, keeping every other field", () => {
  const [item] = mergeActivity([], [del("d1", ts(5), { hn4: "7890" })]);
  const out = withLegacyFields(item);
  assert.equal(out.kind, "delete");
  assert.equal(out.hn, "7890");
  assert.equal(out.hn.length, 4);
  assert.equal(out.hn, out.hn4);
  assert.equal(out.toDate, "2026-12-03");
  assert.equal(out.toDate, out.fromDate);
  assert.deepEqual({ ...out, hn: undefined, toDate: undefined }, { ...item, hn: undefined, toDate: undefined });
  assert.equal("hn" in item, false, "the input DeleteActivity is not mutated");
});

test("withLegacyFields leaves move items unchanged (same object, full hn kept)", () => {
  const m = move("m1", ts(3));
  assert.equal(withLegacyFields(m), m);
  assert.equal(withLegacyFields(m).hn, "1234567");
});

test("a serialized legacy-safe delete item never contains a full HN", () => {
  const fullHn = "0012345678";
  const entry = del("d2", ts(6), { hn4: fullHn.slice(-4) });
  const json = JSON.stringify(mergeActivity([], [entry]).map(withLegacyFields));
  assert.ok(!json.includes(fullHn));
  assert.ok(!json.includes("12345678"));
  assert.match(json, /"hn":"5678"/);
});
