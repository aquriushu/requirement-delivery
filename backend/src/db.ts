import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || join(process.cwd(), ".data");
mkdirSync(dataDir, { recursive: true });

export const db = new DatabaseSync(join(dataDir, "delivery.db"));

db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

addColumnIfMissing("projects", "baseline_branch", "TEXT");
addColumnIfMissing("projects", "verify_branch", "TEXT");
addColumnIfMissing("projects", "workflow_config", "TEXT");

db.exec(`
  CREATE TABLE IF NOT EXISTS requirements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT '立项',
    prd TEXT,
    goal TEXT,
    recon_state TEXT,
    recon_draft TEXT,
    recon_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_requirements_project ON requirements(project_id)");

/** 给已存在的表补列，避免改表结构时要求删库。 */
function addColumnIfMissing(table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (columns.some((item) => item.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

addColumnIfMissing("requirements", "recon_state", "TEXT");
addColumnIfMissing("requirements", "recon_draft", "TEXT");
addColumnIfMissing("requirements", "recon_error", "TEXT");
addColumnIfMissing("requirements", "decision_mode", "TEXT NOT NULL DEFAULT 'balanced'");
addColumnIfMissing("requirements", "clarify_state", "TEXT");
addColumnIfMissing("requirements", "clarify_error", "TEXT");
addColumnIfMissing("requirements", "develop_error", "TEXT");
addColumnIfMissing("requirements", "verify_error", "TEXT");
addColumnIfMissing("requirements", "delivery_error", "TEXT");
addColumnIfMissing("requirements", "kind", "TEXT NOT NULL DEFAULT 'feature'");
addColumnIfMissing("requirements", "ticket", "TEXT");
addColumnIfMissing("requirements", "auto_state", "TEXT");
addColumnIfMissing("requirements", "auto_step", "TEXT");
addColumnIfMissing("requirements", "auto_message", "TEXT");

db.exec(`
  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    question TEXT NOT NULL,
    why TEXT NOT NULL,
    recommendation TEXT,
    answer TEXT,
    authority TEXT NOT NULL DEFAULT 'needs_user_input',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    answered_at TEXT
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_questions_req ON questions(requirement_id, status)");

addColumnIfMissing("questions", "options", "TEXT");

db.exec(`
  CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    authority TEXT NOT NULL,
    source TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_decisions_req ON decisions(requirement_id)");

db.exec(`
  CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_documents_req ON documents(requirement_id, kind, revision)");

db.exec(`
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    result TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_reviews_req ON reviews(requirement_id)");

db.exec(`
  CREATE TABLE IF NOT EXISTS evidences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    result TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_evidences_req ON evidences(requirement_id)");

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS step_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    step TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    error TEXT
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_step_runs_req ON step_runs(requirement_id, step)");

db.exec(`
  CREATE TABLE IF NOT EXISTS quality_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    round INTEGER NOT NULL,
    verdict TEXT NOT NULL,
    summary TEXT NOT NULL,
    issues TEXT NOT NULL DEFAULT '[]',
    reviewer TEXT NOT NULL,
    reviewer_model TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_quality_reviews_req ON quality_reviews(requirement_id, stage)");

db.exec(`
  CREATE TABLE IF NOT EXISTS requirement_supplements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'background',
    section TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec("CREATE INDEX IF NOT EXISTS idx_supplements_req ON requirement_supplements(requirement_id)");
