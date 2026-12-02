// Background Service Worker — релей, буфер, черновик теста (этап 2),
// коллектор прогонов и запись в IndexedDB (этап 4).

importScripts('db.js');

const stateByTab = new Map(); // tabId -> { recording, paused, test, currentRun }

function tabState(tabId) {
  if (!stateByTab.has(tabId)) {
    stateByTab.set(tabId, {
      recording: false,
      paused: false,
      test: { test_id: crypto.randomUUID(), name: 'Новый тест', steps: [] },
      currentRun: null,
    });
  }
  return stateByTab.get(tabId);
}

// Эффективный флаг для content script: запись идёт, если включена и не на паузе (п. 6.7)
function effectiveRecording(st) {
  return st.recording && !st.paused;
}

function withActiveTab(fn, sendResponse) {
  chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
    const tab = tabs[0];
    if (!tab) {
      sendResponse({ ok: false, reason: 'no active tab' });
      return;
    }
    sendResponse(fn(tabState(tab.id), tab.id));
  });
}

// Открытие Side Panel по клику на иконку расширения
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error('[qa-bg] setPanelBehavior:', err));

// Очистка состояния закрытой вкладки
chrome.tabs.onRemoved.addListener((tabId) => stateByTab.delete(tabId));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // --- от content script ---
  if (msg.type === 'qa:step' && sender.tab) {
    const st = tabState(sender.tab.id);
    if (effectiveRecording(st)) {
      st.test.steps.push(msg.step);
      // Переслать в панель (если открыта)
      chrome.runtime.sendMessage({ type: 'qa:panel-step-added', step: msg.step }).catch(() => {});
      sendResponse({ ok: true, buffered: st.test.steps.length });
    } else {
      sendResponse({ ok: false, reason: 'not recording' });
    }
    return true;
  }

  if (msg.type === 'qa:content-ready' && sender.tab) {
    // content script при загрузке страницы спрашивает состояние
    sendResponse({ recording: effectiveRecording(tabState(sender.tab.id)) });
    return true;
  }

  // --- от панели ---
  if (msg.type === 'qa:panel-get-state') {
    withActiveTab((st) => ({ recording: st.recording, paused: st.paused, test: st.test }), sendResponse);
    return true;
  }

  if (msg.type === 'qa:panel-set-recording') {
    withActiveTab((st, tabId) => {
      st.recording = !!msg.recording;
      chrome.tabs
        .sendMessage(tabId, { type: 'qa:set-recording', recording: effectiveRecording(st) })
        .catch(() => {});
      return { ok: true, recording: st.recording, paused: st.paused };
    }, sendResponse);
    return true;
  }

  if (msg.type === 'qa:panel-set-paused') {
    withActiveTab((st, tabId) => {
      st.paused = !!msg.paused;
      chrome.tabs
        .sendMessage(tabId, { type: 'qa:set-recording', recording: effectiveRecording(st) })
        .catch(() => {});
      return { ok: true, recording: st.recording, paused: st.paused };
    }, sendResponse);
    return true;
  }

  // Черновик теста целиком (test_id + имя + шаги после правок/удалений/перетаскивания)
  if (msg.type === 'qa:panel-sync-test') {
    withActiveTab((st) => {
      st.test = { test_id: msg.test_id || st.test.test_id, name: msg.name, steps: msg.steps || [] };
      return { ok: true };
    }, sendResponse);
    return true;
  }

  if (msg.type === 'qa:panel-clear-steps') {
    withActiveTab((st) => {
      st.test.steps = [];
      return { ok: true };
    }, sendResponse);
    return true;
  }

  // --- плеер (этап 3): команды из панели → content script ---
  if (msg.type === 'qa:panel-run-test') {
    withActiveTab((st, tabId) => {
      // Коллектор прогона (этап 4): собираем результаты для записи в runs
      st.currentRun = {
        run_id: crypto.randomUUID(),
        test_id: st.test.test_id,
        started_at: new Date().toISOString(),
        results: [],
      };
      chrome.tabs
        .sendMessage(tabId, { type: 'qa:run-test', steps: st.test.steps, strategy: msg.strategy || 'stop' })
        .catch(() => {});
      return { ok: true };
    }, sendResponse);
    return true;
  }

  if (msg.type === 'qa:panel-run-step') {
    withActiveTab((st, tabId) => {
      st.currentRun = null; // одиночный шаг не пишем в историю
      chrome.tabs.sendMessage(tabId, { type: 'qa:run-step', step: msg.step }).catch(() => {});
      return { ok: true };
    }, sendResponse);
    return true;
  }

  // Кнопки перевыбора/проверки: content script отвечает асинхронно
  if (msg.type === 'qa:panel-mark-assert' || msg.type === 'qa:panel-mark-tooltip' || msg.type === 'qa:panel-repick') {
    chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
      const tab = tabs[0];
      if (!tab) return sendResponse({ ok: false, reason: 'no active tab' });
      const contentType =
        msg.type === 'qa:panel-mark-assert'
          ? 'qa:mark-assert'
          : msg.type === 'qa:panel-mark-tooltip'
          ? 'qa:mark-tooltip'
          : 'qa:repick';
      chrome.tabs
        .sendMessage(tab.id, { type: contentType, step: msg.step })
        .then((resp) => sendResponse(resp || { ok: false, reason: 'no response' }))
        .catch((err) => sendResponse({ ok: false, reason: String(err) }));
    });
    return true;
  }

  // --- результаты прогона от content script → коллектор + в панель ---
  if (msg.type === 'qa:step-result' && sender.tab) {
    const st = tabState(sender.tab.id);
    if (st.currentRun) st.currentRun.results.push(msg.result);
    chrome.runtime.sendMessage({ type: 'qa:panel-step-result', result: msg.result }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'qa:run-done' && sender.tab) {
    const st = tabState(sender.tab.id);
    if (st.currentRun) {
      // Запись прогона в IndexedDB (п. 7.5): короткая транзакция, SW может быть выгружен
      const run = {
        ...st.currentRun,
        duration_ms: msg.summary.duration_ms,
        summary: msg.summary,
      };
      st.currentRun = null;
      qaAddRun(run).catch((err) => console.error('[qa-bg] qaAddRun:', err));
    }
    chrome.runtime.sendMessage({ type: 'qa:panel-run-done', summary: msg.summary }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }
});
