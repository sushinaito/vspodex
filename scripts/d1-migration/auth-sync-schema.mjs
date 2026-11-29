// Empty private control tables: no default runtime activation or imported public changes.
export const authSyncSchemaStatements=[
 {sql:`CREATE TABLE app_auth_sync_control(id INTEGER PRIMARY KEY CHECK(id=1),source_id TEXT NOT NULL,namespace TEXT NOT NULL,generation TEXT NOT NULL,snapshot_id TEXT NOT NULL,catalog_hash TEXT NOT NULL,manifest TEXT NOT NULL CHECK(json_valid(manifest)),phase TEXT NOT NULL CHECK(phase IN ('closed','identity-ready')))`},
 {sql:`CREATE TABLE app_auth_delivery_receipt(generation TEXT NOT NULL,event_id TEXT NOT NULL,source_id TEXT NOT NULL,namespace TEXT NOT NULL,auth_id TEXT NOT NULL,created_at TEXT NOT NULL,barrier_operation_id TEXT NOT NULL REFERENCES app_auth_identity_tombstone(operation_id),PRIMARY KEY(generation,event_id))`},
 {sql:`CREATE TRIGGER app_auth_receipt_immutable_update BEFORE UPDATE ON app_auth_delivery_receipt BEGIN SELECT RAISE(ABORT,'Auth receipt is immutable'); END`},
 {sql:`CREATE TRIGGER app_auth_receipt_immutable_delete BEFORE DELETE ON app_auth_delivery_receipt BEGIN SELECT RAISE(ABORT,'Auth receipt is immutable'); END`},
 {sql:`CREATE TRIGGER app_auth_receipt_insert BEFORE INSERT ON app_auth_delivery_receipt BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_auth_sync_control WHERE id=1 AND source_id=NEW.source_id AND namespace=NEW.namespace AND generation=NEW.generation) THEN RAISE(ABORT,'Auth delivery binding mismatch') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=NEW.auth_id AND operation_id=NEW.barrier_operation_id) THEN RAISE(ABORT,'Auth barrier proof mismatch') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM app_auth_delivery_receipt WHERE generation=NEW.generation AND event_id=NEW.event_id AND (source_id<>NEW.source_id OR namespace<>NEW.namespace OR auth_id<>NEW.auth_id OR created_at<>NEW.created_at OR barrier_operation_id<>NEW.barrier_operation_id)) THEN RAISE(ABORT,'Auth event identity conflict') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM app_auth_delivery_receipt WHERE generation=NEW.generation AND event_id=NEW.event_id) THEN RAISE(IGNORE) END;
 END`},
];
