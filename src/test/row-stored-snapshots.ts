/**
 * Stands in for `db.select` in a database double whose snapshots hold their
 * units as `review_unit` rows: the lookup of the snapshots read from versions
 * finds none, so units are read from the double's rows.
 */
export function rowStoredSnapshotLookup() {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: async () => [],
  };
  return () => chain;
}
