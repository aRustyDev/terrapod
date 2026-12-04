CREATE TABLE workspace_list_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL
);

INSERT INTO workspace_list_revision VALUES (1, 0);

CREATE TRIGGER workspace_list_insert
AFTER INSERT ON workspaces
BEGIN
  UPDATE workspace_list_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER workspace_list_update
AFTER UPDATE ON workspaces
BEGIN
  UPDATE workspace_list_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER workspace_list_delete
AFTER DELETE ON workspaces
BEGIN
  UPDATE workspace_list_revision SET revision = revision + 1 WHERE id = 1;
END;
