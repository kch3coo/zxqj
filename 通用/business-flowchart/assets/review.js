(() => {
  if (!['http:', 'https:'].includes(location.protocol) || !window.isSecureContext) return;

  $('toolbar').append($('review-buttons').content.cloneNode(true));
  const endpoint = '/api/notes';
  const browse = $('review-browse');
  const select = $('review-select');
  const overlay = $('review-draw');
  const panel = $('review-panel');
  const title = $('review-title');
  const form = $('review-form');
  const text = $('review-text');
  const message = $('review-message');
  const list = $('review-list');
  const feedback = $('review-status');
  const marks = element('div');
  const rect = element('div');
  marks.id = 'review-marks';
  rect.id = 'review-rect';
  rect.hidden = true;
  marks.append(rect);
  board.append(marks);

  const notes = new Map();
  let start, anchor, active, submission, request, busy = false;

  function boxStyle(target, {x, y, width, height}) {
    Object.assign(target.style, {left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px'});
  }

  function paint(region = active || anchor) {
    rect.hidden = region?.view !== view.id;
    if (!rect.hidden) boxStyle(rect, region.rect);
  }

  function renderPins() {
    for (const pin of marks.querySelectorAll('.review-pin')) pin.remove();
    for (const note of notes.values()) {
      if (note.view !== view.id) continue;
      const {x, y, width, height} = note.rect;
      const pin = element('button', '⋯', 'review-pin');
      pin.type = 'button';
      pin.style.left = x + width / 2 + 'px';
      pin.style.top = y + height / 2 + 'px';
      pin.setAttribute('aria-label', '查看备注 ' + note.text.slice(0, 50));
      pin.addEventListener('click', () => openNote(note));
      marks.append(pin);
    }
    paint();
  }

  // 上方标记截获指针，防止触发画布平移。
  marks.addEventListener('pointerdown', event => event.stopPropagation());

  function loadNotes() {
    request ??= fetch(endpoint, {cache: 'no-store'}).then(async response => {
      if (!response.ok) throw new Error('read failed');
      for (const note of await response.json()) notes.set(note.id, note);
      renderPins();
    }).finally(() => { request = null; });
    return request;
  }

  function openPanel(heading, mode) {
    title.textContent = heading;
    form.hidden = mode === 'read';
    message.hidden = mode !== 'read';
    list.hidden = mode !== 'page';
    feedback.textContent = '';
    if (!panel.open) panel.show();
  }

  function openNote(note) {
    if (busy) return;
    setDrawing(false);
    anchor = submission = null;
    active = note;
    if (note.view) {
      const target = data.views.find(item => item.id === note.view);
      switchView(target);
      if (location.hash !== '#' + target.id) location.hash = target.id;
      const {x, y, width, height} = note.rect;
      viewport.scrollTo((x + width / 2) * zoom - viewport.clientWidth / 2,
        (y + height / 2) * zoom - viewport.clientHeight / 2);
    }
    renderPins();
    openPanel(note.view ? '框选备注' : '页面留言', 'read');
    message.textContent = note.text;
    $('review-close').focus({preventScroll: true});
  }

  function alignOverlay() {
    const {left: x, top: y} = viewport.getBoundingClientRect();
    boxStyle(overlay, {x, y, width: viewport.clientWidth, height: viewport.clientHeight});
  }

  function setDrawing(enabled) {
    start = null;
    overlay.hidden = !enabled;
    select.setAttribute('aria-pressed', String(enabled));
    select.textContent = enabled ? '取消框选' : '框选备注';
    if (enabled) alignOverlay();
  }

  function closePanel() {
    panel.close();
    anchor = submission = active = null;
    paint();
  }

  function compose(region = null) {
    anchor = region;
    submission = null;
    active = null;
    text.value = '';
    openPanel(region ? '给选中区域留言' : '页面留言', region ? 'region' : 'page');
    text.focus({preventScroll: true});
    paint();
  }

  browse.addEventListener('click', async () => {
    if (busy) return;
    setDrawing(false);
    compose();
    list.replaceChildren();
    feedback.textContent = '正在读取留言…';
    try {
      await loadNotes();
      if (!panel.open || list.hidden) return;
      for (const note of [...notes.values()].reverse()) {
        const row = element('li');
        const viewTitle = data.views.find(item => item.id === note.view)?.title;
        const button = element('button', viewTitle ? viewTitle + ' · ' + note.text : note.text);
        button.type = 'button';
        button.addEventListener('click', () => openNote(note));
        row.append(button);
        list.append(row);
      }
      feedback.textContent = notes.size ? '' : '还没有留言。';
    } catch {
      if (panel.open && !list.hidden) feedback.textContent = '无法读取留言，请重新打开再试。';
    }
  });

  select.addEventListener('click', () => {
    if (busy) return;
    const enable = overlay.hidden;
    closePanel();
    setDrawing(enable);
    status(enable ? '拖动框选要备注的位置，也可以点一下。' : '');
  });

  function selection(event) {
    const from = graphPoint(start.x, start.y);
    const to = graphPoint(event.clientX, event.clientY);
    const clamp = (value, max) => Math.max(0, Math.min(max, value));
    const x = clamp(Math.min(from.x, to.x), width - 1);
    const y = clamp(Math.min(from.y, to.y), height - 1);
    return {view: view.id, rect: {x, y,
      width: Math.min(width - x, Math.max(12 / zoom, Math.abs(to.x - from.x))),
      height: Math.min(height - y, Math.max(12 / zoom, Math.abs(to.y - from.y)))}};
  }

  overlay.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    const point = graphPoint(event.clientX, event.clientY);
    if (point.x < 0 || point.y < 0 || point.x >= width || point.y >= height) return;
    start = {id: event.pointerId, x: event.clientX, y: event.clientY};
    overlay.setPointerCapture(event.pointerId);
    paint(selection(event));
  });
  overlay.addEventListener('pointermove', event => {
    if (start?.id === event.pointerId) paint(selection(event));
  });
  overlay.addEventListener('pointerup', event => {
    if (start?.id !== event.pointerId) return;
    const region = selection(event);
    setDrawing(false);
    status('');
    compose(region);
  });
  overlay.addEventListener('pointercancel', () => { start = null; paint(); });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const value = text.value.trim();
    if (!value || busy) return;
    if (submission?.text !== value) submission = {id: crypto.randomUUID(), text: value, ...anchor};
    const controls = [...form.elements, $('review-close')];
    busy = true;
    controls.forEach(control => { control.disabled = true; });
    feedback.textContent = '正在保存留言…';
    try {
      const response = await fetch(endpoint, {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(submission)});
      if (!response.ok) throw new Error('write failed');
      const note = await response.json();
      notes.set(note.id, note);
      closePanel();
      renderPins();
      status('留言已保存。');
      (note.view ? select : browse).focus();
    } catch {
      feedback.textContent = '保存失败，已保留输入内容。请重试。';
    } finally {
      busy = false;
      controls.forEach(control => { control.disabled = false; });
    }
  });

  $('review-close').addEventListener('click', () => { closePanel(); browse.focus(); });
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || busy || (!panel.open && overlay.hidden)) return;
    event.preventDefault();
    setDrawing(false);
    closePanel();
    status('');
  }, {capture: true});
  window.addEventListener('hashchange', () => {
    if (!overlay.hidden) {
      setDrawing(false);
      status('');
    }
    renderPins();
  });
  new ResizeObserver(() => { if (!overlay.hidden) alignOverlay(); }).observe(viewport);
  loadNotes().catch(() => {});
})();
