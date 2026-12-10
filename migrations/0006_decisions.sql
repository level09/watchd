-- Report items become decisions: approved (do it), rejected (it matters, the proposed action is wrong), noise. acted reads as approved.
CREATE TABLE verdicts_v2 (
  run_id INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  item INTEGER NOT NULL CHECK (item >= 1),
  verdict TEXT NOT NULL CHECK (verdict IN ('approved', 'rejected', 'noise')),
  title TEXT NOT NULL,
  note TEXT,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (run_id, item)
);
INSERT INTO verdicts_v2 SELECT run_id, item, CASE verdict WHEN 'acted' THEN 'approved' ELSE verdict END, title, note, at FROM verdicts;
DROP TABLE verdicts;
ALTER TABLE verdicts_v2 RENAME TO verdicts;
