import assert from "node:assert/strict";
import test from "node:test";
import "./ts-resolve.mjs";
import { BlobPreconditionFailedError } from "@vercel/blob";

const { DELETION_LOG_BLOB_PATH, DELETION_LOG_CACHE_TTL_MS, createDeletionLog, toHn4 } = await import("../app/lib/deletion-log.ts");
const { DELETION_LOG_LIMIT } = await import("../app/lib/activity.ts");

const entry = (id, deletedAt = `2026-12-11T0${id.length % 10}:00:00.000Z`, extra = {}) => ({
  id,
  patientName: `P ${id}`,
  hn4: "4567",
  operation: "MRM",
  fromDate: "2026-12-15",
  deletedBy: "a@example.com",
  deletedAt,
  ...extra,
});

// The real SDK error: its BlobError sets no `name` and no HTTP status.
const preconditionFailed = () => new BlobPreconditionFailedError();

// In-memory fake of blobJsonStorage: "missing" until the first write. Hooks let a test inject failures.
function fakeStorage({ initial = "missing", onRead, onWrite } = {}) {
  const state = { value: initial, reads: 0, writes: 0 };
  return {
    state,
    async read() {
      state.reads += 1;
      if (onRead) await onRead(state);
      return state.value === "missing" ? "missing" : state.value.map((e) => ({ ...e }));
    },
    async write(value) {
      state.writes += 1;
      if (onWrite) await onWrite(state, value);
      state.value = value.map((e) => ({ ...e }));
    },
  };
}

test("blob path is the fixed private key", () => {
  assert.equal(DELETION_LOG_BLOB_PATH, "or-queue/deletion-log.json");
});

test("record on a missing blob creates the file with one entry and returns true", async () => {
  const storage = fakeStorage();
  const log = createDeletionLog(storage);
  assert.equal(await log.record(entry("a")), true);
  assert.deepEqual(storage.state.value, [entry("a")]);
  assert.equal(storage.state.writes, 1);
});

test("record retries once after a precondition-failed write (re-reads first) and succeeds", async () => {
  let failures = 0;
  const storage = fakeStorage({
    initial: [entry("old")],
    onWrite: (state) => {
      if (failures === 0) {
        failures += 1;
        // another instance wrote in between: the re-read must see it
        state.value = [entry("other"), entry("old")];
        throw preconditionFailed();
      }
    },
  });
  const log = createDeletionLog(storage);
  assert.equal(await log.record(entry("a")), true);
  assert.equal(storage.state.reads, 2, "re-reads before the retry");
  assert.equal(storage.state.writes, 2);
  assert.deepEqual(storage.state.value.map((e) => e.id), ["a", "other", "old"]);
});

test("the real SDK precondition error has no name/status hints, so the check must not rely on them", () => {
  const err = new BlobPreconditionFailedError();
  assert.notEqual(err.name, "BlobPreconditionFailedError");
  assert.equal(err.status, undefined);
  assert.equal(err.statusCode, undefined);
});

test("record returns false (no throw) when the retry fails again, and retries only once", async () => {
  const storage = fakeStorage({ initial: [], onWrite: () => { throw preconditionFailed(); } });
  const log = createDeletionLog(storage);
  assert.equal(await log.record(entry("a")), false);
  assert.equal(storage.state.writes, 2);
});

test("record does not retry a non-precondition write error on an existing file and returns false", async () => {
  const storage = fakeStorage({ initial: [], onWrite: () => { throw new Error("network down"); } });
  assert.equal(await createDeletionLog(storage).record(entry("a")), false);
  assert.equal(storage.state.writes, 1);
});

test("record retries once when a create-only write (file was missing) fails because another instance created it", async () => {
  let failures = 0;
  const storage = fakeStorage({
    onWrite: (state) => {
      if (failures === 0) {
        failures += 1;
        state.value = [entry("other")];
        throw new Error("This blob already exists");
      }
    },
  });
  assert.equal(await createDeletionLog(storage).record(entry("a")), true);
  assert.equal(storage.state.reads, 2);
  assert.deepEqual(storage.state.value.map((e) => e.id), ["a", "other"]);
});

test("record returns false (no throw) when read throws", async () => {
  const storage = fakeStorage({ onRead: () => { throw new Error("corrupt"); } });
  assert.equal(await createDeletionLog(storage).record(entry("a")), false);
  assert.equal(storage.state.writes, 0);
});

test("record returns false (no throw) on a synchronous throw from storage", async () => {
  const storage = {
    read() { throw new Error("sync boom"); },
    write() { throw new Error("never"); },
  };
  assert.equal(await createDeletionLog(storage).record(entry("a")), false);
});

test("list: read failure gives [], missing gives []", async () => {
  assert.deepEqual(await createDeletionLog(fakeStorage({ onRead: () => { throw new Error("x"); } })).list(), []);
  assert.deepEqual(await createDeletionLog(fakeStorage()).list(), []);
});

test("list returns the stored entries newest first", async () => {
  const storage = fakeStorage();
  const log = createDeletionLog(storage);
  await log.record(entry("a", "2026-12-11T01:00:00.000Z"));
  await log.record(entry("b", "2026-12-11T02:00:00.000Z"));
  assert.deepEqual((await log.list()).map((e) => e.id), ["b", "a"]);
});

test("55 records in a row keep only the newest 50, newest first", async () => {
  const storage = fakeStorage();
  const log = createDeletionLog(storage);
  for (let i = 0; i < 55; i += 1) {
    assert.equal(await log.record(entry(`c${i}`, new Date(Date.UTC(2026, 11, 11, 0, i)).toISOString())), true);
  }
  const listed = await log.list();
  assert.equal(DELETION_LOG_LIMIT, 50);
  assert.equal(listed.length, 50);
  assert.equal(listed[0].id, "c54");
  assert.equal(listed[49].id, "c5");
});

test("toHn4 keeps only the last 4 characters of a trimmed HN", () => {
  assert.equal(toHn4("  1234567 "), "4567");
  assert.equal(toHn4("123"), "123");
  assert.equal(toHn4("1234"), "1234");
  assert.equal(toHn4(""), "");
  assert.equal(toHn4("   "), "");
});

test("an entry built with toHn4 from a long HN is stored with hn4.length === 4 (never the full HN)", async () => {
  const fullHn = "0012345678";
  const storage = fakeStorage();
  const log = createDeletionLog(storage);
  assert.equal(await log.record(entry("z", "2026-12-11T05:00:00.000Z", { hn4: toHn4(fullHn) })), true);
  const [stored] = await log.list();
  assert.equal(stored.hn4.length, 4);
  assert.equal(stored.hn4, "5678");
  assert.ok(!JSON.stringify(storage.state.value).includes(fullHn));
});

// ---- list() cache (30 s, success-only) ----

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t };
  return c;
}

test("the cache TTL is 30 s", () => {
  assert.equal(DELETION_LOG_CACHE_TTL_MS, 30_000);
});

test("list: N calls within the TTL do one read; after the TTL a second read", async () => {
  const c = clock();
  const storage = fakeStorage({ initial: [entry("a")] });
  const log = createDeletionLog(storage, { now: c.now });
  for (let i = 0; i < 5; i += 1) assert.deepEqual((await log.list()).map((e) => e.id), ["a"]);
  assert.equal(storage.state.reads, 1);
  c.t += DELETION_LOG_CACHE_TTL_MS - 1;
  await log.list();
  assert.equal(storage.state.reads, 1);
  c.t += 1;
  await log.list();
  assert.equal(storage.state.reads, 2);
});

test("list: concurrent calls share one read", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const storage = fakeStorage({ initial: [entry("a")], onRead: () => gate });
  const log = createDeletionLog(storage, { now: clock().now });
  const pending = [log.list(), log.list(), log.list()];
  release();
  const results = await Promise.all(pending);
  assert.equal(storage.state.reads, 1);
  for (const r of results) assert.deepEqual(r.map((e) => e.id), ["a"]);
});

test("list: a failed read returns [] and is not cached (the next call reads again)", async () => {
  let fail = true;
  const storage = fakeStorage({ initial: [entry("a")], onRead: () => { if (fail) throw new Error("down"); } });
  const log = createDeletionLog(storage, { now: clock().now });
  assert.deepEqual(await log.list(), []);
  fail = false;
  assert.deepEqual((await log.list()).map((e) => e.id), ["a"]);
  assert.equal(storage.state.reads, 2);
  await log.list();
  assert.equal(storage.state.reads, 2, "the success is cached");
});

test("record then list includes the new entry with no extra read", async () => {
  const storage = fakeStorage({ initial: [entry("old")] });
  const log = createDeletionLog(storage, { now: clock().now });
  await log.list(); // cache filled: [old]
  assert.equal(storage.state.reads, 1);
  assert.equal(await log.record(entry("new")), true);
  const readsAfterRecord = storage.state.reads; // record's own fresh read
  assert.deepEqual((await log.list()).map((e) => e.id), ["new", "old"]);
  assert.equal(storage.state.reads, readsAfterRecord, "list() after record() does not read Blob again");
});

test("a failed record leaves no phantom entry (cache dropped, next list reads the real file)", async () => {
  const storage = fakeStorage({ initial: [entry("old")], onWrite: () => { throw new Error("network down"); } });
  const log = createDeletionLog(storage, { now: clock().now });
  await log.list();
  assert.equal(await log.record(entry("ghost")), false);
  const listed = await log.list();
  assert.deepEqual(listed.map((e) => e.id), ["old"]);
});

test("a list() read that started before a record() cannot overwrite the newer cache", async () => {
  let release;
  let value = [entry("old")];
  let reads = 0;
  const storage = {
    async read() {
      reads += 1;
      if (reads === 1) {
        const stale = value.map((e) => ({ ...e })); // snapshot taken before record() writes
        await new Promise((resolve) => { release = resolve; });
        return stale;
      }
      return value.map((e) => ({ ...e }));
    },
    async write(next) { value = next.map((e) => ({ ...e })); },
  };
  const log = createDeletionLog(storage, { now: clock().now });
  const early = log.list(); // stalls holding the pre-record content
  assert.equal(await log.record(entry("new")), true);
  release();
  assert.deepEqual((await early).map((e) => e.id), ["old"], "the early caller gets its own (stale) read");
  assert.deepEqual((await log.list()).map((e) => e.id), ["new", "old"], "the cache keeps record()'s newer list");
  assert.equal(reads, 2);
});

test("list returns copies: mutating a result does not change the cache", async () => {
  const storage = fakeStorage({ initial: [entry("a")] });
  const log = createDeletionLog(storage, { now: clock().now });
  const first = await log.list();
  first[0].patientName = "changed";
  first.push(entry("x"));
  assert.deepEqual(await log.list(), [entry("a")]);
});
