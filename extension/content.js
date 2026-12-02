// QA Recorder — content script (этап 1: запись кликов + этап 3: запись ввода и плеер)
// Покрывает п. 6.1, 6.2, 4, 4.1, 4.2, 6.5, 7.2 (a–d), 7.3, 7.4 спецификации v0.5.

(() => {
  if (window.__qaRecorderInjected) return;
  window.__qaRecorderInjected = true;

  let recording = false;
  let playing = false;

  // ---------- утилиты ----------

  // Нормализация текста (п. 4.2):  и прочие пробельные → один пробел, trim
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const cssEscape = (s) =>
    window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&');

  // Эвристика «генерируемый id» (п. 4, приоритет 2): много цифр, react-:r3:, хэши
  function isGeneratedId(id) {
    if (!id) return true;
    if (/\d{4,}/.test(id)) return true;
    if (/^:r[0-9a-z]+:$/i.test(id)) return true;
    if (/^(mui|ember|mat-|ng-|radix|headlessui)/i.test(id)) return true;
    if (id.length >= 8 && /\d/.test(id) && /[a-f]/i.test(id) && /^[a-z0-9_-]+$/i.test(id)) return true;
    return false;
  }

  // Эвристика «стабильный класс» (п. 4, приоритет 6): отсекаем CSS-modules вида _item_tuvtt_13
  function isStableClass(cls) {
    if (/^_[A-Za-z0-9-]+_[A-Za-z0-9]{4,6}_\d+$/.test(cls)) return false; // CSS-modules
    if (/^(css|sc|emotion|jss|e)-[a-z0-9]{5,}$/i.test(cls)) return false; // styled/emotion
    if (/^[a-z]+-[a-f0-9]{6,}$/i.test(cls)) return false;
    return true;
  }

  // Подъём к интерактивному элементу (п. 6.2.1)
  function interactiveElement(t) {
    if (!(t instanceof Element)) return null;
    const found = t.closest(
      'button, a, [role="button"], [role="menuitem"], [role="option"], [role="tab"], ' +
      '[role="link"], [role="checkbox"], [role="switch"], [onclick], input, select, ' +
      'textarea, label, summary, [tabindex]:not([tabindex="-1"])'
    );
    return found || t;
  }

  function cssPath(el) {
    const parts = [];
    let cur = el;
    while (cur && cur !== document.body && parts.length < 6) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && !isGeneratedId(cur.id)) {
        parts.unshift('#' + cssEscape(cur.id));
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((c) => c.tagName === cur.tagName);
        if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }

  function xPath(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 8) {
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(`${cur.tagName.toLowerCase()}[${idx}]`);
      cur = cur.parentElement;
    }
    return '/' + parts.join('/');
  }

  // ---------- сбор кандидатов (раздел 4) ----------

  // Тултип-атрибуты — кандидаты приоритета 4 (этап 5a, раздел 5).
  // Список расширяемый, конфиг в одном месте. Только с триггера (сам элемент), не из портала.
  const TOOLTIP_ATTRS = [
    'aria-label',
    'title',
    'data-tippy-content',
    'data-tooltip',
    'data-tooltip-content',
    'data-balloon',
    'data-popper-content',
  ];

  // Селекторы порталов тултипов — для assert-тултипа (используются для проверки, не идентификации)
  const TOOLTIP_PORTAL_SELECTORS = [
    '[role="tooltip"]',
    '.tippy-content',
    '[data-popper-placement]',
    '[data-tooltip-content]',
    '.tooltip',
  ];

  function buildCandidates(el) {
    const list = [];

    // 1. data-testid / data-qa
    for (const attr of ['data-testid', 'data-qa', 'data-test', 'data-cy']) {
      const v = el.getAttribute(attr);
      if (v) list.push({ kind: 'data-testid', priority: 1, selector: `[${attr}="${cssEscape(v)}"]` });
    }

    // 2. id (с отсечкой генерируемых)
    if (el.id) {
      if (!isGeneratedId(el.id)) {
        list.push({ kind: 'id', priority: 2, selector: `#${cssEscape(el.id)}` });
      } else {
        list.push({ kind: 'id', priority: 2, selector: `#${cssEscape(el.id)}`, rejected: 'generated-id' });
      }
    }

    // 3. name
    const name = el.getAttribute('name');
    if (name) list.push({ kind: 'name', priority: 3, selector: `${el.tagName.toLowerCase()}[name="${cssEscape(name)}"]` });

    // 4. тултип-атрибуты с триггера (этап 5a)
    for (const attr of TOOLTIP_ATTRS) {
      const v = el.getAttribute(attr);
      if (v && norm(v)) {
        list.push({ kind: 'tooltip', priority: 4, attr, selector: `[${attr}="${cssEscape(v)}"]`, text_norm: norm(v) });
      }
    }

    // 5/6. role + текст и видимый текст (с нормализацией, п. 4.2)
    const role = el.getAttribute('role');
    const raw = (el.innerText || el.textContent || '').trim();
    const nrm = norm(raw);
    if (nrm && nrm.length <= 60) {
      if (role) list.push({ kind: 'role_text', priority: 5, role, text_raw: raw, text_norm: nrm });
      list.push({ kind: 'text', priority: 6, tag: el.tagName.toLowerCase(), text_raw: raw, text_norm: nrm });
    }

    // 7. тег + стабильные классы
    const stable = [...el.classList].filter(isStableClass).slice(0, 3);
    if (stable.length) {
      list.push({ kind: 'css', priority: 7, selector: el.tagName.toLowerCase() + '.' + stable.map(cssEscape).join('.') });
    }

    // 8. fallback: путь и xpath
    list.push({ kind: 'css-path', priority: 8, selector: cssPath(el) });
    list.push({ kind: 'xpath', priority: 8, selector: 'xpath:' + xPath(el) });

    return list;
  }

  // ---------- проверка уникальности (п. 4, правило уникальности) ----------

  function countMatches(c) {
    try {
      if (c.kind === 'text') {
        let n = 0;
        for (const e of document.querySelectorAll(c.tag)) {
          if (norm(e.innerText || e.textContent) === c.text_norm) n++;
        }
        return n;
      }
      if (c.kind === 'role_text') {
        let n = 0;
        for (const e of document.querySelectorAll(`[role="${c.role}"]`)) {
          if (norm(e.innerText || e.textContent) === c.text_norm) n++;
        }
        return n;
      }
      if (c.kind === 'xpath') {
        const r = document.evaluate(c.selector.slice(6), document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        return r.snapshotLength;
      }
      return document.querySelectorAll(c.selector).length;
    } catch {
      return Infinity;
    }
  }

  // Достройка within-контекста (п. 4.1) для неуникальных кандидатов
  function buildWithin(el) {
    const container = el.closest(
      'tr, [role="row"], li, [role="listitem"], article, section, [data-testid], [data-qa]'
    );
    if (!container) return null;
    // Текстовый якорь внутри контейнера (не сам элемент): первый содержательный текст
    const anchor = norm(container.innerText || '').slice(0, 80);
    if (!anchor) return null;
    return {
      container_selector: cssPath(container),
      anchor_text: anchor,
      description: `контейнер с текстом «${anchor.slice(0, 40)}${anchor.length > 40 ? '…' : ''}»`,
    };
  }

  function withUniqueness(el) {
    const candidates = buildCandidates(el).map((c) => {
      if (c.rejected) return { ...c, unique: false, matches: 0 };
      const matches = countMatches(c);
      return { ...c, unique: matches === 1, matches };
    });
    const within = !candidates.some((c) => c.unique) ? buildWithin(el) : null;
    return { candidates, within };
  }

  function baseStep(el, extra) {
    const { candidates, within } = withUniqueness(el);
    return {
      step_id: crypto.randomUUID(),
      order: 0, // перенумерует панель
      group_id: null,
      resolution: 'resolve',
      human_label: '',
      candidates,
      within,
      grid: null,
      tag: { assign_as: null, reuse_from: null },
      value: null,
      expect: { kind: 'none', selector: null, text: null },
      timing: { recorded_response_time_ms: null, wait_timeout_ms: 3000, post_action_delay_ms: 0 },
      assert: null,
      screenshot: null,
      enabled: true,
      url: location.href,
      recorded_at: new Date().toISOString(),
      ...extra,
    };
  }

  // Последний снятый кадр «при записи» — прикрепляется к следующему шагу (п. 6.6)
  let pendingShotId = null;
  let pendingShotAt = 0;

  function sendStep(step) {
    if (pendingShotId && Date.now() - pendingShotAt < 3000) {
      step.screenshot = { id: pendingShotId };
      pendingShotId = null;
    }
    chrome.runtime.sendMessage({ type: 'qa:step', step }).catch(() => {});
  }

  // Кадр снимается на mousedown — до того, как страница отреагировала на клик (п. 6.6)
  document.addEventListener(
    'mousedown',
    (e) => {
      if (!recording || playing) return;
      const el = interactiveElement(e.target);
      if (!el) return;
      const r = el.getBoundingClientRect();
      chrome.runtime
        .sendMessage({
          type: 'qa:screenshot',
          rect: { x: r.x - 8, y: r.y - 8, w: r.width + 16, h: r.height + 16 },
          dpr: window.devicePixelRatio || 1,
        })
        .then((resp) => {
          if (resp && resp.ok) {
            pendingShotId = resp.screenshot_id;
            pendingShotAt = Date.now();
          }
        })
        .catch(() => {});
    },
    true
  );

  // ---------- цепочки меню (этап 5b, п. 6.3) ----------

  const CHAIN_WINDOW_MS = 2500; // «окно ожидания» между шагами цепочки
  let chain = null; // { group_id, node, selector, created_at, expires_at }

  // Первый новый узел, похожий на контейнер меню/дропдауна (fallback «первый новый узел рядом с триггером»)
  function detectContainer(addedNodes) {
    for (const node of addedNodes) {
      if (!(node instanceof Element)) continue;
      if (!node.getClientRects().length) continue; // невидимый — пропуск
      const looksLikeMenu =
        node.matches('[role="menu"], [role="listbox"], [role="dialog"], ul, ol') ||
        node.querySelector('[role="menuitem"], [role="option"], button, a');
      if (looksLikeMenu) return node;
    }
    return null;
  }

  // Постоянный наблюдатель на время записи: ловит контейнеры, открытые и кликом,
  // и набором текста (слэш-меню в редакторе, п. 6.4 — там триггер не клик)
  const chainObserver = new MutationObserver((mutations) => {
    if (!recording || playing) return;
    if (chain && Date.now() < chain.expires_at) return; // цепочка активна — не ищем новую
    const container = detectContainer(mutations.flatMap((m) => [...m.addedNodes]));
    if (container) {
      chain = {
        group_id: crypto.randomUUID(),
        node: container,
        selector: cssPath(container),
        created_at: Date.now(),
        expires_at: Date.now() + CHAIN_WINDOW_MS,
      };
    }
  });
  chainObserver.observe(document.body, { childList: true, subtree: true });

  // ---------- запись кликов (этап 1) + автотайминги (п. 6.5) + цепочки (п. 6.3) ----------

  function recordClick(event) {
    if (!recording || playing) return;

    flushInput(); // клик — завершающее действие для накопленного ввода
    // Клик вне зоны редактора тоже завершает накопление в contenteditable (п. 6.4)
    const zone = editableZone(event.target);
    if (!zone || (editableBuffer && zone !== editableBuffer.el)) flushEditable();

    const clickedAt = Date.now();
    const el = interactiveElement(event.target);
    if (!el) return;

    // Клик внутри открытого контейнера в окне ожидания → шаг цепочки (п. 6.3)
    let inChain = false;
    if (chain) {
      if (clickedAt < chain.expires_at && chain.node.contains(el)) {
        inChain = true;
      } else {
        chain = null; // клик мимо или окно истекло — цепочка закрыта
      }
    }

    const labelText = norm(el.innerText || el.textContent || '').slice(0, 40);
    const step = baseStep(el, {
      action: 'click',
      human_label: `Клик по ${el.tagName.toLowerCase()}${labelText ? ` «${labelText}»` : ''}`,
    });

    if (inChain) {
      step.group_id = chain.group_id;
      step.within = {
        container_selector: chain.selector,
        anchor_text: norm(chain.node.innerText || '').slice(0, 80),
        description: 'контейнер меню (цепочка)',
      };
      chain.expires_at = Date.now() + CHAIN_WINDOW_MS;
    }

    // Автотайминг (п. 6.5): ждём первую мутацию DOM после клика, потом отправляем шаг
    const t0 = performance.now();
    let sent = false;
    const send = () => {
      if (sent) return;
      sent = true;
      // Клик открыл контейнер (его поймал постоянный наблюдатель) → шаг-триггер в группу (п. 6.3)
      if (
        !inChain &&
        chain &&
        chain.node &&
        chain.created_at >= clickedAt - 100 &&
        chain.created_at <= clickedAt + 2000
      ) {
        step.group_id = chain.group_id;
        chain.expires_at = Date.now() + CHAIN_WINDOW_MS;
      }
      sendStep(step);
    };
    const obs = new MutationObserver(() => {
      const rrt = Math.round(performance.now() - t0);
      step.timing.recorded_response_time_ms = rrt;
      step.timing.wait_timeout_ms = Math.min(10000, Math.max(1000, rrt * 5));
      obs.disconnect();
      send();
    });
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(() => {
      obs.disconnect();
      send();
    }, 2000);
  }

  // Capture-фаза — видим клики до обработчиков страницы (п. 6.1)
  document.addEventListener('click', recordClick, true);

  // ---------- запись ввода (этап 3, дополняет этап 1; contenteditable — этап 5c) ----------

  let pendingInput = null;
  let inputTimer = null;

  function isPlainField(el) {
    return (
      el instanceof Element &&
      el.matches(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="file"]), textarea, select'
      )
    );
  }

  function flushInput() {
    if (!pendingInput) return;
    clearTimeout(inputTimer);
    const el = pendingInput;
    pendingInput = null;
    emitInputStep(el);
  }

  function emitInputStep(el) {
    const label =
      el.getAttribute('name') ||
      el.getAttribute('placeholder') ||
      (el.labels && el.labels[0] ? norm(el.labels[0].innerText) : '') ||
      el.tagName.toLowerCase();
    const step = baseStep(el, {
      action: 'input',
      value: el.value != null ? String(el.value) : '',
      human_label: `Ввод в «${label.slice(0, 40)}»`,
    });
    sendStep(step);
  }

  document.addEventListener('input', (e) => {
    if (!recording || playing) return;
    if (!isPlainField(e.target)) return; // contenteditable — этап 5c
    pendingInput = e.target;
    clearTimeout(inputTimer);
    inputTimer = setTimeout(flushInput, 800); // накопление до паузы ~800 мс
  }, true);

  document.addEventListener('change', (e) => {
    if (!recording || playing) return;
    if (!isPlainField(e.target)) return;
    if (pendingInput === e.target) flushInput();
  }, true);

  // ---------- запись ввода в contenteditable (этап 5c, п. 6.4; TipTap/ProseMirror п. 1.2) ----------

  let editableBuffer = null; // { el, text, startedAt }
  let editableTimer = null;

  function editableZone(el) {
    return el instanceof Element ? el.closest('[contenteditable="true"]') : null;
  }

  function flushEditable() {
    if (!editableBuffer) return;
    clearTimeout(editableTimer);
    const buf = editableBuffer;
    editableBuffer = null;
    if (buf.text) emitEditableStep(buf.el, buf.text, buf.startedAt);
  }

  // Один шаг на накопленный текст (не N шагов на символ, п. 6.4)
  function emitEditableStep(el, text, startedAt) {
    const step = baseStep(el, {
      action: 'input',
      context: 'contenteditable',
      value: text,
      human_label: `Ввод в редакторе «${norm(text).slice(0, 40)}»`,
    });
    // Триггер слэш-меню: цепочка открылась этим вводом → шаг в группу (п. 6.4)
    if (chain && chain.node && chain.created_at >= startedAt - 300) {
      step.group_id = chain.group_id;
      chain.expires_at = Date.now() + CHAIN_WINDOW_MS;
    }
    sendStep(step);
  }

  // Enter — завершающее действие: flush текста + отдельный шаг (воспроизводится как insertParagraph)
  function emitEnterStep(el) {
    const step = baseStep(el, {
      action: 'input',
      context: 'contenteditable',
      value: '\n',
      human_label: 'Enter в редакторе',
    });
    sendStep(step);
  }

  document.addEventListener('beforeinput', (e) => {
    if (!recording || playing) return;
    const zone = editableZone(e.target);
    if (!zone) return;
    if (e.inputType === 'insertText' && e.data) {
      if (!editableBuffer || editableBuffer.el !== zone) {
        flushEditable();
        editableBuffer = { el: zone, text: '', startedAt: Date.now() };
      }
      editableBuffer.text += e.data;
      clearTimeout(editableTimer);
      editableTimer = setTimeout(flushEditable, 800); // накопление до паузы ~800 мс
    } else if (e.inputType === 'insertParagraph') {
      flushEditable();
      emitEnterStep(zone);
    }
  }, true);

  // Потеря фокуса — завершающее действие для буфера редактора
  document.addEventListener('focusout', () => {
    if (!recording || playing) return;
    flushEditable();
  }, true);

  // ---------- плеер: резолв (п. 7.2b) ----------

  function scopeOf(step) {
    if (step.within && step.within.container_selector) {
      try {
        const s = document.querySelector(step.within.container_selector);
        if (s) return s;
      } catch {
        /* селектор контейнера невалиден — ищем по всему документу */
      }
    }
    return document;
  }

  function findByCandidate(c, scope) {
    try {
      if (c.kind === 'text') {
        // Сначала точный raw, потом normalized (п. 7.2b)
        for (const e of scope.querySelectorAll(c.tag)) {
          const t = (e.innerText || e.textContent || '').trim();
          if (t === c.text_raw) return e;
        }
        for (const e of scope.querySelectorAll(c.tag)) {
          if (norm(e.innerText || e.textContent) === c.text_norm) return e;
        }
        return null;
      }
      if (c.kind === 'role_text') {
        for (const e of scope.querySelectorAll(`[role="${c.role}"]`)) {
          const t = (e.innerText || e.textContent || '').trim();
          if (t === c.text_raw || norm(t) === c.text_norm) return e;
        }
        return null;
      }
      if (c.kind === 'xpath') {
        const r = document.evaluate(
          c.selector.slice(6),
          scope,
          null,
          XPathResult.FIRST_ORDERED_NODE_TYPE,
          null
        );
        return r.singleNodeValue;
      }
      return scope.querySelector(c.selector);
    } catch {
      return null;
    }
  }

  function tryResolve(step) {
    const scope = scopeOf(step);
    const sorted = [...step.candidates]
      .filter((c) => !c.rejected)
      .sort((a, b) => a.priority - b.priority);
    for (const c of sorted) {
      const el = findByCandidate(c, scope);
      if (el) return { el, matched: c };
    }
    return null;
  }

  function summarizeCandidate(c) {
    if (!c) return null;
    return {
      kind: c.kind,
      priority: c.priority,
      selector: c.selector || null,
      text_norm: c.text_norm || null,
    };
  }

  // ---------- плеер: действия (п. 7.2c, канал 1) ----------

  function doClick(el) {
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new MouseEvent('click', opts));
  }

  function doHover(el) {
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new MouseEvent('mousemove', opts));
  }

  // React controlled input: нативный сеттер, иначе React не увидит значение (п. 7.2c)
  function doInput(el, value) {
    el.focus();
    const proto =
      el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Ввод в contenteditable по итогам прототипа 0.5 (п. 7.2c):
  // текст — execCommand('insertText'), Enter — execCommand('insertParagraph');
  // синтетические keydown редактор игнорирует
  function doEditableInput(el, value) {
    el.focus();
    if (value === '\n') {
      document.execCommand('insertParagraph');
    } else {
      document.execCommand('insertText', false, value);
    }
  }

  function doAssert(el, assert) {
    const actual = norm(el.innerText || el.textContent);
    return actual === norm(assert.text_norm || assert.text || '');
  }

  // Поиск текста тултип-портала (assert-тултип, этап 5a): портал — для проверки, не идентификации
  function visibleTooltipText() {
    for (const sel of TOOLTIP_PORTAL_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        const t = norm(el.innerText || el.textContent);
        if (t && el.offsetHeight > 0) return { raw: (el.innerText || el.textContent || '').trim(), norm: t };
      }
    }
    return null;
  }

  async function waitTooltip(expected_norm, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const tip = visibleTooltipText();
      if (tip) {
        if (!expected_norm || tip.norm === expected_norm) return tip;
        // Портал есть, но текст другой — продолжаем ждать (тултип может перерисоваться)
      }
      await sleep(100);
    }
    return null;
  }

  // ---------- плеер: цикл по шагам ----------

  // Кэш прогона (п. 7.1): step_id → элемент; при первом резолве элементу
  // проставляется временный data-qa-id, повторное обращение — по тегу мгновенно
  const runCache = new Map();

  async function runStep(step) {
    const t0 = performance.now();
    const timeout = (step.timing && step.timing.wait_timeout_ms) || 3000;
    const deadline = Date.now() + timeout;

    let el = null;
    let matched = null;
    let resolve_ms = 0;
    let phase = 'resolve'; // resolve (🔍) / by_tag (⚡) / re_resolve (🔄⚠️)

    // a) Проверка кэша тегов (п. 7.2a)
    if (runCache.has(step.step_id)) {
      const cached = runCache.get(step.step_id);
      if (cached.isConnected && cached.getClientRects().length) {
        el = cached;
        phase = 'by_tag';
        resolve_ms = Math.round(performance.now() - t0);
      } else {
        // Тег протух (элемент пересоздан приложением) — ре-резолв по полному списку
        runCache.delete(step.step_id);
        phase = 're_resolve';
      }
    }

    // b) Фаза резолва — единый таймаут на шаг, опрос всех кандидатов каждые 100 мс (п. 7.2b)
    if (!el) {
      while (Date.now() <= deadline) {
        const r = tryResolve(step);
        if (r) {
          el = r.el;
          matched = r.matched;
          resolve_ms = Math.round(performance.now() - t0);
          break;
        }
        await sleep(100);
      }

      // Stale reference: SPA перерисовала элемент между резолвом и действием — повторный резолв в остаток таймаута
      while (el && !el.isConnected && Date.now() <= deadline) {
        const r = tryResolve(step);
        if (r) {
          el = r.el;
          matched = r.matched;
        } else {
          await sleep(100);
        }
      }

      // Проставляем временный тег и кэшируем (п. 7.1)
      if (el && el.isConnected) {
        el.setAttribute('data-qa-id', step.step_id);
        runCache.set(step.step_id, el);
      }
    }

    if (!el || !el.isConnected) {
      return {
        step_id: step.step_id,
        status: 'fail',
        reason: 'resolve-timeout',
        resolve_ms: Math.round(performance.now() - t0),
        phase,
        matched: null,
      };
    }

    // Выполнение действия
    try {
      switch (step.action) {
        case 'click':
          doClick(el);
          break;
        case 'hover':
          doHover(el);
          break;
        case 'input':
        case 'type':
          if (step.context === 'contenteditable') {
            doEditableInput(el, step.value || '');
          } else {
            doInput(el, step.value || '');
          }
          break;
        case 'wait':
          await sleep((step.timing && step.timing.post_action_delay_ms) || timeout);
          break;
        case 'assert': {
          const ok = doAssert(el, step.assert || { text_norm: '' });
          if (!ok) {
            return {
              step_id: step.step_id,
              status: 'fail',
              reason: 'assert-mismatch',
              resolve_ms,
              phase,
              matched: summarizeCandidate(matched),
            };
          }
          break;
        }
        case 'assert_tooltip': {
          // Этап 5a: наведение → портал до таймаута → сравнение текста
          doHover(el);
          const tip = await waitTooltip(
            step.assert ? step.assert.text_norm : '',
            (step.timing && step.timing.wait_timeout_ms) || 2000
          );
          if (!tip) {
            return {
              step_id: step.step_id,
              status: 'fail',
              reason: 'tooltip-timeout',
              resolve_ms,
              phase,
              matched: summarizeCandidate(matched),
            };
          }
          break;
        }
        default:
          doClick(el);
      }
    } catch (err) {
      return {
        step_id: step.step_id,
        status: 'fail',
        reason: 'action-error: ' + String(err && err.message ? err.message : err),
        resolve_ms,
        phase,
        matched: summarizeCandidate(matched),
      };
    }

    // Пост-действие (п. 7.2d)
    if (step.timing && step.timing.post_action_delay_ms) {
      await sleep(step.timing.post_action_delay_ms);
    }

    return {
      step_id: step.step_id,
      status: 'ok',
      resolve_ms,
      phase,
      matched: summarizeCandidate(matched),
    };
  }

  async function runTest(steps, strategy) {
    if (playing) return;
    playing = true;
    const t0 = performance.now();
    const list = steps.filter((s) => s.enabled !== false);
    let passed = 0;
    let failed = 0;

    const groupRestarts = new Map(); // group_id -> число перезапусков (п. 7.2e, раздел 9)
    const phases = { resolve: 0, by_tag: 0, re_resolve: 0 }; // счётчики фаз для сводки (п. 8.5)

    for (let i = 0; i < list.length; i++) {
      const step = list[i];

      // Целостность цепочки (п. 7.2e): перед шагом группы контейнер меню должен быть в DOM
      if (step.group_id && step.within && step.within.container_selector) {
        let container = null;
        try {
          container = document.querySelector(step.within.container_selector);
        } catch {
          container = null;
        }
        if (!container) {
          const restarts = groupRestarts.get(step.group_id) || 0;
          if (restarts >= 2) {
            // Лимит перезапусков исчерпан — провал группы
            const res = {
              step_id: step.step_id,
              status: 'fail',
              reason: 'container-lost',
              resolve_ms: 0,
              matched: null,
            };
            chrome.runtime.sendMessage({ type: 'qa:step-result', result: res }).catch(() => {});
            failed++;
            if (strategy === 'stop') break;
            continue;
          }
          groupRestarts.set(step.group_id, restarts + 1);
          // Перезапуск группы с её первого шага
          i = list.findIndex((s) => s.group_id === step.group_id) - 1;
          continue;
        }
      }

      const res = await runStep(step);
      if (res.phase && phases[res.phase] != null) phases[res.phase]++;
      chrome.runtime.sendMessage({ type: 'qa:step-result', result: res }).catch(() => {});
      if (res.status === 'ok') {
        passed++;
      } else {
        failed++;
        // Обработка провала (п. 7.4): stop — стоп всего прогона; skip / soft_fail — продолжаем
        if (strategy === 'stop') break;
      }
    }

    playing = false;

    // Очистка (п. 7.1): все временные data-qa-id снимаются со страницы
    document.querySelectorAll('[data-qa-id]').forEach((el) => el.removeAttribute('data-qa-id'));

    chrome.runtime
      .sendMessage({
        type: 'qa:run-done',
        summary: {
          passed,
          failed,
          total: list.length,
          duration_ms: Math.round(performance.now() - t0),
          strategy,
          phases,
        },
      })
      .catch(() => {});
  }

  // ---------- управление состоянием ----------

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'qa:set-recording') {
      recording = !!msg.recording;
      if (!recording) flushInput();
    }
    if (msg.type === 'qa:run-test') {
      runTest(msg.steps || [], msg.strategy || 'stop');
    }
    if (msg.type === 'qa:run-step') {
      runTest([msg.step], 'stop'); // «Запустить только этот шаг»
    }
    if (msg.type === 'qa:repick') {
      // «Обновить селектор» (п. 8.3): следующий клик на странице пересобирает кандидатов
      const onClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        document.removeEventListener('click', onClick, true);
        clearTimeout(timer);
        const el = interactiveElement(e.target);
        if (!el) {
          sendResponse({ ok: false, reason: 'no element' });
          return;
        }
        const { candidates, within } = withUniqueness(el);
        sendResponse({ ok: true, candidates, within });
      };
      const timer = setTimeout(() => {
        document.removeEventListener('click', onClick, true);
        sendResponse({ ok: false, reason: 'repick-timeout' });
      }, 30000);
      document.addEventListener('click', onClick, true);
      return true; // ответ асинхронный
    }
    if (msg.type === 'qa:mark-assert') {
      // Кнопка «Отметить проверку»: снять эталонный текст с элемента шага
      const r = tryResolve(msg.step);
      if (!r) {
        sendResponse({ ok: false, reason: 'element not found' });
        return true;
      }
      const raw = (r.el.innerText || r.el.textContent || '').trim();
      sendResponse({ ok: true, text_raw: raw, text_norm: norm(raw) });
      return true;
    }
    if (msg.type === 'qa:mark-tooltip') {
      // Кнопка «Проверить тултип»: наведение на элемент, снять текст портала
      const r = tryResolve(msg.step);
      if (!r) {
        sendResponse({ ok: false, reason: 'element not found' });
        return true;
      }
      doHover(r.el);
      waitTooltip('', 2000).then((tip) => {
        if (tip) {
          sendResponse({ ok: true, text_raw: tip.raw, text_norm: tip.norm });
        } else {
          sendResponse({ ok: false, reason: 'tooltip-timeout' });
        }
      });
      return true; // ответ асинхронный
    }
  });

  // При загрузке страницы — спросить состояние (жёсткая перезагрузка, п. 7.6)
  chrome.runtime
    .sendMessage({ type: 'qa:content-ready' })
    .then((resp) => {
      if (resp) recording = !!resp.recording;
    })
    .catch(() => {});
})();
