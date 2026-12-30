import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createGateway } from "./gateway.mjs";

function ledger(t) {
  const dir = mkdtempSync(join(tmpdir(), "meter-bridge-"));
  const file = join(dir, "meter.sqlite");
  const servers = [];
  t.after(async () => {
    for (const server of servers.reverse()) {
      await new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./reconcile.mjs", import.meta.url)),
        file,
        ...args,
      ],
      {
        encoding: "utf8",
      },
    );
  return { file, run, servers };
}

async function listen(servers, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return "http://127.0.0.1:" + server.address().port;
}

test("a confirmed receipt releases only unused capacity and preserves deduplication", async (t) => {
  const { file, run, servers } = ledger(t);
  let calls = 0;
  const url = await listen(
    servers,
    http.createServer((req, res) => {
      calls++;
      req.resume();
      res.writeHead(503).end();
    }),
  );
  const base = await listen(
    servers,
    createGateway({
      file,
      budget: 5,
      key: "local",
      routes: { demo: { url, model: "echo" } },
    }),
  );
  const headers = { authorization: "Bearer local", "idempotency-key": "once" };
  const post = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "demo",
        messages: [{ role: "user", content: "hello" }],
        max_tokens: 4,
      }),
    });
  const available = async () => {
    const usage = await fetch(base + "/usage", { headers });
    return (await usage.json()).available;
  };
  assert.equal((await post()).status, 502);
  assert.equal(await available(), 1);
  const result = run("once", "2", "ticket-7");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    id: "once",
    reserved: 4,
    charged: 2,
    released: 2,
    applied: true,
  });
  const retry = JSON.parse(run("once", "2", "ticket-7").stdout);
  assert.equal(retry.applied, false);
  assert.equal(retry.released, 0);
  assert.equal(run("once", "1", "ticket-7").status, 1);
  assert.equal(run("once", "2", "ticket-8").status, 1);
  assert.equal(await available(), 3);
  assert.equal((await post()).status, 409);
  assert.equal(calls, 1);
});

test("nothing creates a missing ledger or changes an ineligible row", (t) => {
  const { file, run } = ledger(t);
  assert.equal(run("x", "0", "ref-1").status, 1);
  assert.equal(existsSync(file), false);
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "CREATE TABLE calls(id TEXT PRIMARY KEY, state TEXT, units INTEGER)",
    );
    const add = db.prepare("INSERT INTO calls VALUES(?,?,?)");
    for (const state of ["active", "rejected", "settled", "uncertain"])
      add.run(state, state, state === "rejected" ? 0 : 4);
    const snapshot = () => db.prepare("SELECT * FROM calls ORDER BY id").all();
    const before = snapshot();
    for (const id of ["missing", "active", "settled", "rejected"])
      assert.equal(run(id, "0", "ref-1").status, 1);
    for (const amount of ["5", "-1", "1.5", "1e0", "", "9007199254740993"])
      assert.equal(run("uncertain", amount, "ref-1").status, 1);
    assert.equal(run("uncertain", "0").status, 1);
    assert.equal(run("uncertain", "0", " ").status, 1);
    assert.deepEqual(snapshot(), before);
    assert.equal(run("uncertain", "0", "ref-1").status, 0);
    assert.equal(
      db.prepare("SELECT units FROM calls WHERE id='uncertain'").get().units,
      0,
    );
    const audit = db.prepare("SELECT * FROM reconciliations").all();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].receipt, "ref-1");
    assert.equal(audit[0].reserved, 4);
    assert.equal(audit[0].charged, 0);
    add.run("retry", "uncertain", 4);
    db.exec(`CREATE TRIGGER fail_update BEFORE UPDATE ON calls
             BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
    assert.equal(run("retry", "3", "ref-2").status, 1);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM reconciliations").get().n,
      1,
    );
    assert.equal(
      db.prepare("SELECT state FROM calls WHERE id='retry'").get().state,
      "uncertain",
    );
    db.exec("DROP TRIGGER fail_update");
    assert.equal(run("retry", "3", "ref-2").status, 0);
  } finally {
    db.close();
  }
});
