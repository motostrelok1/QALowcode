// QA Recorder — Side Panel (этап 2: список шагов, карточка, модель теста)
// Покрывает п. 8.1 и базовую часть п. 8.3 спецификации v0.4.

const $ = (sel) => document.querySelector(sel);

// ---------- модель теста (живёт в панели, зеркалится в background) ----------

let testName = 'Новый тест';
let steps = [];
let recording = false;
let paused = false;
let selectedId = null;
let syncTimer = null;

const ACTION_ICON = { click: '🖱', hover: '👆', type: '⌨', assert: '✔' };
const iconOf = (a) => ACTION_ICON[a] || '•';

function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => null);
}

// Перенумерация order с шагом 10 (п. 3 схемы: 10, 20, 30…)
function renumber() {
  steps.forEach((s, i) => {
    s.order = (i + 1) * 10;
  });
}

// Отправка черновика в background с задержкой (чтобы не слать на каждую клавишу)
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    send({ type: 'qa:panel-sync-test', name: testName, steps });
  }, 300);
}

// ---------- рендер: список ----------

function renderList() {
  const ul = $('#step-list');
  ul.innerHTML = '';
  $('#counter').textContent = String(steps.length);

  steps.forEach((s, i) => {
    const li = document.createElement('li');
    li.dataset.id = s.step_id;
    li.draggable = true;
    if (s.step_id === selectedId) li.classList.add('selected');

    li.innerHTML =
      `<span class="num">${i + 1}</span>` +
      `<span class="icon">${iconOf(s.action)}</span>` +
      `<span class="lbl"></span>` +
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

    ul.appendChild(li);
  });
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

// ---------- рендер: карточка ----------

function candidateText(c) {
  if (c.kind === 'text' || c.kind === 'role_text') {
    return `${c.kind}${c.role ? `[${c.role}]` : ''}: "${c.text_norm}"`;
  }
  return c.selector;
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

  // Поле value — только для шагов ввода (type) или уже заполненных
  const vr = $('#card-value-row');
  if (s.action === 'type' || s.value != null) {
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
  for (const c of s.candidates) {
    const li = document.createElement('li');
    li.className = c.rejected ? 'rejected' : c.unique ? 'unique' : 'not-unique';
    const matches = c.rejected ? c.rejected : c.unique ? '1' : String(c.matches);
    // Пометка проверки появится с плеером (этап 3) — пока ⚪
    li.innerHTML = `<span class="prio">⚪ P${c.priority}</span><span class="txt"></span><span class="matches"></span>`;
    li.querySelector('.txt').textContent = candidateText(c);
    li.querySelector('.matches').textContent = matches;
    ul.appendChild(li);
  }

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

  $('#btn-delete-step').onclick = () => deleteStep(s.step_id);
}

// ---------- рендер: кнопки ----------

function renderControls() {
  const rb = $('#btn-record');
  rb.textContent = recording ? '■ Стоп' : '● Запись';
  rb.classList.toggle('recording', recording);
  rb.classList.toggle('primary', !recording);

  const pb = $('#btn-pause');
  pb.classList.toggle('hidden', !recording);
  pb.textContent = paused ? '▶ Продолжить' : '⏸ Пауза';
  pb.classList.toggle('active', paused);
}

// ---------- обработчики ----------

$('#test-name').addEventListener('change', (e) => {
  testName = e.target.value;
  scheduleSync();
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

$('#btn-clear').addEventListener('click', async () => {
  await send({ type: 'qa:panel-clear-steps' });
  steps = [];
  selectedId = null;
  $('#step-card').classList.add('hidden');
  renderList();
});

// Экспорт теста в JSON-файл (схема п. 3 спецификации)
$('#btn-export').addEventListener('click', () => {
  const data = {
    format_version: '0.1',
    name: testName,
    exported_at: new Date().toISOString(),
    steps,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (testName || 'test').replace(/[^\wа-яА-ЯёЁ -]+/g, '_') + '.json';
  a.click();
  URL.revokeObjectURL(a.href);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'qa:panel-step-added') {
    steps.push(msg.step);
    renumber();
    renderList();
    const ul = $('#step-list');
    ul.scrollTop = ul.scrollHeight;
  }
});

// ---------- init ----------

(async () => {
  const st = await send({ type: 'qa:panel-get-state' });
  if (st) {
    steps = (st.test && st.test.steps) || [];
    testName = (st.test && st.test.name) || 'Новый тест';
    recording = !!st.recording;
    paused = !!st.paused;
    $('#test-name').value = testName;
  }
  renumber();
  renderList();
  renderControls();
})();
