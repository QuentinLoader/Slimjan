import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pool from "../config/db.js";

const sqlUrl = new URL("./migrations/001_payment_transactions.sql", import.meta.url);

export async function ensurePaymentTransactionsTable({ dbPool = pool, logger = console } = {}) {
  try {
    const sql = await fs.readFile(fileURLToPath(sqlUrl), "utf8");
    await dbPool.query(sql);
    logger.info("YouScan billing schema verified (payment_transactions ready)");
  } catch (error) {
    logger.error("Failed to verify payment_transactions schema:", error?.code || error?.message || "unknown");
  }
}
