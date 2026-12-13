import type Database from "better-sqlite3";
import { dashNormalizedSql } from "./translationDashes";

/**
 * Where a line's source and English came from: a model's name, or "manual".
 * A write that changes the text without saying where it came from clears the
 * label, so a stale one is never shown. Turning dashes into ASCII keeps it.
 */
export function migrateTextOrigins(db: Database.Database) {
  const cols = db.pragma("table_info(lines)") as { name: string }[];
  if (!cols.some((c) => c.name === "source_by")) db.exec("ALTER TABLE lines ADD COLUMN source_by TEXT NOT NULL DEFAULT ''");
  if (!cols.some((c) => c.name === "body_by")) db.exec("ALTER TABLE lines ADD COLUMN body_by TEXT NOT NULL DEFAULT ''");
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS lines_source_by_reset AFTER UPDATE OF source ON lines
    WHEN NEW.source IS NOT OLD.source AND NEW.source_by IS OLD.source_by AND NEW.source_by != ''
    BEGIN
      UPDATE lines SET source_by='' WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS lines_body_by_reset AFTER UPDATE OF body ON lines
    WHEN NEW.body IS NOT OLD.body AND NEW.body_by IS OLD.body_by AND NEW.body_by != ''
      AND NEW.body IS NOT ${dashNormalizedSql("OLD.body")}
    BEGIN
      UPDATE lines SET body_by='' WHERE id=NEW.id;
    END;
  `);
}
