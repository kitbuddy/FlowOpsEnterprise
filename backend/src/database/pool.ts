import { Pool } from "pg";

function getPositiveInteger(name: string, defaultValue: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return defaultValue;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return parsed;
}

export const pool = new Pool({
  host: process.env.PGHOST ?? "yugabyte",
  port: getPositiveInteger("PGPORT", 5433),
  user: process.env.PGUSER ?? "yugabyte",
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE ?? "yugabyte",
  max: getPositiveInteger("PGPOOL_MAX", 10),
  idleTimeoutMillis: getPositiveInteger("PG_IDLE_TIMEOUT_MS", 30_000),
  connectionTimeoutMillis: getPositiveInteger("PG_CONNECTION_TIMEOUT_MS", 5_000)
});

pool.on("error", (error) => {
  console.error("Unexpected error from an idle PostgreSQL client", error);
});
