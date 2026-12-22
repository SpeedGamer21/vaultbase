// Pure rules for picking restore points (no database access, unit-tested).

/**
 * Can a point-in-time restore stop inside this artifact? Binlog/oplog slices and SQL Server log backups can;
 * a SQL Server differential cannot (RESTORE … STOPAT only applies to log backups).
 */
export function stopsInside(snap) {
  if (snap.backup_type === 'full' || snap.backup_type === 'snapshot') return false;
  if (snap.meta?.format === 'mssql-native') return snap.meta?.kind === 'log';
  return true;
}

/**
 * Can this restore point be restored under another database name? Native MySQL/MariaDB and MongoDB chains replay
 * logs that name the original database, so only their full backups can (delta, logical and SQL Server chains can).
 */
export function restorableElsewhere(snap, requiresSameName) {
  if (['pg-physical', 'physical'].includes(snap.meta?.format)) return false; // rebuilds a data directory instead
  if (requiresSameName && snap.method === 'native' && snap.backup_type !== 'full') return false;
  return true;
}
