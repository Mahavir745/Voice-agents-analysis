CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  config_json TEXT NOT NULL,
  group_id TEXT
);

CREATE TABLE IF NOT EXISTS test_cases (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  language TEXT NOT NULL,
  prompt_text TEXT,
  expected_intent TEXT,
  reference_notes TEXT,
  audio_path TEXT,
  t0_ms REAL,
  spec_json TEXT,
  source TEXT NOT NULL DEFAULT 'custom'
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  case_id TEXT,
  provider TEXT NOT NULL,
  repeat_idx INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  batch_id TEXT,
  model TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  config_json TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  turn_idx INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  ttfb_ms REAL,
  total_ms REAL,
  reply_audio_ms REAL,
  interrupt_ms REAL,
  breakdown_json TEXT,
  t0_source TEXT,
  transcript_in TEXT,
  transcript_out TEXT,
  input_audio_path TEXT,
  output_audio_path TEXT,
  usage_json TEXT,
  cost_usd REAL,
  tool_calls_json TEXT,
  error TEXT,
  empty_response INTEGER NOT NULL DEFAULT 0,
  interrupted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  rater TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  naturalness INTEGER,
  pronunciation INTEGER,
  correctness INTEGER,
  instruction_following INTEGER,
  emotional_fit INTEGER,
  note TEXT,
  picked_best INTEGER NOT NULL DEFAULT 0,
  item_key TEXT,
  language_ok INTEGER
);

-- Anonymous handles for blind rating: one row per (rater, item, option). The token reveals nothing.
CREATE TABLE IF NOT EXISTS rating_options (
  token TEXT PRIMARY KEY,
  rater TEXT NOT NULL,
  item_key TEXT NOT NULL,
  position INTEGER NOT NULL,
  turn_id TEXT,
  kind TEXT NOT NULL,
  dir TEXT NOT NULL,
  file TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
