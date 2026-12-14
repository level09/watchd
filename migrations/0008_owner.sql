-- Who the reports are for, in the owner's words. Each save adds a row: the newest is current, the rest is its history.
CREATE TABLE owner (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
