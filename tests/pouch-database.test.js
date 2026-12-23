import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import PouchDB from "pouchdb";
import { createServer } from "vite";

// Vite resolves the application's TypeScript and ~ aliases without a separate test framework.
const root = process.cwd();
let server;
let PouchDatabase;
let database;
let directory;

before(async () => {
  server = await createServer({
    configFile: false,
    root,
    resolve: { alias: { "~": path.join(root, "app") } },
    server: { middlewareMode: true },
    appType: "custom"
  });
  ({ PouchDatabase } = await server.ssrLoadModule("/app/hooks/api/PouchDatabase.ts"));
});

after(async () => {
  await server?.close();
});

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "ctrl-knit-test-"));
  process.chdir(directory);
  database = new PouchDatabase();
});

afterEach(async () => {
  database.shutdown();
  await database.localDb.destroy();
  process.chdir(root);
  await rm(directory, { recursive: true, force: true });
});

async function createProject(name = "Scarf", url = "https://example.com/pattern") {
  const response = await database.createProject({ name, url });
  assert.ok(response?.ok);
  return response.id;
}

async function project(id) {
  const result = (await database.getProjects()).find((item) => item.id === id);
  assert.ok(result, `Missing project ${id}`);
  return result;
}

async function waitFor(check, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Timed out waiting for conflict resolution");
}

describe("projects", () => {
  it("creates a project with default values and restores dates", async () => {
    const id = await createProject();
    const saved = await project(id);
    assert.match(id, /^knit-project:/);
    assert.equal(saved.name, "Scarf");
    assert.equal(saved.url, "https://example.com/pattern");
    assert.deepEqual(saved.counters, []);
    assert.equal(saved.trackedTime, 0);
    assert.equal(saved.lastUpdatedCounter, undefined);
    assert.ok(saved.createdAt instanceof Date && Number.isFinite(saved.createdAt.getTime()));
    assert.ok(saved.updatedAt instanceof Date && Number.isFinite(saved.updatedAt.getTime()));
  });

  it("updates project details while preserving its counters and creation date", async () => {
    const id = await createProject();
    await database.createCounter(id, { name: "Rows" });
    const original = await project(id);
    const response = await database.updateProject(id, { name: "Hat", url: "javascript:alert(1)" });
    assert.ok(response.ok);
    const updated = await project(id);
    assert.equal(updated.name, "Hat");
    assert.equal(updated.url, undefined);
    assert.equal(updated.createdAt.getTime(), original.createdAt.getTime());
    assert.deepEqual(updated.counters, original.counters);
    assert.equal(updated.lastUpdatedCounter, original.lastUpdatedCounter);
    assert.ok(updated.updatedAt.getTime() >= original.updatedAt.getTime());
  });

  it("filters unrelated documents and removes deleted projects", async () => {
    const id = await createProject();
    await database.localDb.put({ _id: "unrelated", name: "Not a project" });
    assert.deepEqual(
      (await database.getProjects()).map((item) => item.id),
      [id]
    );
    await database.deleteProject(id);
    assert.deepEqual(await database.getProjects(), []);
  });
});

describe("counters", () => {
  it("creates counters with defaults, unique IDs and newest-first ordering", async () => {
    const id = await createProject();
    await database.createCounter(id, { name: "Rows", count: { target: 10 }, stepOver: { target: 2 } });
    await database.createCounter(id, { name: "Sleeves" });
    const saved = await project(id);
    const [newest, first] = saved.counters;
    assert.equal(saved.counters.length, 2);
    assert.match(first.id, /^counter:/);
    assert.match(newest.id, /^counter:/);
    assert.notEqual(first.id, newest.id);
    assert.deepEqual(first.count, { current: 0, target: 10 });
    assert.deepEqual(first.stepOver, { target: 2 });
    assert.equal(first.order, 1);
    assert.equal(newest.name, "Sleeves");
    assert.deepEqual(newest.count, { current: 0 });
    assert.equal(newest.stepOver, undefined);
    assert.equal(newest.order, 0);
    assert.equal(saved.lastUpdatedCounter, newest.id);
    assert.ok(first.createdAt instanceof Date && first.editedAt instanceof Date);
  });

  it("updates only the selected counter and clamps it to its new limit", async () => {
    const id = await createProject();
    await database.createCounter(id, { name: "Rows", count: { target: 20 } });
    const counterId = (await project(id)).counters[0].id;
    await database.incrementCounter(id, counterId, 15);
    await database.createCounter(id, { name: "Other" });
    const other = (await project(id)).counters[0];
    await database.updateCounter(id, counterId, {
      id: counterId,
      name: "Rounds",
      count: { target: 5 },
      stepOver: { target: 2 }
    });
    const saved = await project(id);
    const updated = saved.counters.find((counter) => counter.id === counterId);
    assert.equal(updated.name, "Rounds");
    assert.deepEqual(updated.count, { current: 10, target: 5 });
    assert.deepEqual(updated.stepOver, { target: 2 });
    assert.deepEqual(
      saved.counters.find((counter) => counter.id === other.id),
      other
    );
  });

  it("clamps increments to zero and the target, including step-over limits", async () => {
    const id = await createProject();
    await database.createCounter(id, { name: "Rows", count: { target: 5 }, stepOver: { target: 2 } });
    const counterId = (await project(id)).counters[0].id;
    await database.incrementCounter(id, counterId, 99);
    assert.equal((await project(id)).counters[0].count.current, 10);
    await database.incrementCounter(id, counterId, -99);
    const saved = await project(id);
    assert.equal(saved.counters[0].count.current, 0);
    assert.equal(saved.lastUpdatedCounter, counterId);
  });

  it("allows an untargeted counter to grow but not go below zero", async () => {
    const id = await createProject();
    await database.createCounter(id, { name: "Rows" });
    const counterId = (await project(id)).counters[0].id;
    await database.incrementCounter(id, counterId, 100);
    assert.equal((await project(id)).counters[0].count.current, 100);
    await database.incrementCounter(id, counterId, -200);
    assert.equal((await project(id)).counters[0].count.current, 0);
  });
});

describe("conflicts", () => {
  async function createConflictingRevisions(id, firstDate, secondDate, firstChanges = {}, secondChanges = {}) {
    const original = await database.localDb.get(id);
    const rootRev = original._rev.split("-")[1];
    // PouchDB's deterministic winner is 2-zzz, independent of updatedAt.
    await database.localDb.bulkDocs({
      docs: [
        {
          ...original,
          _rev: "2-aaa",
          _revisions: { start: 2, ids: ["aaa", rootRev] },
          name: "A",
          updatedAt: firstDate,
          ...firstChanges
        },
        {
          ...original,
          _rev: "2-zzz",
          _revisions: { start: 2, ids: ["zzz", rootRev] },
          name: "Z",
          updatedAt: secondDate,
          ...secondChanges
        }
      ],
      new_edits: false
    });
  }

  it("promotes the most recently updated conflict and removes losing revisions", async () => {
    const id = await createProject();
    await createConflictingRevisions(id, "2025-02-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");
    const conflicted = await database.localDb.get(id, { conflicts: true });
    assert.equal(conflicted.name, "Z");
    assert.deepEqual(conflicted._conflicts, ["2-aaa"]);
    await database.handleConflict(conflicted);
    const resolved = await database.localDb.get(id, { conflicts: true });
    assert.equal(resolved.name, "A");
    assert.equal(resolved.updatedAt, "2025-02-01T00:00:00.000Z");
    assert.equal(resolved._conflicts, undefined);
  });

  it("keeps the highest timer value when promoting the newer conflicting revision", async () => {
    const id = await createProject();
    const hour = 60 * 60 * 1000;
    const counters = [{ id: "counter:rows", name: "Rows" }];
    await createConflictingRevisions(
      id,
      "2025-02-01T00:00:00.000Z",
      "2025-01-01T00:00:00.000Z",
      { trackedTime: 38 * hour, counters },
      { trackedTime: 40 * hour }
    );
    await database.handleConflict(await database.localDb.get(id, { conflicts: true }));
    const resolved = await database.localDb.get(id, { conflicts: true });
    assert.equal(resolved.name, "A");
    assert.deepEqual(resolved.counters, counters);
    assert.equal(resolved.trackedTime, 40 * hour);
    assert.equal(resolved._conflicts, undefined);
  });

  it("merges the highest timer value even when the newest document is already the PouchDB winner", async () => {
    const id = await createProject();
    await createConflictingRevisions(
      id,
      "2025-01-01T00:00:00.000Z",
      "2025-02-01T00:00:00.000Z",
      { trackedTime: 40 },
      { trackedTime: 38 }
    );
    await database.handleConflict(await database.localDb.get(id, { conflicts: true }));
    const resolved = await database.localDb.get(id, { conflicts: true });
    assert.equal(resolved.name, "Z");
    assert.equal(resolved.trackedTime, 40);
    assert.equal(resolved._conflicts, undefined);
  });

  it("compares every conflict leaf and accepts projects without a legacy timer value", async () => {
    const id = await createProject();
    const db = database.localDb;
    const initial = await db.get(id);
    const rootRev = initial._rev.split("-")[1];
    await createConflictingRevisions(
      id,
      "2025-01-01T00:00:00.000Z",
      "2025-03-01T00:00:00.000Z",
      { trackedTime: undefined },
      { trackedTime: 38 }
    );
    await db.bulkDocs({
      docs: [
        {
          ...initial,
          _rev: "2-mmm",
          _revisions: { start: 2, ids: ["mmm", rootRev] },
          trackedTime: 40,
          updatedAt: "2025-02-01T00:00:00.000Z"
        }
      ],
      new_edits: false
    });
    const conflicted = await db.get(id, { conflicts: true });
    assert.equal(conflicted._conflicts.length, 2);
    await database.handleConflict(conflicted);
    const resolved = await db.get(id, { conflicts: true });
    assert.equal(resolved.name, "Z");
    assert.equal(resolved.trackedTime, 40);
    assert.equal(resolved._conflicts, undefined);
  });

  it("retries a conflicted resolution with the latest project and timer state", async () => {
    const id = await createProject();
    await createConflictingRevisions(
      id,
      "2025-02-01T00:00:00.000Z",
      "2025-01-01T00:00:00.000Z",
      { trackedTime: 38 },
      { trackedTime: 40 }
    );
    const conflicted = await database.localDb.get(id, { conflicts: true });
    const db = database.localDb;
    const put = db.put.bind(db);
    let attempts = 0;
    db.put = async (doc, ...args) => {
      attempts++;
      if (attempts === 1) {
        const concurrent = await db.get(id);
        await put({ ...concurrent, name: "Concurrent", trackedTime: 45, updatedAt: "2025-03-01T00:00:00.000Z" });
      }
      return put(doc, ...args);
    };
    try {
      await database.handleConflict(conflicted);
    } finally {
      db.put = put;
    }
    const resolved = await db.get(id, { conflicts: true });
    assert.equal(attempts, 2);
    assert.equal(resolved.name, "Concurrent");
    assert.equal(resolved.trackedTime, 45);
    assert.equal(resolved._conflicts, undefined);
  });

  it("retries if a conflicting leaf changes before it can be removed", async () => {
    const id = await createProject();
    await createConflictingRevisions(
      id,
      "2025-02-01T00:00:00.000Z",
      "2025-01-01T00:00:00.000Z",
      { trackedTime: 38 },
      { trackedTime: 40 }
    );
    const db = database.localDb;
    const remove = db.remove.bind(db);
    let attempts = 0;
    db.remove = async (docId, rev) => {
      attempts++;
      if (attempts === 1) {
        const concurrent = await db.get(id, { rev });
        await db.put({ ...concurrent, name: "Concurrent", trackedTime: 45, updatedAt: "2025-03-01T00:00:00.000Z" });
      }
      return remove(docId, rev);
    };
    try {
      await database.handleConflict(await db.get(id, { conflicts: true }));
    } finally {
      db.remove = remove;
    }
    const resolved = await db.get(id, { conflicts: true });
    assert.equal(attempts, 2);
    assert.equal(resolved.name, "Concurrent");
    assert.equal(resolved.trackedTime, 45);
    assert.equal(resolved._conflicts, undefined);
  });

  it("does not remove conflicting revisions when resolution writes keep conflicting", async () => {
    const id = await createProject();
    await createConflictingRevisions(
      id,
      "2025-02-01T00:00:00.000Z",
      "2025-01-01T00:00:00.000Z",
      { trackedTime: 38 },
      { trackedTime: 40 }
    );
    const conflicted = await database.localDb.get(id, { conflicts: true });
    const db = database.localDb;
    const put = db.put.bind(db);
    let attempts = 0;
    db.put = async () => {
      attempts++;
      throw Object.assign(new Error("Document update conflict"), { name: "conflict", status: 409 });
    };
    try {
      await assert.rejects(database.handleConflict(conflicted), { name: "conflict" });
    } finally {
      db.put = put;
    }
    assert.equal(attempts, 3);
    const unchanged = await db.get(id, { conflicts: true });
    assert.deepEqual(unchanged._conflicts, ["2-aaa"]);
    assert.equal((await db.get(id, { rev: "2-aaa" })).trackedTime, 38);
    assert.equal(unchanged.trackedTime, 40);
  });

  it("keeps the online timer and new counter when divergent databases synchronize", async () => {
    const id = await createProject();
    const hour = 60 * 60 * 1000;
    const local = database.localDb;
    const remote = new PouchDB("remote");
    let feed;
    try {
      const initial = await local.get(id);
      await local.put({ ...initial, trackedTime: 38 * hour, updatedAt: "2025-01-01T00:00:00.000Z" });
      await local.replicate.to(remote);
      const online = await remote.get(id);
      await remote.put({ ...online, trackedTime: 40 * hour, updatedAt: "2025-01-02T00:00:00.000Z" });
      await database.createCounter(id, { name: "Rows" });
      feed = database.onChange(
        () => {},
        () => {}
      );
      database.remoteDb = remote;
      database.sync();
      await waitFor(async () => {
        const localDoc = await local.get(id, { conflicts: true });
        const remoteDoc = await remote.get(id, { conflicts: true });
        return (
          localDoc._rev === remoteDoc._rev &&
          !localDoc._conflicts?.length &&
          !remoteDoc._conflicts?.length &&
          localDoc.counters.length === 1
        );
      });
      const localDoc = await local.get(id, { conflicts: true });
      const remoteDoc = await remote.get(id, { conflicts: true });
      assert.equal(localDoc.trackedTime, 40 * hour);
      assert.equal(remoteDoc.trackedTime, 40 * hour);
      assert.equal(localDoc.counters[0].name, "Rows");
      assert.equal(remoteDoc.counters[0].name, "Rows");
    } finally {
      feed?.cancel();
      database.shutdown();
      await remote.destroy();
    }
  });

  it("uses the revision ID to break timestamp ties", async () => {
    const id = await createProject();
    await createConflictingRevisions(id, "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");
    await database.handleConflict(await database.localDb.get(id, { conflicts: true }));
    const resolved = await database.localDb.get(id, { conflicts: true });
    assert.equal(resolved.name, "Z");
    assert.equal(resolved._conflicts, undefined);
  });

  it("resolves conflicts reported by the live changes feed", async () => {
    const id = await createProject();
    const feed = database.onChange(
      () => {},
      () => {}
    );
    try {
      await createConflictingRevisions(id, "2025-02-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");
      await waitFor(async () => {
        const saved = await database.localDb.get(id, { conflicts: true });
        return saved.name === "A" && !saved._conflicts?.length;
      });
    } finally {
      feed.cancel();
    }
  });

  it("retries a conflicting increment against the latest project revision", async () => {
    const id = await createProject();
    await database.createCounter(id, { name: "Rows" });
    const counterId = (await project(id)).counters[0].id;
    const db = database.localDb;
    const put = db.put.bind(db);
    let injected = false;
    db.put = async (doc, ...args) => {
      if (!injected) {
        injected = true;
        const concurrent = await db.get(id);
        concurrent.counters[0].count.current = 4;
        await put(concurrent);
      }
      return put(doc, ...args);
    };
    try {
      await database.incrementCounter(id, counterId, 2);
    } finally {
      db.put = put;
    }
    assert.ok(injected);
    assert.equal((await project(id)).counters[0].count.current, 6);
  });
});
