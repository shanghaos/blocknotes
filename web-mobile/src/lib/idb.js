// 极简 IndexedDB promise 封装（设计 §5.13：离线缓存走 IndexedDB，不依赖 Service Worker）。
// 只有一个对象仓 store；M1 存文档读缓存，M2 的写队列（outbox）复用同一封装。
// 环境不支持（隐私模式异常等）时静默降级为内存 Map，功能不中断。

const DB_NAME = "blocknotes-mobile";
const STORE = "kv";
const DB_VERSION = 1;

let memory = null; // 降级用的内存兜底
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("NO_IDB"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  dbPromise.catch(() => { memory = memory || new Map(); });
  return dbPromise;
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const request = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(request && request.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function memoryFallback() {
  if (!memory) memory = new Map();
  return memory;
}

export async function idbGet(key) {
  try {
    const db = await openDb();
    return await tx(db, "readonly", (store) => store.get(key));
  } catch {
    return memoryFallback().get(key);
  }
}

export async function idbSet(key, value) {
  try {
    const db = await openDb();
    return await tx(db, "readwrite", (store) => store.put(value, key));
  } catch {
    memoryFallback().set(key, value);
  }
}

export async function idbDel(key) {
  try {
    const db = await openDb();
    return await tx(db, "readwrite", (store) => store.delete(key));
  } catch {
    memoryFallback().delete(key);
  }
}

export async function idbClear() {
  try {
    const db = await openDb();
    return await tx(db, "readwrite", (store) => store.clear());
  } catch {
    memoryFallback().clear();
  }
}
