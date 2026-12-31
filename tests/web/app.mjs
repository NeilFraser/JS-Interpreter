import {
  buildBaseline,
  compareWithBaseline,
  getSection,
  parseTestRecord,
  summarizeBySection,
} from '/core.mjs';

const els = {
  suiteMeta: document.getElementById('suite-meta'),
  downloadBaselineBtn: document.getElementById('download-baseline-btn'),
  filterInput: document.getElementById('filter-input'),
  modeSelect: document.getElementById('mode-select'),
  targetSelect: document.getElementById('target-select'),
  workersInput: document.getElementById('workers-input'),
  maxStepsInput: document.getElementById('max-steps-input'),
  timeoutInput: document.getElementById('timeout-input'),
  includeIntl: document.getElementById('include-intl-checkbox'),
  runBtn: document.getElementById('run-btn'),
  stopBtn: document.getElementById('stop-btn'),
  progressBar: document.getElementById('progress-bar'),
  progressText: document.getElementById('progress-text'),
  kpiPassed: document.getElementById('kpi-passed'),
  kpiFailed: document.getElementById('kpi-failed'),
  kpiTimeout: document.getElementById('kpi-timeout'),
  kpiRegressions: document.getElementById('kpi-regressions'),
  kpiFixes: document.getElementById('kpi-fixes'),
  kpiChanges: document.getElementById('kpi-changes'),
  kpiElapsed: document.getElementById('kpi-elapsed'),
  baselineNote: document.getElementById('baseline-note'),
  sectionCount: document.getElementById('section-count'),
  sectionsTbody: document.getElementById('sections-tbody'),
  resultSearch: document.getElementById('result-search'),
  resultTabs: document.getElementById('result-tabs'),
  activeSectionPill: document.getElementById('active-section-pill'),
  activeSectionName: document.getElementById('active-section-name'),
  clearSectionBtn: document.getElementById('clear-section-btn'),
  resultsList: document.getElementById('results-list'),
  resultsFooter: document.getElementById('results-footer'),
  showMoreBtn: document.getElementById('show-more-btn'),
  resultsShowing: document.getElementById('results-showing'),
  inspector: document.getElementById('inspector'),
  inspectorTitle: document.getElementById('inspector-title'),
  inspectorMeta: document.getElementById('inspector-meta'),
  inspectorStatus: document.getElementById('inspector-status'),
  inspectorSource: document.getElementById('inspector-source'),
  rerunOneBtn: document.getElementById('rerun-one-btn'),
  closeInspectorBtn: document.getElementById('close-inspector-btn'),
};

const PAGE_SIZE = 200;

let suiteInfo = null;
let baseline = null;
let harnessCache = null;

let activeRun = null;
let results = [];
let resultsByKey = new Map();
let currentDiff = {regressions: [], fixes: [], changes: [], removed: []};
let activeTab = 'non-passing';
let activeSection = null;
let visibleLimit = PAGE_SIZE;
let selectedItem = null;
let lastRunMeta = null;
let lastElapsedMs = 0;

els.workersInput.value = String(Math.min(8, Math.max(2, navigator.hardwareConcurrency || 4)));

function formatNum(n) {
  return n.toLocaleString();
}

function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

async function init() {
  try {
    const infoRes = await fetch('/api/info');
    suiteInfo = await infoRes.json();
    const shortCommit = suiteInfo.commit ? suiteInfo.commit.slice(0, 12) : 'unknown';
    let metaText = `${formatNum(suiteInfo.totalFiles)} test files · commit ${shortCommit}`;

    if (suiteInfo.hasBaseline) {
      const bRes = await fetch('/baseline.json');
      if (bRes.ok) {
        baseline = await bRes.json();
        const bCommit = baseline.commit ? baseline.commit.slice(0, 12) : 'unknown';
        metaText += ` · baseline ${baseline.summary.passed}/${baseline.summary.total} (${bCommit})`;
      }
    } else {
      metaText += ' · no baseline.json';
    }
    els.suiteMeta.textContent = metaText;
    renderSections(suiteInfo.sections.map((s) => ({
      section: s.name,
      total: s.count,
      passed: 0,
      failed: 0,
      timedOut: 0,
      placeholder: true,
    })));
  } catch (err) {
    els.suiteMeta.textContent = `Error loading suite info: ${err.message}`;
  }
}

async function ensureHarnesses() {
  if (!harnessCache) {
    const res = await fetch('/api/harnesses');
    if (!res.ok) throw new Error(`Failed to load harnesses (${res.status})`);
    harnessCache = await res.json();
  }
  return harnessCache;
}

async function fetchBatchSources(ids) {
  const res = await fetch('/api/batch', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ids}),
  });
  if (!res.ok) throw new Error(`Failed to load batch sources (${res.status})`);
  const data = await res.json();
  return data.sources;
}

function classifyDelta(result) {
  if (!baseline || !baseline.nonPassing) return null;
  const expected = Object.prototype.hasOwnProperty.call(baseline.nonPassing, result.key)
    ? baseline.nonPassing[result.key]
    : 'pass';
  if (result.code === expected) return null;
  if (expected === 'pass' && result.status !== 'pass') return {kind: 'regression', expected};
  if (expected !== 'pass' && result.status === 'pass') return {kind: 'fix', expected};
  return {kind: 'change', expected};
}

function updateSummaryUI(elapsedMs, isFullRun = false) {
  let passed = 0;
  let failed = 0;
  let timedOut = 0;
  for (const r of results) {
    if (r.status === 'pass') passed++;
    else if (r.status === 'timeout') timedOut++;
    else failed++;
  }
  const total = results.length;
  const pct = total ? ((passed / total) * 100).toFixed(1) : '0.0';
  els.kpiPassed.textContent = total ? `${formatNum(passed)} (${pct}%)` : '—';
  els.kpiFailed.textContent = total ? formatNum(failed) : '—';
  els.kpiTimeout.textContent = total ? formatNum(timedOut) : '—';
  els.kpiElapsed.textContent = `${(elapsedMs / 1000).toFixed(1)}s`;

  if (baseline) {
    currentDiff = compareWithBaseline(results, baseline, {isFullRun});
    els.kpiRegressions.textContent = formatNum(currentDiff.regressions.length);
    els.kpiFixes.textContent = formatNum(currentDiff.fixes.length);
    els.kpiChanges.textContent = formatNum(currentDiff.changes.length);
  } else {
    currentDiff = {regressions: [], fixes: [], changes: [], removed: []};
    els.kpiRegressions.textContent = '—';
    els.kpiFixes.textContent = '—';
    els.kpiChanges.textContent = '—';
  }

  document.getElementById('badge-non-passing').textContent = formatNum(failed + timedOut);
  document.getElementById('badge-regressions').textContent = formatNum(currentDiff.regressions.length);
  document.getElementById('badge-fixes').textContent = formatNum(currentDiff.fixes.length);
  document.getElementById('badge-changes').textContent = formatNum(currentDiff.changes.length);
  document.getElementById('badge-removed').textContent = formatNum(currentDiff.removed.length);
  document.getElementById('badge-timeouts').textContent = formatNum(timedOut);
  document.getElementById('badge-passing').textContent = formatNum(passed);

  if (total > 0) {
    renderSections(summarizeBySection(results));
  }
}

function renderSections(sections) {
  els.sectionCount.textContent = `${sections.length} sections`;
  const frag = document.createDocumentFragment();
  for (const s of sections) {
    const tr = document.createElement('tr');
    if (activeSection === s.section) tr.classList.add('selected');
    const rate = s.total && !s.placeholder ? (s.passed / s.total) * 100 : 0;
    const rateCell = s.placeholder
      ? `<span class="muted">${formatNum(s.total)} files</span>`
      : `<div class="rate-wrap"><div class="rate-track"><div class="rate-fill" style="width:${rate.toFixed(1)}%"></div></div><span>${rate.toFixed(0)}%</span></div>`;
    tr.innerHTML = `
      <td>${escapeHtml(s.section)}</td>
      <td class="num">${s.placeholder ? '—' : formatNum(s.passed)}</td>
      <td class="num">${s.placeholder ? '—' : formatNum(s.failed)}</td>
      <td class="num">${s.placeholder ? '—' : formatNum(s.timedOut)}</td>
      <td class="bar-col">${rateCell}</td>
    `;
    tr.addEventListener('click', () => {
      activeSection = activeSection === s.section ? null : s.section;
      visibleLimit = PAGE_SIZE;
      els.activeSectionPill.hidden = !activeSection;
      if (activeSection) els.activeSectionName.textContent = activeSection;
      renderSections(results.length ? summarizeBySection(results) : sections);
      renderResults();
    });
    frag.appendChild(tr);
  }
  els.sectionsTbody.replaceChildren(frag);
}

function getFilteredTabItems() {
  let list;
  switch (activeTab) {
    case 'regressions':
      list = currentDiff.regressions;
      break;
    case 'fixes':
      list = currentDiff.fixes;
      break;
    case 'changes':
      list = currentDiff.changes;
      break;
    case 'removed':
      list = currentDiff.removed.map((item) => ({
        key: item.key,
        id: item.key.split('::')[0],
        mode: item.key.split('::')[1] || '',
        status: 'removed',
        code: 'removed',
        expected: item.expected,
        error: `Removed from suite (was ${item.expected})`,
        steps: 0,
      }));
      break;
    case 'timeouts':
      list = results.filter((r) => r.status === 'timeout');
      break;
    case 'passing':
      list = results.filter((r) => r.status === 'pass');
      break;
    case 'non-passing':
    default:
      list = results.filter((r) => r.status !== 'pass');
      break;
  }

  if (activeSection) {
    list = list.filter((r) => getSection(r.id) === activeSection);
  }
  const q = els.resultSearch.value.trim().toLowerCase();
  if (q) {
    list = list.filter((r) =>
      r.key.toLowerCase().includes(q) || (r.error && r.error.toLowerCase().includes(q))
    );
  }
  return list;
}

function renderResults() {
  const items = getFilteredTabItems();
  if (items.length === 0) {
    const emptyMsg = results.length === 0
      ? 'Click <strong>Run tests</strong> to begin.'
      : 'No matching tests in this view.';
    els.resultsList.innerHTML = `<div class="empty muted">${emptyMsg}</div>`;
    els.resultsFooter.hidden = true;
    return;
  }

  const shown = items.slice(0, visibleLimit);
  const frag = document.createDocumentFragment();
  for (const r of shown) {
    const row = document.createElement('div');
    row.className = 'result-row';
    if (selectedItem && selectedItem.key === r.key) row.classList.add('selected');
    const delta = r.status === 'removed' ? null : classifyDelta(r);
    let badgeHtml = `<span class="tag ${escapeHtml(r.status)}">${escapeHtml(r.code)}</span>`;
    if (delta) {
      badgeHtml = `<span class="tag ${delta.kind}">${delta.kind}: ${escapeHtml(delta.expected)} → ${escapeHtml(r.code)}</span>`;
    }
    row.innerHTML = `
      <div class="result-top">
        <span>${escapeHtml(r.key)}</span>
        ${badgeHtml}
      </div>
      ${r.error ? `<div class="result-err">${escapeHtml(r.error)}</div>` : ''}
    `;
    row.addEventListener('click', () => openInspector(r));
    frag.appendChild(row);
  }
  els.resultsList.replaceChildren(frag);

  if (items.length > shown.length) {
    els.resultsFooter.hidden = false;
    els.resultsShowing.textContent = `Showing ${formatNum(shown.length)} of ${formatNum(items.length)}`;
  } else {
    els.resultsFooter.hidden = true;
  }
}

async function openInspector(item) {
  selectedItem = item;
  renderResults();
  els.inspector.hidden = false;
  els.inspectorTitle.textContent = item.key;
  els.rerunOneBtn.disabled = item.status === 'removed';

  const delta = item.status === 'removed' ? null : classifyDelta(item);
  const parts = [`Status: ${item.code}`];
  if (delta) parts.push(`Baseline: ${delta.expected} (${delta.kind})`);
  if (item.steps) parts.push(`Steps: ${formatNum(item.steps)}`);
  if (item.error) parts.push(`Error: ${item.error}`);
  els.inspectorStatus.textContent = parts.join('\n');
  els.inspectorSource.textContent = 'Loading source…';
  els.inspectorMeta.textContent = '';

  try {
    const res = await fetch(`/test262/${encodeURI(item.id)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const src = await res.text();
    els.inspectorSource.textContent = src;
    try {
      const rec = parseTestRecord(src, item.id);
      const metaParts = [];
      if (rec.description) metaParts.push(rec.description.replace(/\s+/g, ' ').trim());
      if (Object.prototype.hasOwnProperty.call(rec, 'negative')) {
        metaParts.push(`@negative ${rec.negative || '.'}`);
      }
      if (Object.prototype.hasOwnProperty.call(rec, 'onlyStrict')) metaParts.push('@onlyStrict');
      if (Object.prototype.hasOwnProperty.call(rec, 'noStrict')) metaParts.push('@noStrict');
      els.inspectorMeta.textContent = metaParts.join(' · ');
    } catch {
      els.inspectorMeta.textContent = '';
    }
  } catch (err) {
    els.inspectorSource.textContent = `Could not load source: ${err.message}`;
  }
}

function stopRun() {
  if (!activeRun) return;
  activeRun.cancelled = true;
  for (const s of activeRun.slots) {
    if (s.timer) clearTimeout(s.timer);
    s.worker.terminate();
  }
  activeRun = null;
  els.runBtn.disabled = false;
  els.stopBtn.disabled = true;
  els.progressText.textContent = 'Stopped';
}

function createWorkerSlot(run) {
  const worker = new Worker('/web/worker.mjs', {type: 'module'});
  const slot = {worker, current: null, timer: null, ready: false};
  slot.readyPromise = new Promise((resolve, reject) => {
    const onInit = (ev) => {
      const msg = ev.data;
      if (msg.type === 'ready') {
        worker.removeEventListener('message', onInit);
        slot.ready = true;
        resolve();
      } else if (msg.type === 'error') {
        worker.removeEventListener('message', onInit);
        reject(new Error(msg.error));
      }
    };
    worker.addEventListener('message', onInit);
    worker.addEventListener('error', (err) => reject(new Error(err.message || 'Worker error')));
    worker.postMessage({
      type: 'init',
      target: run.target,
      baseHarness: run.harnesses.baseHarness,
      extraHarnesses: run.harnesses.extraHarnesses,
    });
  });

  worker.addEventListener('message', (ev) => {
    if (run.cancelled) return;
    const msg = ev.data;
    if (msg.type === 'batchDone') {
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.current = null;
      for (const r of msg.results) {
        results.push(r);
        resultsByKey.set(r.key, r);
      }
      run.filesDone += msg.fileCount;
      updateProgress(run);
      dispatchNext(run, slot);
    } else if (msg.type === 'batchError') {
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.current = null;
      els.progressText.textContent = `Worker error: ${msg.error}`;
      stopRun();
    }
  });

  return slot;
}

function updateProgress(run) {
  const pct = run.totalFiles ? (run.filesDone / run.totalFiles) * 100 : 100;
  els.progressBar.style.width = `${pct.toFixed(1)}%`;
  const elapsed = Date.now() - run.startTime;
  els.progressText.textContent = `${formatNum(run.filesDone)}/${formatNum(run.totalFiles)} files · ${formatNum(results.length)} runs`;
  if (run.filesDone === run.totalFiles || run.filesDone % 100 < 25) {
    updateSummaryUI(elapsed, run.isFullRun);
    renderResults();
  }
}

async function handleSlotTimeout(run, slot) {
  if (run.cancelled || !slot.current) return;
  const timedOutBatch = slot.current;
  slot.current = null;
  slot.timer = null;
  slot.worker.terminate();

  if (timedOutBatch.items.length > 1) {
    for (const item of timedOutBatch.items) {
      run.queue.push({batchId: run.nextBatchId++, items: [item], isRetry: true});
    }
  } else {
    const item = timedOutBatch.items[0];
    const mode = item.mode || (run.modeOption === 'strict' ? 'strict' : 'non-strict');
    const r = {
      key: `${item.id}::${mode}`,
      id: item.id,
      mode,
      status: 'timeout',
      code: 'timeout:wall',
      error: `Exceeded ${run.timeoutMs / 1000}s wall-clock timeout`,
      steps: 0,
    };
    results.push(r);
    resultsByKey.set(r.key, r);
    run.filesDone += 1;
    updateProgress(run);
  }

  const idx = run.slots.indexOf(slot);
  const replacement = createWorkerSlot(run);
  if (idx !== -1) run.slots[idx] = replacement;
  try {
    await replacement.readyPromise;
    if (!run.cancelled) dispatchNext(run, replacement);
  } catch (err) {
    els.progressText.textContent = `Worker restart failed: ${err.message}`;
    stopRun();
  }
}

async function dispatchNext(run, slot) {
  if (run.cancelled || slot.current) return;
  if (run.queue.length === 0) {
    if (run.filesDone >= run.totalFiles) {
      finishRun(run);
    }
    return;
  }
  const batch = run.queue.shift();
  slot.current = batch;
  const limit = batch.items.length === 1 ? run.timeoutMs : Math.max(run.timeoutMs * 2, 30000);
  slot.timer = setTimeout(() => handleSlotTimeout(run, slot), limit);

  try {
    // Load sources lazily in batches to keep startup instant and memory light.
    const needSources = batch.items.filter((it) => typeof it.source !== 'string');
    if (needSources.length > 0) {
      const map = await fetchBatchSources(needSources.map((it) => it.id));
      for (const it of needSources) {
        it.source = map[it.id] || '';
      }
    }
    if (run.cancelled) return;
    slot.worker.postMessage({
      type: 'batch',
      batchId: batch.batchId,
      target: run.target,
      modeOption: run.modeOption,
      maxSteps: run.maxSteps,
      items: batch.items,
    });
  } catch (err) {
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    slot.current = null;
    els.progressText.textContent = `Error: ${err.message}`;
    stopRun();
  }
}

function finishRun(run) {
  if (run.cancelled) return;
  run.cancelled = true;
  for (const s of run.slots) {
    if (s.timer) clearTimeout(s.timer);
    s.worker.terminate();
  }
  activeRun = null;
  results.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const elapsed = Date.now() - run.startTime;
  lastElapsedMs = elapsed;
  updateSummaryUI(elapsed, run.isFullRun);
  renderResults();
  els.runBtn.disabled = false;
  els.stopBtn.disabled = true;
  els.downloadBaselineBtn.disabled = results.length === 0;
  els.progressBar.style.width = '100%';
  els.progressText.textContent = `Done: ${formatNum(results.length)} runs in ${(elapsed / 1000).toFixed(1)}s`;
}

async function startRun() {
  if (activeRun) return;
  els.runBtn.disabled = true;
  els.stopBtn.disabled = false;
  els.downloadBaselineBtn.disabled = true;
  els.baselineNote.hidden = true;
  els.progressBar.style.width = '0%';
  els.progressText.textContent = 'Loading test list…';

  results = [];
  resultsByKey = new Map();
  currentDiff = {regressions: [], fixes: [], changes: [], removed: []};
  visibleLimit = PAGE_SIZE;

  try {
    const filter = els.filterInput.value.trim();
    const modeOption = els.modeSelect.value;
    const target = els.targetSelect.value;
    const includeIntl = els.includeIntl.checked;
    const workerCount = Math.max(1, Math.min(32, Number(els.workersInput.value) || 4));
    const maxSteps = Math.max(1000, Number(els.maxStepsInput.value) || 2_000_000);
    const timeoutMs = Math.max(1, Number(els.timeoutInput.value) || 10) * 1000;

    const [harnesses, listRes] = await Promise.all([
      ensureHarnesses(),
      fetch(`/api/tests?includeIntl=${includeIntl}&filter=${encodeURIComponent(filter)}`),
    ]);
    const {files} = await listRes.json();

    if (files.length === 0) {
      els.progressText.textContent = 'No matching tests found.';
      els.runBtn.disabled = false;
      els.stopBtn.disabled = true;
      renderResults();
      return;
    }

    const isFullRun = !filter &&
      baseline &&
      modeOption === (baseline.mode || 'both') &&
      includeIntl === Boolean(baseline.includeIntl);

    if (baseline) {
      const notes = [];
      if (baseline.commit && suiteInfo?.commit && baseline.commit !== suiteInfo.commit) {
        notes.push(`baseline commit (${baseline.commit.slice(0, 12)}) differs from suite (${suiteInfo.commit.slice(0, 12)})`);
      }
      if (!filter && baseline.mode && baseline.mode !== modeOption) {
        notes.push(`baseline mode (${baseline.mode}) differs from selected mode (${modeOption})`);
      }
      if (notes.length > 0) {
        els.baselineNote.textContent = `Note: ${notes.join('; ')}.`;
        els.baselineNote.hidden = false;
      }
    }

    const chunkSize = 25;
    const queue = [];
    for (let i = 0; i < files.length; i += chunkSize) {
      queue.push({
        batchId: queue.length,
        items: files.slice(i, i + chunkSize).map((id) => ({id})),
      });
    }

    lastRunMeta = {
      commit: suiteInfo?.commit || '',
      mode: modeOption,
      includeIntl,
    };

    const run = {
      cancelled: false,
      target,
      modeOption,
      maxSteps,
      timeoutMs,
      harnesses,
      queue,
      nextBatchId: queue.length,
      totalFiles: files.length,
      filesDone: 0,
      isFullRun,
      startTime: Date.now(),
      slots: [],
    };
    activeRun = run;

    const count = Math.min(workerCount, queue.length);
    els.progressText.textContent = `Starting ${count} worker${count === 1 ? '' : 's'}…`;
    for (let i = 0; i < count; i++) {
      run.slots.push(createWorkerSlot(run));
    }
    await Promise.all(run.slots.map((s) => s.readyPromise));
    if (run.cancelled) return;
    for (const s of run.slots) {
      dispatchNext(run, s);
    }
  } catch (err) {
    els.progressText.textContent = `Error: ${err.message}`;
    els.runBtn.disabled = false;
    els.stopBtn.disabled = true;
    activeRun = null;
  }
}

async function rerunSelectedTest() {
  if (!selectedItem || selectedItem.status === 'removed' || activeRun) return;
  els.rerunOneBtn.disabled = true;
  els.inspectorStatus.textContent = 'Re-running…';
  try {
    const harnesses = await ensureHarnesses();
    const sources = await fetchBatchSources([selectedItem.id]);
    const worker = new Worker('/web/worker.mjs', {type: 'module'});
    const target = els.targetSelect.value;
    const maxSteps = Math.max(1000, Number(els.maxStepsInput.value) || 2_000_000);
    const timeoutMs = Math.max(1, Number(els.timeoutInput.value) || 10) * 1000;

    const updated = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.terminate();
        resolve({
          key: selectedItem.key,
          id: selectedItem.id,
          mode: selectedItem.mode,
          status: 'timeout',
          code: 'timeout:wall',
          error: `Exceeded ${timeoutMs / 1000}s wall-clock timeout`,
          steps: 0,
        });
      }, timeoutMs);
      worker.addEventListener('message', (ev) => {
        const msg = ev.data;
        if (msg.type === 'ready') {
          worker.postMessage({
            type: 'batch',
            batchId: 0,
            target,
            maxSteps,
            items: [{id: selectedItem.id, mode: selectedItem.mode, source: sources[selectedItem.id] || ''}],
          });
        } else if (msg.type === 'batchDone') {
          clearTimeout(timer);
          worker.terminate();
          resolve(msg.results[0]);
        } else if (msg.type === 'error' || msg.type === 'batchError') {
          clearTimeout(timer);
          worker.terminate();
          reject(new Error(msg.error));
        }
      });
      worker.postMessage({
        type: 'init',
        target,
        baseHarness: harnesses.baseHarness,
        extraHarnesses: harnesses.extraHarnesses,
      });
    });

    const idx = results.findIndex((r) => r.key === updated.key);
    if (idx !== -1) results[idx] = updated;
    resultsByKey.set(updated.key, updated);
    selectedItem = updated;
    updateSummaryUI(lastElapsedMs, false);
    await openInspector(updated);
  } catch (err) {
    els.inspectorStatus.textContent = `Re-run failed: ${err.message}`;
  } finally {
    els.rerunOneBtn.disabled = false;
  }
}

function downloadBaseline() {
  if (!results.length) return;
  const data = buildBaseline(results, lastRunMeta || {});
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], {type: 'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'baseline.json';
  a.click();
  URL.revokeObjectURL(url);
}

els.runBtn.addEventListener('click', startRun);
els.stopBtn.addEventListener('click', stopRun);
els.downloadBaselineBtn.addEventListener('click', downloadBaseline);
els.rerunOneBtn.addEventListener('click', rerunSelectedTest);
els.closeInspectorBtn.addEventListener('click', () => {
  els.inspector.hidden = true;
  selectedItem = null;
  renderResults();
});
els.clearSectionBtn.addEventListener('click', () => {
  activeSection = null;
  els.activeSectionPill.hidden = true;
  if (results.length) renderSections(summarizeBySection(results));
  renderResults();
});
els.showMoreBtn.addEventListener('click', () => {
  visibleLimit += PAGE_SIZE;
  renderResults();
});
els.resultSearch.addEventListener('input', () => {
  visibleLimit = PAGE_SIZE;
  renderResults();
});
els.resultTabs.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-tab]');
  if (!btn) return;
  activeTab = btn.dataset.tab;
  visibleLimit = PAGE_SIZE;
  for (const b of els.resultTabs.querySelectorAll('button[data-tab]')) {
    b.classList.toggle('active', b === btn);
  }
  renderResults();
});

init();
