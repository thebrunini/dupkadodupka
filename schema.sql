CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  karma INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS issues (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('pothole', 'garbage_bin')),
  sub_type TEXT NOT NULL,
  severity TEXT DEFAULT 'medium',
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  description TEXT DEFAULT '',
  status TEXT DEFAULT 'open',
  confirmation_count INTEGER DEFAULT 1,
  estimated_size_cm INTEGER DEFAULT 0,
  ml_confidence REAL DEFAULT 0.0,
  reported_by TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_issues_coords ON issues (category, status, lat, lng);

CREATE TABLE IF NOT EXISTS issue_media (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  dhash TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (issue_id) REFERENCES issues(id)
);

CREATE INDEX IF NOT EXISTS idx_media_dhash ON issue_media (dhash);