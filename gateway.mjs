import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const abort = (code, message) => {
  throw Object.assign(new Error(message), { code });
};
function reply(res, code, value) {
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(value));
}

export function createGateway({
  key,
  routes,
  file = ":memory:",
  budget = 10000,
  timeout = 8000,
}) {
  if (!key || !Number.isSafeInteger(budget) || budget < 1)
    throw Error("Set key and positive budget");
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;" +
      "CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, digest TEXT, model TEXT, state TEXT, units INTEGER)",
  );
  const totals = db.prepare(
    "SELECT state, count(*) AS requests, sum(units) AS units FROM calls GROUP BY state",
  );
  const spend = db.prepare("SELECT coalesce(sum(units),0) AS units FROM calls");
  const get = db.prepare("SELECT digest, state FROM calls WHERE id=?");
  const add = db.prepare("INSERT INTO calls VALUES(?,?,?,'active',?)");
  const finish = db.prepare(
    "UPDATE calls SET state=?, units=? WHERE id=? AND state='active'",
  );
  function reserve(id, digest, model, cap) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = get.get(id);
      if (row)
        abort(
          409,
          row.digest === digest
            ? "duplicate request: " + row.state
            : "key reused with different body",
        );
      if (cap > budget - spend.get().units) abort(402, "insufficient capacity");
      add.run(id, digest, model, cap);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== "Bearer " + key)
        abort(401, "authentication required");
      if (req.method === "GET" && req.url === "/usage") {
        return reply(res, 200, {
          budget,
          available: budget - spend.get().units,
          breakdown: totals.all(),
        });
      }
      if (req.method !== "POST" || req.url !== "/v1/chat/completions")
        abort(404, "unknown route");
      const id = req.headers["idempotency-key"] ?? randomUUID();
      if (!/^[\w.-]{1,100}$/.test(id)) abort(400, "invalid idempotency key");
      res.setHeader("x-request-id", id);
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 65536) abort(413, "body exceeds 64 KiB");
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        abort(400, "malformed JSON");
      }
      if (
        !Array.isArray(data?.messages) ||
        data.messages.length === 0 ||
        !data.messages.every(
          (m) =>
            ["user", "assistant", "system"].includes(m?.role) &&
            typeof m.content === "string",
        )
      )
        abort(400, "expected text messages");
      if (data.stream) abort(400, "streaming is not supported");
      const alias = data.model;
      if (typeof alias !== "string" || !Object.hasOwn(routes, alias))
        abort(404, "unknown model");
      const { url, model, token } = routes[alias];
      const cap = data.max_tokens ?? 128;
      if (!Number.isSafeInteger(cap) || cap < 1 || cap > 4096)
        abort(400, "invalid max_tokens");
      const digest = createHash("sha256").update(raw).digest("hex");
      reserve(id, digest, alias, cap);
      let output, units;
      try {
        const headers = {
          "content-type": "application/json",
          "x-request-id": id,
        };
        if (token) headers.authorization = "Bearer " + token;
        const upstream = await fetch(url, {
          method: "POST",
          redirect: "error",
          headers,
          body: JSON.stringify({
            model,
            messages: data.messages,
            max_tokens: cap,
            stream: false,
          }),
          signal: AbortSignal.timeout(timeout),
        });
        if (!upstream.ok) {
          await upstream.body?.cancel();
          if ([400, 401, 403, 404, 422, 429].includes(upstream.status)) {
            finish.run("rejected", 0, id);
            return reply(res, 502, {
              error: { message: "provider rejected request" },
            });
          }
          throw Error("ambiguous failure");
        }
        output = await upstream.json();
        units = output?.usage?.completion_tokens;
        if (
          !Array.isArray(output?.choices) ||
          !output.choices.length ||
          !Number.isSafeInteger(units) ||
          units < 0 ||
          units > cap
        )
          throw Error("missing or invalid usage");
      } catch {
        // The provider may have completed the request. Retain the hold for reconciliation.
        finish.run("uncertain", cap, id);
        abort(502, "provider outcome uncertain, capacity held for review");
      }
      finish.run("settled", units, id);
      reply(res, 200, { ...output, model: alias });
    } catch (e) {
      const status =
        Number.isInteger(e.code) && e.code >= 400 && e.code < 600
          ? e.code
          : 500;
      reply(res, status, {
        error: { message: status === 500 ? "gateway error" : e.message },
      });
    }
  });
  server.on("close", () => db.close());
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const env = process.env;
  const routes = {
    demo: { url: "http://127.0.0.1:8081/v1/chat/completions", model: "echo" },
  };
  if (env.MODEL_URL && env.MODEL_ID)
    routes.remote = {
      url: env.MODEL_URL,
      model: env.MODEL_ID,
      token: env.MODEL_TOKEN,
    };
  createGateway({
    key: env.GATEWAY_KEY,
    routes,
    file: "meter.sqlite",
    budget: Number(env.BUDGET || 10000),
  }).listen(8080, "127.0.0.1", () =>
    console.log("Gateway at http://127.0.0.1:8080"),
  );
}
