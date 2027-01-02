import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {parentPort, workerData} from 'node:worker_threads';
import {runSingleTest} from './core.mjs';

const require = createRequire(import.meta.url);
const {
  repoRoot,
  suiteRoot,
  compiled,
  baseHarness,
  extraHarnesses,
  maxSteps,
} = workerData;

if (compiled) {
  require(path.join(repoRoot, 'acorn_interpreter.js'));
} else {
  globalThis.acorn = require(path.join(repoRoot, 'acorn.js'));
  require(path.join(repoRoot, 'interpreter.js'));
}

const InterpreterClass = globalThis.Interpreter;

parentPort.on('message', async (msg) => {
  if (!msg || !msg.tasks) return;
  const out = [];
  for (let i = 0; i < msg.tasks.length; i++) {
    const task = msg.tasks[i];
    if (msg.reportStart) {
      parentPort.postMessage({batchId: msg.batchId, started: i, key: `${task.id}::${task.mode}`});
    }
    const fullPath = path.join(suiteRoot, task.id);
    const source = fs.readFileSync(fullPath, 'utf8');
    out.push(await runSingleTest({
      InterpreterClass,
      testId: task.id,
      source,
      mode: task.mode,
      baseHarness,
      extraHarnesses,
      maxSteps,
    }));
  }
  parentPort.postMessage({batchId: msg.batchId, results: out});
});
