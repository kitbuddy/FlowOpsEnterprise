import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pool } from "../database/pool";

async function runMigrations(): Promise<void> {
  const migrationsDirectory = join(process.cwd(), "migrations");
  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  for (const version of migrationFiles) {
    const applied = await pool.query(
      "SELECT 1 FROM schema_migrations WHERE version = $1",
      [version]
    );
    if (applied.rowCount) {
      console.log(`Skipping already applied migration ${version}`);
      continue;
    }

    const sql = await readFile(join(migrationsDirectory, version), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
      await client.query("COMMIT");
      console.log(`Applied migration ${version}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

runMigrations()
  .catch((error: unknown) => {
    console.error("Database migrations failed", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
