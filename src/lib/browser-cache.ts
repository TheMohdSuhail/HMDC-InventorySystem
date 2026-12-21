/**
 * Keeps the last loaded workspace in this browser so the app opens at once while
 * fresh data loads. IndexedDB is used because localStorage is small and holds the
 * unsent sales scans, which must never run out of space.
 *
 * Every function fails quietly: without storage the app simply loads as usual.
 */
const DB_NAME = "herbal-maza-cache";
const STORE = "workspace";
const KEY = "latest";
const MAX_AGE_MS = 12 * 60 * 60 * 1000; // Same as the login session.

type Entry<T> = { userId: string; at: number; data: T };

async function withStore<R>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<R>,
): Promise<R | null> {
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(STORE);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<R>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = action(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** The saved workspace of this user, unless it is missing, too old or someone else's. */
export async function readWorkspaceCache<T>(userId: string) {
  const entry = await withStore<Entry<T> | undefined>("readonly", (s) =>
    s.get(KEY),
  );
  return entry && entry.userId === userId && Date.now() - entry.at < MAX_AGE_MS
    ? entry
    : null;
}

export async function saveWorkspaceCache<T>(userId: string, data: T) {
  await withStore("readwrite", (s) =>
    s.put({ userId, at: Date.now(), data } satisfies Entry<T>, KEY),
  );
}

/** Removes saved business data from this browser; called on logout and at login. */
export async function clearWorkspaceCache() {
  await withStore("readwrite", (s) => s.clear());
}
