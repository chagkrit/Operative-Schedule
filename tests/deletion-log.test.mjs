import assert from "node:assert/strict";
import test from "node:test";
import "./ts-resolve.mjs";

const { DELETION_LOG_BLOB_PATH, createDeletionLog, toHn4 } = await import("../app/lib/deletion-log.ts");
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

const preconditionFailed = () => {
  const err = new Error("Precondition failed: ETag mismatch.");
  err.name = "BlobPreconditionFailedError";
  return err;
};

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

test("record also treats an HTTP 412 status as precondition-failed", async () => {
  let failures = 0;
  const storage = fakeStorage({
    initial: [],
    onWrite: () => {
      if (failures === 0) {
        failures += 1;
        throw Object.assign(new Error("HTTP 412"), { status: 412 });
      }
    },
  });
  assert.equal(await createDeletionLog(storage).record(entry("a")), true);
  assert.equal(storage.state.writes, 2);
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
