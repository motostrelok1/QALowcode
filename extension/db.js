// QA Recorder — общий модуль хранилища (этап 4)
// Используется и background SW (importScripts), и панелью (<script>).
// Одна БД `qa-recorder`: stores tests / runs / screenshots (скриншоты — этап 5e).
// Background SW в MV3 выгружается, поэтому БД открывается на каждую операцию (короткие транзакции).

const QA_DB_NAME = 'qa-recorder';
const QA_DB_VERSION = 1;

function qaOpenDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(QA_DB_NAME, QA_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('tests')) {
        db.createObjectStore('tests', { keyPath: 'test_id' });
      }
      if (!db.objectStoreNames.contains('runs')) {
        const runs = db.createObjectStore('runs', { keyPath: 'run_id' });
        runs.createIndex('by_test', 'test_id');
      }
      if (!db.objectStoreNames.contains('screenshots')) {
        db.createObjectStore('screenshots', { keyPath: 'screenshot_id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function qaDone(db, tx, result) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => {
      db.close();
      resolve(result);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function qaPutTest(test) {
  const db = await qaOpenDB();
  const tx = db.transaction('tests', 'readwrite');
  test.updated_at = new Date().toISOString();
  tx.objectStore('tests').put(test);
  return qaDone(db, tx, test);
}

async function qaGetTest(testId) {
  const db = await qaOpenDB();
  const tx = db.transaction('tests', 'readonly');
  const req = tx.objectStore('tests').get(testId);
  return qaDone(
    db,
    tx,
    await new Promise((res, rej) => {
      req.onsuccess = () => res(req.result || null);
      req.onerror = () => rej(req.error);
    })
  );
}

async function qaListTests() {
  const db = await qaOpenDB();
  const tx = db.transaction('tests', 'readonly');
  const req = tx.objectStore('tests').getAll();
  const all = await new Promise((res, rej) => {
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
  all.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  return qaDone(db, tx, all);
}

async function qaDeleteTest(testId) {
  const db = await qaOpenDB();
  const tx = db.transaction(['tests', 'runs'], 'readwrite');
  tx.objectStore('tests').delete(testId);
  // Чистим прогоны теста заодно
  const idx = tx.objectStore('runs').index('by_test');
  const req = idx.getAll(testId);
  await new Promise((res, rej) => {
    req.onsuccess = () => {
      for (const run of req.result || []) tx.objectStore('runs').delete(run.run_id);
      res();
    };
    req.onerror = () => rej(req.error);
  });
  return qaDone(db, tx, true);
}

async function qaAddRun(run) {
  const db = await qaOpenDB();
  const tx = db.transaction('runs', 'readwrite');
  tx.objectStore('runs').put(run);
  return qaDone(db, tx, run);
}

async function qaListRunsForTest(testId) {
  const db = await qaOpenDB();
  const tx = db.transaction('runs', 'readonly');
  const req = tx.objectStore('runs').index('by_test').getAll(testId);
  const all = await new Promise((res, rej) => {
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
  all.sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')));
  return qaDone(db, tx, all);
}

async function qaGetLastRun(testId) {
  const runs = await qaListRunsForTest(testId);
  return runs[0] || null;
}

// --- скриншоты (этап 5e): blob отдельно от документа теста, по ссылке ---

async function qaPutScreenshot(doc) {
  const db = await qaOpenDB();
  const tx = db.transaction('screenshots', 'readwrite');
  tx.objectStore('screenshots').put(doc);
  return qaDone(db, tx, doc);
}

async function qaGetScreenshot(id) {
  const db = await qaOpenDB();
  const tx = db.transaction('screenshots', 'readonly');
  const req = tx.objectStore('screenshots').get(id);
  return qaDone(
    db,
    tx,
    await new Promise((res, rej) => {
      req.onsuccess = () => res(req.result || null);
      req.onerror = () => rej(req.error);
    })
  );
}
