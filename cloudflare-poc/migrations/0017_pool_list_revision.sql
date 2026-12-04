CREATE TRIGGER workspace_pool_insert_revision AFTER INSERT ON workspace_pool_assignments
BEGIN
  UPDATE workspace_list_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER workspace_pool_delete_revision AFTER DELETE ON workspace_pool_assignments
BEGIN
  UPDATE workspace_list_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER workspace_pool_update_revision AFTER UPDATE ON workspace_pool_assignments
BEGIN
  UPDATE workspace_list_revision SET revision = revision + 1 WHERE id = 1;
END;
