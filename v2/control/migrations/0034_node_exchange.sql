-- Observations only. Never used to authorize a lease, sale or activation.
CREATE TABLE IF NOT EXISTS node_exchange (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK(stage IN ('policy','health')),
  revision INTEGER NOT NULL,
  observed_ms INTEGER NOT NULL,
  http_status INTEGER NOT NULL CHECK(http_status BETWEEN 100 AND 599),
  PRIMARY KEY(node_id,stage)
) WITHOUT ROWID;
