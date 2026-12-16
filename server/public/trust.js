// Trusted computers: this browser remembers the access key of computers you choose, so the
// dashboard can connect to them with one click.
//
// What is stored is not the password but the key derived from it, as a non-extractable WebCrypto
// key: page code can use it to answer the computer's challenge, but cannot read its bytes, so it
// cannot be copied out of this browser. The proof still goes straight to the computer, which
// checks it as before; the server never sees the key. Changing the access password on the
// computer makes every stored key stop working.
const DB = 'shackle-trust';
const STORE = 'keys';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

// Keys are kept per account, so two accounts used in one browser never share them.
const id = (account, deviceId) => `${String(account).toLowerCase()}|${deviceId}`;

/** @returns {Promise<{key: CryptoKey, salt: string, iter: number, savedAt: number}|null>} */
export async function getTrusted(account, deviceId) {
  try { return (await tx('readonly', (s) => s.get(id(account, deviceId)))) || null; } catch { return null; }
}

export async function saveTrusted(account, deviceId, record) {
  try { await tx('readwrite', (s) => s.put({ ...record, savedAt: Date.now() }, id(account, deviceId))); return true; } catch { return false; }
}

export async function forgetTrusted(account, deviceId) {
  try { await tx('readwrite', (s) => s.delete(id(account, deviceId))); } catch {}
}

/** Device IDs trusted by this browser for the account. */
export async function trustedIds(account) {
  try {
    const keys = await tx('readonly', (s) => s.getAllKeys());
    const prefix = `${String(account).toLowerCase()}|`;
    return new Set((keys || []).filter((k) => String(k).startsWith(prefix)).map((k) => String(k).slice(prefix.length)));
  } catch {
    return new Set();
  }
}

/** Builds the hooks the viewer uses for one computer. */
export function trustFor(account, deviceId) {
  return {
    get: () => getTrusted(account, deviceId),
    save: (record) => saveTrusted(account, deviceId, record),
    forget: () => forgetTrusted(account, deviceId),
  };
}
