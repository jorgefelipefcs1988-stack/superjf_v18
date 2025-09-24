// IndexedDB wrapper for storing SQL-like grades without localStorage limits
// Lightweight, no external deps. Designed for browser-only (use client).

export interface GradeRecord {
  id: string;
  testId: string;
  studentId: string;
  studentName: string;
  score: number;
  courseId: string | null;
  sectionId: string | null;
  subjectId: string | null;
  title: string;
  gradedAt: string;
  year: number;
  type: 'tarea' | 'prueba' | 'evaluacion';
  createdAt: string;
  updatedAt: string;
}

export interface ActivityRecord {
  id: string;
  taskType: 'tarea' | 'prueba' | 'evaluacion';
  title: string;
  subjectId: string | null;
  subjectName?: string | null;
  courseId: string | null;
  sectionId: string | null;
  createdAt: string;
  startAt?: string | null;
  openAt?: string | null;
  dueDate?: string | null;
  status?: string | null;
  assignedById?: string | null;
  assignedByName?: string | null;
  year: number;
}

const DB_NAME = 'smart-student-sql';
const STORE = 'grades';
const DB_VERSION = 2;

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('year', 'year', { unique: false });
          store.createIndex('studentId', 'studentId', { unique: false });
          store.createIndex('testId', 'testId', { unique: false });
        }
        if (!db.objectStoreNames.contains('activities')) {
          const act = db.createObjectStore('activities', { keyPath: 'id' });
          act.createIndex('year', 'year', { unique: false });
          act.createIndex('sectionId', 'sectionId', { unique: false });
          act.createIndex('taskType', 'taskType', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => {
        console.warn('IndexedDB open blocked');
      };
    } catch (e) {
      reject(e);
    }
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => Promise<T> | T): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    Promise.resolve(fn(store)).then((result) => {
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }).catch(reject);
  });
}

// Helper específico para el store 'activities'
async function withActivityStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => Promise<T> | T): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    try {
      const tx = db.transaction('activities', mode);
      const store = tx.objectStore('activities');
      Promise.resolve(fn(store)).then((result) => {
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }).catch(reject);
    } catch (e) {
      reject(e);
    }
  });
}

export const sqlDB = {
  async testConnection(): Promise<{ success: boolean }>{
    try {
      await withStore('readonly', () => {});
      return { success: true };
    } catch {
      return { success: false };
    }
  },

  async insertGrades(grades: GradeRecord[]): Promise<{ success: boolean; logs: string[] }>{
    const BATCH = 500; // transactional batches
    let written = 0;
    await withStore('readwrite', async (store) => {
      for (let i = 0; i < grades.length; i++) {
        store.put(grades[i]);
        written++;
        // Optional yield: split large writes across event loop
        if (i > 0 && i % BATCH === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    });
    return { success: true, logs: [`📤 Insertados ${written} registros en IndexedDB`] };
  },

  async deleteGradesByYear(year: number, onProgress?: (deleted: number) => void): Promise<{ success: boolean; deleted: number }>{
    let deleted = 0;
    await withStore('readwrite', async (store) => {
      const idx = store.index('year');
      // Use a cursor to delete lazily
      await new Promise<void>((resolve, reject) => {
        const range = IDBKeyRange.only(year);
        const req = idx.openCursor(range);
        req.onsuccess = () => {
          const cursor = req.result as IDBCursorWithValue | null;
          if (!cursor) return resolve();
          cursor.delete();
          deleted++;
          try { if (onProgress) onProgress(deleted); } catch {}
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
    });
    return { success: true, deleted };
  },

  async clearAllData(): Promise<{ success: boolean; logs: string[] }>{
    await withStore('readwrite', async (store) => { store.clear(); });
    return { success: true, logs: ['🗑️ IndexedDB limpiada'] };
  },

  async countGradesByYear(year: number): Promise<{ count: number; year: number }>{
    const count = await withStore('readonly', async (store) => {
      const idx = store.index('year');
      return await new Promise<number>((resolve, reject) => {
        const req = idx.count(IDBKeyRange.only(year));
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => reject(req.error);
      });
    });
    return { count, year };
  },

  async countAllGrades(): Promise<{ total: number }>{
    const total = await withStore('readonly', async (store) => {
      return await new Promise<number>((resolve, reject) => {
        const req = store.count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => reject(req.error);
      });
    });
    return { total };
  },

  async getGradesByYear(year: number): Promise<{ grades: GradeRecord[] }>{
    const grades = await withStore('readonly', async (store) => {
      const idx = store.index('year');
      const out: GradeRecord[] = [];
      await new Promise<void>((resolve, reject) => {
        const req = idx.openCursor(IDBKeyRange.only(year));
        req.onsuccess = () => {
          const cursor = req.result as IDBCursorWithValue | null;
          if (!cursor) return resolve();
          out.push(cursor.value as GradeRecord);
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
      return out;
    });
    return { grades };
  }
  ,
  async insertActivities(activities: ActivityRecord[]): Promise<{ success: boolean; logs: string[] }>{
    const BATCH = 500;
    let written = 0;
    await withActivityStore('readwrite', async (actStore) => {
      for (let i = 0; i < activities.length; i++) {
        actStore.put(activities[i]);
        written++;
        if (i > 0 && i % BATCH === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    });
    return { success: true, logs: [`📤 Insertadas ${written} actividades en IndexedDB`] };
  },
  async getActivitiesByYear(year: number): Promise<{ activities: ActivityRecord[] }>{
    const activities = await withActivityStore('readonly', async (actStore) => {
      const idx = actStore.index('year');
      const out: ActivityRecord[] = [];
      await new Promise<void>((resolve, reject) => {
        const req = idx.openCursor(IDBKeyRange.only(year));
        req.onsuccess = () => {
          const cursor = req.result as IDBCursorWithValue | null;
          if (!cursor) return resolve();
          out.push(cursor.value as ActivityRecord);
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
      return out;
    });
    return { activities };
  },
  async deleteActivitiesByYear(year: number, onProgress?: (deleted: number) => void): Promise<{ success: boolean; deleted: number }>{
    let deleted = 0;
    await withActivityStore('readwrite', async (actStore) => {
      const idx = actStore.index('year');
      await new Promise<void>((resolve, reject) => {
        const req = idx.openCursor(IDBKeyRange.only(year));
        req.onsuccess = () => {
          const cursor = req.result as IDBCursorWithValue | null;
          if (!cursor) return resolve();
          cursor.delete();
          deleted++;
          try { if (onProgress) onProgress(deleted); } catch {}
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
    });
    return { success: true, deleted };
  }
};
