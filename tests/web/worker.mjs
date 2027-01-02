import {getTestModes, parseTestRecord, runSingleTest} from '../core.mjs';

let InterpreterClass = null;
let loadedTarget = null;
let baseHarness = null;
let extraHarnesses = null;

async function ensureEngine(target) {
  if (InterpreterClass && loadedTarget === target) {
    return;
  }
  const indirectEval = eval;
  if (target === 'compiled') {
    const res = await fetch('/acorn_interpreter.js');
    if (!res.ok) throw new Error(`Failed to load /acorn_interpreter.js (${res.status})`);
    indirectEval(await res.text());
  } else {
    const [acornRes, interpRes] = await Promise.all([
      fetch('/acorn.js'),
      fetch('/interpreter.js'),
    ]);
    if (!acornRes.ok) throw new Error(`Failed to load /acorn.js (${acornRes.status})`);
    if (!interpRes.ok) throw new Error(`Failed to load /interpreter.js (${interpRes.status})`);
    indirectEval(await acornRes.text());
    indirectEval(await interpRes.text());
  }
  if (typeof globalThis.Interpreter !== 'function') {
    throw new Error('Interpreter constructor not found after loading engine scripts.');
  }
  InterpreterClass = globalThis.Interpreter;
  loadedTarget = target;
}

self.addEventListener('message', async (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'init') {
    try {
      baseHarness = msg.baseHarness;
      extraHarnesses = msg.extraHarnesses;
      await ensureEngine(msg.target);
      self.postMessage({type: 'ready'});
    } catch (err) {
      self.postMessage({type: 'error', error: err.message || String(err)});
    }
    return;
  }

  if (msg.type === 'batch') {
    try {
      await ensureEngine(msg.target);
      const out = [];
      for (const item of msg.items) {
        if (item.mode) {
          // Explicit single-test execution (used for watchdog retries & re-run).
          const record = parseTestRecord(item.source, item.id);
          out.push(await runSingleTest({
            InterpreterClass,
            testId: item.id,
            source: item.source,
            record,
            mode: item.mode,
            baseHarness,
            extraHarnesses,
            maxSteps: msg.maxSteps,
          }));
        } else {
          const record = parseTestRecord(item.source, item.id);
          const modes = getTestModes(record, msg.modeOption);
          for (const mode of modes) {
            out.push(await runSingleTest({
              InterpreterClass,
              testId: item.id,
              source: item.source,
              record,
              mode,
              baseHarness,
              extraHarnesses,
              maxSteps: msg.maxSteps,
            }));
          }
        }
      }
      self.postMessage({
        type: 'batchDone',
        batchId: msg.batchId,
        fileCount: msg.items.length,
        results: out,
      });
    } catch (err) {
      self.postMessage({
        type: 'batchError',
        batchId: msg.batchId,
        error: err.message || String(err),
      });
    }
  }
});
