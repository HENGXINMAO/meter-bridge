import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

function reconcile(args) {
  const [file, id, amount, receipt] = args;
  if (
    args.length !== 4 ||
    !/^[\w.-]{1,100}$/.test(id) ||
    !/^(0|[1-9][0-9]*)$/.test(amount) ||
    !Number.isSafeInteger(Number(amount)) ||
    !/^[\w.-]{1,100}$/.test(receipt)
  )
    throw Error(
      "Usage: node reconcile.mjs LEDGER REQUEST_ID CONFIRMED_TOKENS RECEIPT_ID",
    );
  if (!statSync(file).isFile()) throw Error("Expected a ledger file");
  const charged = Number(amount);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    const row = db.prepare("SELECT state, units FROM calls WHERE id=?").get(id);
    if (!row) throw Error("Unknown request");
    db.exec(`CREATE TABLE IF NOT EXISTS reconciliations(
      id TEXT PRIMARY KEY REFERENCES calls(id),
      receipt TEXT NOT NULL,
      reserved INTEGER NOT NULL,
      charged INTEGER NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    const prior = db
      .prepare("SELECT * FROM reconciliations WHERE id=?")
      .get(id);
    if (prior) {
      if (
        prior.receipt !== receipt ||
        prior.charged !== charged ||
        row.state !== "settled" ||
        row.units !== charged
      )
        throw Error("Conflicting settlement");
      db.exec("COMMIT");
      return {
        id,
        reserved: prior.reserved,
        charged,
        released: 0,
        applied: false,
      };
    }
    if (row.state !== "uncertain")
      throw Error("Only uncertain holds can be settled");
    if (charged > row.units)
      throw Error("Confirmed usage exceeds the reservation");
    db.prepare(
      "INSERT INTO reconciliations(id,receipt,reserved,charged) VALUES(?,?,?,?)",
    ).run(id, receipt, row.units, charged);
    db.prepare("UPDATE calls SET state='settled', units=? WHERE id=?").run(
      charged,
      id,
    );
    db.exec("COMMIT");
    return {
      id,
      reserved: row.units,
      charged,
      released: row.units - charged,
      applied: true,
    };
  } finally {
    // Closing SQLite rolls back any uncommitted audit and balance changes together.
    db.close();
  }
}

try {
  console.log(JSON.stringify(reconcile(process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
