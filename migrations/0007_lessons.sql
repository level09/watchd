-- What an agent keeps between runs, each entry citing its source: 'owner' or the verdict ids it follows from.
-- The old free-form memory table is no longer read or written; it stays for the owner to copy from.
CREATE TABLE lessons (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  area TEXT NOT NULL CHECK (area IN ('preferences', 'lessons')),
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX lessons_agent ON lessons (agent, id);
