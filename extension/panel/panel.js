// QA Recorder — Side Panel
// этап 2: список и карточка; этап 3: запуск и лог; этап 4: хранилище, список тестов, импорт/экспорт.

const $ = (sel) => document.querySelector(sel);

// ---------- модель теста (живёт в панели, зеркалится в background и IndexedDB) ----------

let testId = null;
let testName = 'Новый тест';
let steps = [];
let recording = false;
let paused = false;
let running = false;
let selectedId = null;
let syncTimer = null;

const FORMAT_VERSION = '0.2';
const SUPPORTED_VERSIONS = ['0.1', '0.2'];

const ACTION_ICON = { click: '🖱', hover: '👆', input: '⌨', type: '⌨', wait: '⏳', assert: '✔', assert_tooltip: '💬' };
const iconOf = (a) => ACTION_ICON[a] || '•';

// Фазы резолва (п. 8.2): 🔍 обычный резолв, ⚡ по тегу, 🔄⚠️ ре-резолв
const PHASE_ICON = { resolve: '🔍', by_tag: '⚡', re_resolve: '🔄' };

function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => null);
}

// Перенумерация order с шагом 10 (п. 3 схемы: 10, 20, 30…)
function renumber() {
  steps.forEach((s, i) => {
    s.order = (i + 1) * 10;
  });
}

function testDoc() {
  return { test_id: testId, name: testName, steps, updated_at: new Date().toISOString() };
}

// Синк в background + автосохранение в IndexedDB (этап 4), с задержкой от спама клавиш
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    send({ type: 'qa:panel-sync-test', test_id: testId, name: testName, steps });
    qaPutTest(testDoc()).catch((err) => logLine('⚠ Ошибка сохранения: ' + err));
  }, 300);
}

// ---------- рендер: список шагов (с группировкой цепочек, п. 8.4) ----------

const expandedGroups = new Set(); // group_id — развёрнутые вручную цепочки (по умолчанию свёрнуты)

function renderList() {
  const ul = $('#step-list');
  ul.innerHTML = '';
  $('#counter').textContent = String(steps.length);

  let i = 0;
  while (i < steps.length) {
    const s = steps[i];

    if (s.group_id && i + 1 < steps.length && steps[i + 1].group_id === s.group_id) {
      // Группа: собрать подряд идущие шаги с тем же group_id
      const groupId = s.group_id;
      let j = i;
      while (j < steps.length && steps[j].group_id === groupId) j++;
      const groupSteps = steps.slice(i, j);

      // Авторазворот при провале внутри группы (п. 8.4)
      const hasFail = groupSteps.some((x) => x.last_result && x.last_result.status === 'fail');
      const collapsed = !expandedGroups.has(groupId) && !hasFail;

      const header = document.createElement('li');
      header.className = 'group-header';
      if (hasFail) header.classList.add('run-fail');
      header.innerHTML =
        `<span class="num">${i + 1}–${j}</span>` +
        `<span class="icon">${collapsed ? '▸' : '▾'}</span>` +
        `<span class="lbl">Цепочка · ${groupSteps.length} шагов</span>`;
      header.title = 'Цепочка меню (п. 6.3) — нажмите, чтобы свернуть/развернуть';
      header.addEventListener('click', () => {
        if (expandedGroups.has(groupId)) expandedGroups.delete(groupId);
        else expandedGroups.add(groupId);
        renderList();
      });
      ul.appendChild(header);

      if (!collapsed) {
        groupSteps.forEach((gs, gi) => ul.appendChild(makeRow(gs, i + gi, true)));
      }

      i = j;
    } else {
      ul.appendChild(makeRow(s, i, false));
      i++;
    }
  }
}

function makeRow(s, i, indented) {
  const li = document.createElement('li');
  li.dataset.id = s.step_id;
  li.draggable = true;
  if (indented) li.classList.add('indented');
  if (s.step_id === selectedId) li.classList.add('selected');
  if (s.last_result) li.classList.add(s.last_result.status === 'ok' ? 'run-ok' : 'run-fail');

  li.innerHTML =
    `<span class="num">${i + 1}</span>` +
    `<span class="icon">${iconOf(s.action)}</span>` +
    `<span class="lbl"></span>` +
    `<span class="phase">${s.last_result && s.last_result.phase ? PHASE_ICON[s.last_result.phase] || '' : ''}</span>` +
    `<button class="del" title="Удалить шаг">×</button>`;
  li.querySelector('.lbl').textContent = s.human_label || s.action;
  li.title = s.human_label || '';

  li.querySelector('.del').addEventListener('click', (e) => {
    e.stopPropagation();
    deleteStep(s.step_id);
  });

  li.addEventListener('click', () => {
    selectedId = s.step_id;
    renderList();
    renderCard(s);
  });

  // --- перетаскивание (п. 8.1, перенумерация order) ---
  li.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', s.step_id);
    li.classList.add('dragging');
  });
  li.addEventListener('dragend', () => li.classList.remove('dragging'));
  li.addEventListener('dragover', (e) => {
    e.preventDefault();
    li.classList.add('dragover');
  });
  li.addEventListener('dragleave', () => li.classList.remove('dragover'));
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    li.classList.remove('dragover');
    const fromId = e.dataTransfer.getData('text/plain');
    moveStep(fromId, s.step_id);
  });

  return li;
}

function moveStep(fromId, toId) {
  if (fromId === toId) return;
  const fromIdx = steps.findIndex((s) => s.step_id === fromId);
  const toIdx = steps.findIndex((s) => s.step_id === toId);
  if (fromIdx < 0 || toIdx < 0) return;
  const [moved] = steps.splice(fromIdx, 1);
  steps.splice(toIdx, 0, moved);
  renumber();
  renderList();
  scheduleSync();
}

function deleteStep(id) {
  steps = steps.filter((s) => s.step_id !== id);
  if (selectedId === id) {
    selectedId = null;
    $('#step-card').classList.add('hidden');
  }
  renumber();
  renderList();
  scheduleSync();
}

// ---------- рендер: карточка шага ----------

// Миниатюра скриншота из IndexedDB (этап 5e); клик — полный размер в новой вкладке
function addThumb(container, shotId, caption) {
  qaGetScreenshot(shotId)
    .then((doc) => {
      if (!doc) return;
      const url = URL.createObjectURL(doc.blob);
      const wrap = document.createElement('div');
      wrap.className = 'thumb';
      const img = document.createElement('img');
      img.src = url;
      img.title = caption + ' — клик: полный размер';
      img.addEventListener('click', () => window.open(url, '_blank'));
      const cap = document.createElement('span');
      cap.textContent = caption;
      wrap.appendChild(img);
      wrap.appendChild(cap);
      container.appendChild(wrap);
    })
    .catch(() => {});
}

function candidateText(c) {
  if (c.kind === 'text' || c.kind === 'role_text') {
    return `${c.kind}${c.role ? `[${c.role}]` : ''}: "${c.text_norm}"`;
  }
  return c.selector;
}

// Совпадает ли сохранённый в результате прогона кандидат с этой строкой списка
function isMatchedCandidate(res, c) {
  if (!res || !res.matched) return false;
  const m = res.matched;
  return (
    m.kind === c.kind &&
    m.priority === c.priority &&
    m.selector === (c.selector || null) &&
    m.text_norm === (c.text_norm || null)
  );
}

function renderCard(s) {
  $('#step-card').classList.remove('hidden');
  $('#card-icon').textContent = iconOf(s.action);

  const label = $('#card-label');
  label.value = s.human_label || '';
  label.onchange = (e) => {
    s.human_label = e.target.value;
    renderList();
    scheduleSync();
  };

  $('#card-action').textContent = s.action;
  $('#card-resolution').textContent = s.resolution;

  const wr = $('#card-within-row');
  if (s.within) {
    wr.style.display = '';
    $('#card-within').textContent = s.within.description || s.within.container_selector;
  } else {
    wr.style.display = 'none';
  }

  // Эталон проверки (assert / assert-тултип)
  const ar = $('#card-assert-row');
  if ((s.action === 'assert' || s.action === 'assert_tooltip') && s.assert) {
    ar.style.display = '';
    $('#card-assert').textContent = `«${s.assert.text_norm}»`;
  } else {
    ar.style.display = 'none';
  }

  // Миниатюры (этап 5e): кадр «при записи» и кадр «сейчас» из прогона
  const shots = $('#card-shots');
  shots.innerHTML = '';
  const hasRecorded = s.screenshot && s.screenshot.id;
  const hasCurrent = !!s.current_screenshot_id;
  shots.style.display = hasRecorded || hasCurrent ? '' : 'none';
  if (hasRecorded) addThumb(shots, s.screenshot.id, 'при записи');
  if (hasCurrent) addThumb(shots, s.current_screenshot_id, 'сейчас');

  // Поле value — для шагов ввода (input/type) или уже заполненных
  const vr = $('#card-value-row');
  if (s.action === 'input' || s.action === 'type' || s.value != null) {
    vr.style.display = '';
    const inp = $('#inp-value');
    inp.value = s.value || '';
    inp.onchange = (e) => {
      s.value = e.target.value;
      scheduleSync();
    };
  } else {
    vr.style.display = 'none';
  }

  const ul = $('#candidate-list');
  ul.innerHTML = '';
  s.candidates.forEach((c) => {
    const li = document.createElement('li');
    li.className = c.rejected ? 'rejected' : c.unique ? 'unique' : 'not-unique';
    const matches = c.rejected ? c.rejected : c.unique ? '1' : String(c.matches);
    // Пометка результата прогона: 🟢 сработавший, 🔴 при провале шага, ⚪ без результата
    let mark = '⚪';
    if (s.last_result) {
      if (s.last_result.status === 'ok' && isMatchedCandidate(s.last_result, c)) mark = '🟢';
      else if (s.last_result.status === 'fail') mark = '🔴';
    }
    li.innerHTML = `<span class="prio">${mark} P${c.priority}</span><span class="txt"></span><span class="matches"></span>`;
    li.querySelector('.txt').textContent = candidateText(c);
    li.querySelector('.matches').textContent = matches;
    ul.appendChild(li);
  });

  $('#inp-timeout').value = s.timing.wait_timeout_ms;
  $('#inp-delay').value = s.timing.post_action_delay_ms;
  $('#inp-timeout').onchange = (e) => {
    s.timing.wait_timeout_ms = Number(e.target.value);
    scheduleSync();
  };
  $('#inp-delay').onchange = (e) => {
    s.timing.post_action_delay_ms = Number(e.target.value);
    scheduleSync();
  };

  // Запустить только этот шаг
  $('#btn-run-step').onclick = async () => {
    if (running) return;
    running = true;
    renderControls();
    logLine(`▶ Шаг: ${s.human_label || s.action}`);
    await send({ type: 'qa:panel-run-step', step: s });
  };

  // «Обновить селектор» (п. 8.3): перевыбор элемента на странице пересобирает кандидатов
  $('#btn-repick').onclick = async () => {
    logLine('⚠ Режим перевыбора: кликните элемент на странице (30 сек)');
    const resp = await send({ type: 'qa:panel-repick', step: s });
    if (resp && resp.ok) {
      s.candidates = resp.candidates;
      s.within = resp.within;
      delete s.last_result;
      renderList();
      renderCard(s);
      scheduleSync();
      logLine('Кандидаты пересобраны');
    } else {
      logLine(`⚠ Перевыбор отменён: ${(resp && resp.reason) || 'таймаут'}`);
    }
  };

  // Отметить проверку: шаг становится assert с эталонным текстом элемента
  $('#btn-mark-assert').onclick = async () => {
    const resp = await send({ type: 'qa:panel-mark-assert', step: s });
    if (resp && resp.ok) {
      s.action = 'assert';
      s.assert = { kind: 'text', text_raw: resp.text_raw, text_norm: resp.text_norm };
      if (!s.human_label || s.human_label.startsWith('Клик')) {
        s.human_label = `Проверка текста «${resp.text_norm.slice(0, 40)}»`;
      }
      renderList();
      renderCard(s);
      scheduleSync();
    } else {
      logLine(`⚠ «Отметить проверку»: элемент не найден (${resp && resp.reason})`);
    }
  };

  // Проверить тултип (этап 5a): наведение на элемент, эталонный текст — из портала
  $('#btn-mark-tooltip').onclick = async () => {
    const resp = await send({ type: 'qa:panel-mark-tooltip', step: s });
    if (resp && resp.ok) {
      s.action = 'assert_tooltip';
      s.assert = { kind: 'tooltip_text', text_raw: resp.text_raw, text_norm: resp.text_norm };
      s.human_label = `Проверка тултипа «${resp.text_norm.slice(0, 40)}»`;
      renderList();
      renderCard(s);
      scheduleSync();
    } else {
      logLine(`⚠ «Проверить тултип»: ${(resp && resp.reason) || 'тултип не появился'}`);
    }
  };

  $('#btn-delete-step').onclick = () => deleteStep(s.step_id);
}

// ---------- рендер: список тестов (этап 4) ----------

async function renderTestList() {
  const ul = $('#test-list');
  ul.innerHTML = '';
  let tests = [];
  try {
    tests = await qaListTests();
  } catch (err) {
    ul.innerHTML = '<li class="muted">Ошибка чтения хранилища</li>';
    return;
  }
  if (!tests.length) {
    ul.innerHTML = '<li class="muted">Пока нет сохранённых тестов</li>';
    return;
  }

  for (const t of tests) {
    const li = document.createElement('li');
    if (t.test_id === testId) li.classList.add('current');

    const lastRun = await qaGetLastRun(t.test_id).catch(() => null);
    const runLine = lastRun
      ? `Прогон: ${lastRun.summary.passed}/${lastRun.summary.total}, ${new Date(lastRun.started_at).toLocaleString('ru-RU')}`
      : 'Прогонов не было';

    li.innerHTML =
      `<div class="tl-main"><span class="tl-name"></span>` +
      `<span class="tl-meta">${(t.steps || []).length} шагов · ${runLine}</span></div>` +
      `<div class="tl-actions"></div>`;
    li.querySelector('.tl-name').textContent = t.name || 'Без имени';

    const actions = li.querySelector('.tl-actions');
    const mkBtn = (text, title, fn) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.title = title;
      b.addEventListener('click', fn);
      actions.appendChild(b);
    };

    mkBtn('Открыть', 'Открыть тест в редакторе', () => openTest(t));
    mkBtn('Копия', 'Дублировать тест', async () => {
      const copy = { ...t, test_id: crypto.randomUUID(), name: (t.name || 'Тест') + ' (копия)' };
      await qaPutTest(copy);
      renderTestList();
    });
    mkBtn('JSON', 'Экспорт этого теста', () => exportTests([t], t.name));
    mkBtn('Удалить', 'Удалить тест и его прогоны', async () => {
      if (!confirm(`Удалить тест «${t.name}» вместе с историей прогонов?`)) return;
      await qaDeleteTest(t.test_id);
      if (t.test_id === testId) resetToNewTest();
      renderTestList();
    });
    // Просмотр последнего прогона (п. 7.5): результат каждого шага — в лог
    if (lastRun) {
      mkBtn('Лог', 'Показать результат последнего прогона', () => {
        logLine(`Прогон ${new Date(lastRun.started_at).toLocaleString('ru-RU')}: ${lastRun.summary.passed}/${lastRun.summary.total}`);
        for (const r of lastRun.results) {
          const s = (t.steps || []).find((x) => x.step_id === r.step_id);
          logLine(
            `${r.status === 'ok' ? '🟢' : '🔴'} ${(s && (s.human_label || s.action)) || r.step_id} — резолв ${r.resolve_ms} мс` +
              (r.reason ? `, причина: ${r.reason}` : '')
          );
        }
      });
    }

    ul.appendChild(li);
  }
}

function openTest(t) {
  testId = t.test_id;
  testName = t.name || 'Без имени';
  steps = t.steps || [];
  selectedId = null;
  $('#step-card').classList.add('hidden');
  $('#test-name').value = testName;
  $('#test-list-panel').classList.add('hidden');
  renumber();
  renderList();
  renderControls();
  scheduleSync();
}

function resetToNewTest() {
  testId = crypto.randomUUID();
  testName = 'Новый тест';
  steps = [];
  selectedId = null;
  $('#step-card').classList.add('hidden');
  $('#test-name').value = testName;
  renderList();
  renderControls();
  scheduleSync();
}

// ---------- экспорт / импорт (п. 3 схемы, версия формата) ----------

function exportTests(tests, baseName) {
  const data =
    tests.length === 1
      ? { format_version: FORMAT_VERSION, ...tests[0] }
      : { format_version: FORMAT_VERSION, exported_at: new Date().toISOString(), tests };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (baseName || 'qa-tests').replace(/[^\wа-яА-ЯёЁ -]+/g, '_') + '.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

// Валидация импортируемого теста: вернуть текст ошибки или null
function validateTest(t) {
  if (!t || typeof t !== 'object') return 'не объект';
  if (!SUPPORTED_VERSIONS.includes(t.format_version)) {
    return `неподдерживаемая версия формата «${t.format_version}»`;
  }
  if (typeof t.name !== 'string') return 'нет поля name';
  if (!Array.isArray(t.steps)) return 'поле steps не массив';
  for (const [i, s] of t.steps.entries()) {
    if (!s || typeof s.step_id !== 'string') return `шаг ${i + 1}: нет step_id`;
    if (typeof s.action !== 'string') return `шаг ${i + 1}: нет action`;
    if (!Array.isArray(s.candidates)) return `шаг ${i + 1}: нет candidates`;
  }
  return null;
}

async function importFile(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    logLine('⚠ Импорт: файл не является JSON');
    return;
  }
  const tests = Array.isArray(data.tests) ? data.tests : [data];
  let imported = 0;
  for (const t of tests) {
    const err = validateTest(t);
    if (err) {
      // Битая схема — БД не трогаем, понятная ошибка
      logLine(`⚠ Импорт пропущен (${t.name || file.name}): ${err}`);
      continue;
    }
    t.format_version = FORMAT_VERSION; // миграция 0.1 → 0.2
    if (!t.test_id) t.test_id = crypto.randomUUID();
    const existing = await qaGetTest(t.test_id).catch(() => null);
    if (existing) {
      // Конфликт test_id: OK — заменить, Отмена — импортировать копией
      if (confirm(`Тест с таким test_id уже есть («${existing.name}»). OK — заменить, Отмена — импортировать копией`)) {
        await qaPutTest(t);
      } else {
        t.test_id = crypto.randomUUID();
        await qaPutTest(t);
      }
    } else {
      await qaPutTest(t);
    }
    imported++;
  }
  logLine(`Импортировано тестов: ${imported}`);
  if (!$('#test-list-panel').classList.contains('hidden')) renderTestList();
}

// ---------- рендер: кнопки и лог ----------

function renderControls() {
  const rb = $('#btn-record');
  rb.textContent = recording ? '■ Стоп' : '● Запись';
  rb.classList.toggle('recording', recording);
  rb.classList.toggle('primary', !recording);

  const pb = $('#btn-pause');
  pb.classList.toggle('hidden', !recording);
  pb.textContent = paused ? '▶ Продолжить' : '⏸ Пауза';
  pb.classList.toggle('active', paused);

  const runBtn = $('#btn-run');
  runBtn.disabled = running || steps.length === 0;
  runBtn.textContent = running ? '… Идёт прогон' : '▶ Запустить';
}

function logLine(text) {
  const log = $('#run-log');
  log.classList.remove('hidden');
  const line = document.createElement('div');
  line.textContent = text;
  log.appendChild(line);
  while (log.children.length > 200) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

function clearRunMarks() {
  steps.forEach((s) => delete s.last_result);
  renderList();
}

// ---------- обработчики ----------

$('#test-name').addEventListener('change', (e) => {
  testName = e.target.value;
  scheduleSync();
});

$('#btn-tests').addEventListener('click', () => {
  const panel = $('#test-list-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) renderTestList();
});

$('#btn-new-test').addEventListener('click', () => {
  $('#test-list-panel').classList.add('hidden');
  resetToNewTest();
});

$('#btn-export-all').addEventListener('click', async () => {
  const tests = await qaListTests().catch(() => []);
  if (!tests.length) {
    logLine('Экспорт всех: нет сохранённых тестов');
    return;
  }
  exportTests(tests, 'qa-tests-all');
});

$('#btn-record').addEventListener('click', async () => {
  const resp = await send({ type: 'qa:panel-set-recording', recording: !recording });
  if (resp && resp.ok) {
    recording = resp.recording;
    paused = resp.paused;
    if (!recording) paused = false;
    renderControls();
  }
});

$('#btn-pause').addEventListener('click', async () => {
  const resp = await send({ type: 'qa:panel-set-paused', paused: !paused });
  if (resp && resp.ok) {
    paused = resp.paused;
    renderControls();
  }
});

// Запуск всего теста (п. 7.4 — стратегия из селекта)
$('#btn-run').addEventListener('click', async () => {
  if (running || steps.length === 0) return;
  running = true;
  renderControls();
  clearRunMarks();
  logLine(`▶ Запуск теста «${testName}» (${$('#strategy').value})`);
  await send({ type: 'qa:panel-run-test', strategy: $('#strategy').value });
});

$('#btn-clear').addEventListener('click', async () => {
  await send({ type: 'qa:panel-clear-steps' });
  steps = [];
  selectedId = null;
  $('#step-card').classList.add('hidden');
  renderList();
  renderControls();
  scheduleSync();
});

$('#btn-export').addEventListener('click', () => exportTests([testDoc()], testName));

$('#btn-import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) importFile(file);
  e.target.value = '';
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'qa:panel-step-added') {
    steps.push(msg.step);
    renumber();
    renderList();
    renderControls();
    scheduleSync();
    const ul = $('#step-list');
    ul.scrollTop = ul.scrollHeight;
  }

  // Результат шага из плеера: пометки 🟢/🔴 + строка в лог (п. 7.3)
  if (msg.type === 'qa:panel-step-result') {
    const r = msg.result;
    const s = steps.find((x) => x.step_id === r.step_id);
    const lbl = s ? s.human_label || s.action : r.step_id;
    if (s) {
      s.last_result = r;
      renderList();
      if (selectedId === s.step_id) renderCard(s);
    }
    logLine(
      `${r.status === 'ok' ? '🟢' : '🔴'} ${lbl} — резолв ${r.resolve_ms} мс` +
        (r.reason ? `, причина: ${r.reason}` : '')
    );
  }

  // Кадр «сейчас» из прогона (п. 7.3): привязать к шагу и перерисовать карточку
  if (msg.type === 'qa:panel-step-screenshot') {
    const s = steps.find((x) => x.step_id === msg.step_id);
    if (s) {
      s.current_screenshot_id = msg.screenshot_id;
      if (selectedId === s.step_id) renderCard(s);
    }
  }

  // Финал прогона: итоговая сводка (п. 7.5, 8.5) — в шапке над списком и в логе
  if (msg.type === 'qa:panel-run-done') {
    running = false;
    renderControls();
    const sm = msg.summary;
    const ph = sm.phases || { resolve: 0, by_tag: 0, re_resolve: 0 };
    const bar = $('#run-summary');
    bar.classList.remove('hidden');
    bar.textContent =
      `Пройдено ${sm.passed}/${sm.total} · ${(sm.duration_ms / 1000).toFixed(1)} с · ` +
      `🔍 ${ph.resolve} · ⚡ ${ph.by_tag} · 🔄 ${ph.re_resolve}`;
    logLine(
      `Итог: ${sm.passed}/${sm.total} пройдено` +
        (sm.failed ? `, ${sm.failed} провалено` : '') +
        `, ${(sm.duration_ms / 1000).toFixed(1)} с · ` +
        `🔍 ${ph.resolve} · ⚡ ${ph.by_tag} · 🔄 ${ph.re_resolve}`
    );
    if (!$('#test-list-panel').classList.contains('hidden')) renderTestList();
  }
});

// ---------- init ----------

(async () => {
  const st = await send({ type: 'qa:panel-get-state' });
  if (st && st.test && st.test.steps && st.test.steps.length) {
    testId = st.test.test_id || crypto.randomUUID();
    steps = st.test.steps;
    testName = st.test.name || 'Новый тест';
    recording = !!st.recording;
    paused = !!st.paused;
  } else {
    // Черновик в background пуст — попробовать последний сохранённый тест из IndexedDB
    const tests = await qaListTests().catch(() => []);
    if (tests.length) {
      testId = tests[0].test_id;
      testName = tests[0].name || 'Новый тест';
      steps = tests[0].steps || [];
      send({ type: 'qa:panel-sync-test', test_id: testId, name: testName, steps });
    } else {
      testId = crypto.randomUUID();
    }
    recording = st ? !!st.recording : false;
    paused = st ? !!st.paused : false;
  }
  $('#test-name').value = testName;
  renumber();
  renderList();
  renderControls();
})();
