-- The owner's mark on one report item; an agent's recent marks steer its analyst.
CREATE TABLE verdicts (
  run_id INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  item INTEGER NOT NULL CHECK (item >= 1), -- nth item heading of the report; 1 for a report without headings
  verdict TEXT NOT NULL CHECK (verdict IN ('acted', 'noise')),
  title TEXT NOT NULL,                     -- the heading as written, so the analyst reads it without the report
  note TEXT,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (run_id, item)
);
