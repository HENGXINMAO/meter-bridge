import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { createGateway } from "./gateway.mjs";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return "http://127.0.0.1:" + server.address().port;
}

async function setup(t, status = 200, spent = 2) {
  let count = 0;
  const url = await listen(
    t,
    http.createServer(async (req, res) => {
      count++;
      req.resume();
      assert.equal(req.headers.authorization, "Bearer private");
      res
        .writeHead(status)
        .end(
          JSON.stringify({
            choices: [{}],
            usage: { completion_tokens: spent },
          }),
        );
    }),
  );
  const base = await listen(
    t,
    createGateway({
      key: "local",
      budget: 5,
      routes: { demo: { url, model: "a", token: "private" } },
    }),
  );
  const headers = { authorization: "Bearer local" };
  const post = (id, extra = {}) =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { ...headers, "idempotency-key": id },
      body: JSON.stringify({
        model: "demo",
        messages: [{ role: "user", content: "Hi" }],
        max_tokens: 4,
        ...extra,
      }),
    });
  const usage = () => fetch(base + "/usage", { headers }).then((r) => r.json());
  return { post, usage, count: () => count, base };
}

test("simultaneous retries do not double charge", async (t) => {
  const { post, usage, count } = await setup(t);
  const results = await Promise.all([post("once"), post("once")]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(count(), 1);
  assert.equal((await usage()).available, 3);
  assert.equal((await post("once", { max_tokens: 2 })).status, 409);
});
test("competing requests cannot overspend", async (t) => {
  const { post, count } = await setup(t);
  const results = await Promise.all([post("a"), post("b")]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 402]);
  assert.equal(count(), 1);
});
test("explicit refusal releases reservation", async (t) => {
  const { post, usage } = await setup(t, 429);
  assert.equal((await post("busy")).status, 502);
  assert.equal((await usage()).available, 5);
});
test("bad usage and unknown failures retain holds", async (t) => {
  for (const [status, spent] of [
    [200, 7],
    [200, null],
    [500, 0],
  ]) {
    const { post, usage } = await setup(t, status, spent);
    assert.equal((await post("held")).status, 502);
    const data = await usage();
    assert.equal(data.available, 1);
    assert.equal(data.breakdown[0].state, "uncertain");
  }
});
test("unsupported requests never reach a model", async (t) => {
  const { base, post, count } = await setup(t);
  assert.equal((await fetch(base + "/usage")).status, 401);
  assert.equal((await post("x", { stream: true })).status, 400);
  assert.equal((await post("x", { model: "toString" })).status, 404);
  assert.equal((await post("x", { max_tokens: 0 })).status, 400);
  assert.equal(count(), 0);
});
