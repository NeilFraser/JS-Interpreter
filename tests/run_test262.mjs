#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {Worker} from 'node:worker_threads';
import {
  BASE_HARNESS_FILES,
  DEFAULT_MAX_STEPS,
  buildBaseline,
  compareWithBaseline,
  getTestModes,
  parseTestRecord,
  runSingleTest,
  summarizeBySection,
} from './core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.dirname(__dirname);
const test262Root = path.join(__dirname, 'test262-es5-tests');
const suiteRoot = path.join(test262Root, 'test', 'suite');
const harnessRoot = path.join(test262Root, 'test', 'harness');
const defaultBaselinePath = path.join(__dirname, 'baseline.json');

const HELP = `Usage: node tests/run_test262.mjs [options]

Options:
  --filter <pattern>       Run only tests whose path contains <pattern> (repeatable)
  --mode <mode>            Strictness mode: both, non-strict, strict (default: both)
  --compiled               Test compiled acorn_interpreter.js instead of source files
  --jobs <n>               Number of worker threads (default: CPU count; 1 = in-process)
  --max-steps <n>          Max interpreter steps per test (default: ${DEFAULT_MAX_STEPS})
  --timeout-ms <n>         Wall-clock timeout per test/stall recovery in ms (default: 15000)
  --include-intl           Include intl402 tests (excluded by default)
  --baseline <path>        Path to baseline JSON file (default: tests/baseline.json)
  --update-baseline        Write current results to the baseline file
  --no-baseline            Skip baseline comparison
  --verbose                Print error details for unexpected failures (and deltas)
  --show-all               Print error details for every failing test
  --help                   Show this help message

Exit code (lenient):
  0 if no regressions (unexpected failures) occur relative to the baseline.
  1 if any regression occurs or a fatal runner error happens.
  All changes from baseline (regressions, fixes, status changes, removed) are printed.
`;

function collectJsFiles(dir, baseDir, out) {
  const entries = fs.readdirSync(dir, {withFileTypes: true});
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, baseDir, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      out.push(rel);
    }
  }
}

function readGitHead(dir) {
  try {
    const headPath = path.join(dir, '.git', 'HEAD');
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (head.startsWith('ref: ')) {
      const refPath = path.join(dir, '.git', head.slice(5).trim());
      return fs.readFileSync(refPath, 'utf8').trim();
    }
    return head;
  } catch {
    return '';
  }
}

function loadHarnesses() {
  const baseHarness = BASE_HARNESS_FILES.map((name) => ({
    name,
    source: fs.readFileSync(path.join(harnessRoot, name), 'utf8'),
  }));
  const extraHarnesses = {};
  for (const entry of fs.readdirSync(harnessRoot, {withFileTypes: true})) {
    if (entry.isFile() && entry.name.endsWith('.js')) {
      extraHarnesses[entry.name] = fs.readFileSync(path.join(harnessRoot, entry.name), 'utf8');
    }
  }
  return {baseHarness, extraHarnesses};
}

async function runInProcess(tasks, opts) {
  const require = createRequire(import.meta.url);
  if (opts.compiled) {
    require(path.join(repoRoot, 'acorn_interpreter.js'));
  } else {
    globalThis.acorn = require(path.join(repoRoot, 'acorn.js'));
    require(path.join(repoRoot, 'interpreter.js'));
  }
  const InterpreterClass = globalThis.Interpreter;
  const results = [];
  let done = 0;
  for (const task of tasks) {
    const source = fs.readFileSync(path.join(suiteRoot, task.id), 'utf8');
    results.push(await runSingleTest({
      InterpreterClass,
      testId: task.id,
      source,
      mode: task.mode,
      baseHarness: opts.baseHarness,
      extraHarnesses: opts.extraHarnesses,
      maxSteps: opts.maxSteps,
    }));
    done++;
    if (process.stderr.isTTY && (done % 250 === 0 || done === tasks.length)) {
      process.stderr.write(`\rProgress: ${done}/${tasks.length}`);
    }
  }
  if (process.stderr.isTTY) process.stderr.write('\n');
  return results;
}

function runInWorkers(tasks, opts) {
  const chunkSize = 25;
  const queue = [];
  for (let i = 0; i < tasks.length; i += chunkSize) {
    queue.push({batchId: queue.length, tasks: tasks.slice(i, i + chunkSize), reportStart: false});
  }

  const workerCount = Math.min(opts.jobs, queue.length);
  const workerPath = path.join(__dirname, 'worker.mjs');
  const results = [];
  let completed = 0;
  let failed = false;
  const timeoutMs = opts.timeoutMs;
  const batchTimeoutMs = Math.max(timeoutMs * 2, 30000);
  let nextBatchId = queue.length;

  const createWorkerObj = () => {
    const worker = new Worker(workerPath, {
      workerData: {
        repoRoot,
        suiteRoot,
        compiled: opts.compiled,
        baseHarness: opts.baseHarness,
        extraHarnesses: opts.extraHarnesses,
        maxSteps: opts.maxSteps,
      },
    });
    return {worker, current: null, timer: null, currentIndex: 0};
  };

  return new Promise((resolve, reject) => {
    const slots = [];
    const finishAll = (err) => {
      if (failed) return;
      failed = true;
      for (const s of slots) {
        if (s.timer) clearTimeout(s.timer);
        s.worker.terminate();
      }
      reject(err);
    };

    const recordResults = (batchResults) => {
      for (const r of batchResults) {
        results.push(r);
      }
      completed += batchResults.length;
      if (process.stderr.isTTY && (completed % 250 < chunkSize || completed === tasks.length)) {
        process.stderr.write(`\rProgress: ${completed}/${tasks.length}`);
      }
      if (completed === tasks.length) {
        if (process.stderr.isTTY) process.stderr.write('\n');
        for (const s of slots) {
          if (s.timer) clearTimeout(s.timer);
          s.worker.terminate();
        }
        resolve(results);
        return true;
      }
      return false;
    };

    const attachHandlers = (slot) => {
      slot.worker.on('message', (msg) => {
        if (failed) return;
        if (typeof msg.started === 'number') {
          slot.currentIndex = msg.started;
          return;
        }
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = null;
        }
        slot.current = null;
        if (!recordResults(msg.results)) {
          dispatch(slot);
        }
      });
      slot.worker.on('error', finishAll);
      slot.worker.on('exit', (code) => {
        if (!failed && slot.current && code !== 0) {
          finishAll(new Error(`Worker exited unexpectedly with code ${code}`));
        }
      });
    };

    const handleTimeout = (slot) => {
      if (failed || !slot.current) return;
      const timedOutBatch = slot.current;
      slot.current = null;
      slot.timer = null;
      const oldWorker = slot.worker;
      oldWorker.removeAllListeners();
      oldWorker.on('error', () => {});
      oldWorker.terminate();

      if (timedOutBatch.tasks.length > 1) {
        // Re-queue each task individually with start reporting so only the
        // truly hung test(s) get marked timeout:wall.
        for (const t of timedOutBatch.tasks) {
          queue.push({batchId: nextBatchId++, tasks: [t], reportStart: true});
        }
      } else {
        const t = timedOutBatch.tasks[0];
        const key = `${t.id}::${t.mode}`;
        if (recordResults([{
          key,
          id: t.id,
          mode: t.mode,
          status: 'timeout',
          code: 'timeout:wall',
          error: `Exceeded ${timeoutMs}ms wall-clock timeout`,
          steps: 0,
        }])) {
          return;
        }
      }

      slot.worker = createWorkerObj().worker;
      attachHandlers(slot);
      dispatch(slot);
    };

    const dispatch = (slot) => {
      if (failed || slot.current) return;
      if (queue.length === 0) return;
      const batch = queue.shift();
      slot.current = batch;
      slot.currentIndex = 0;
      const limit = batch.tasks.length === 1 ? timeoutMs : batchTimeoutMs;
      slot.timer = setTimeout(() => handleTimeout(slot), limit);
      slot.worker.postMessage(batch);
    };

    for (let i = 0; i < workerCount; i++) {
      const slot = createWorkerObj();
      slots.push(slot);
      attachHandlers(slot);
      dispatch(slot);
    }
  });
}

function printDeltaList(title, items, limit, showError) {
  if (!items.length) return;
  console.log(`\n${title} (${items.length}):`);
  const shown = items.slice(0, limit);
  for (const item of shown) {
    const exp = item.expected ? ` [was ${item.expected}]` : '';
    const got = item.code ? ` -> ${item.code}` : '';
    console.log(`  ${item.key}${exp}${got}`);
    if (showError && item.error) {
      console.log(`    ${item.error}`);
    }
  }
  if (items.length > limit) {
    console.log(`  ... and ${items.length - limit} more (use --verbose to inspect or filter)`);
  }
}

async function main() {
  const {values} = parseArgs({
    options: {
      filter: {type: 'string', multiple: true, default: []},
      mode: {type: 'string', default: 'both'},
      compiled: {type: 'boolean', default: false},
      jobs: {type: 'string'},
      'max-steps': {type: 'string'},
      'timeout-ms': {type: 'string'},
      'include-intl': {type: 'boolean', default: false},
      baseline: {type: 'string', default: defaultBaselinePath},
      'update-baseline': {type: 'boolean', default: false},
      'no-baseline': {type: 'boolean', default: false},
      verbose: {type: 'boolean', default: false},
      'show-all': {type: 'boolean', default: false},
      help: {type: 'boolean', default: false},
    },
    strict: true,
  });

  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  if (!fs.existsSync(suiteRoot) || !fs.existsSync(harnessRoot)) {
    console.error(
      `Test262 ES5 suite not found at ${test262Root}.\n` +
      'Run ./tests/fetch_test262.sh first.'
    );
    process.exit(1);
  }

  if (!['both', 'non-strict', 'strict'].includes(values.mode)) {
    console.error(`Invalid --mode "${values.mode}". Expected: both, non-strict, or strict.`);
    process.exit(1);
  }

  const jobs = values.jobs ? Number(values.jobs) : Math.max(1, os.cpus().length);
  if (!Number.isInteger(jobs) || jobs < 1) {
    console.error(`Invalid --jobs "${values.jobs}".`);
    process.exit(1);
  }

  const maxSteps = values['max-steps'] ? Number(values['max-steps']) : DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    console.error(`Invalid --max-steps "${values['max-steps']}".`);
    process.exit(1);
  }

  const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : 15000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100) {
    console.error(`Invalid --timeout-ms "${values['timeout-ms']}".`);
    process.exit(1);
  }

  const allFiles = [];
  collectJsFiles(suiteRoot, suiteRoot, allFiles);

  const selectedFiles = allFiles.filter((rel) => {
    if (!values['include-intl'] && rel.startsWith('intl402/')) {
      return false;
    }
    if (values.filter.length > 0) {
      return values.filter.some((f) => rel.includes(f));
    }
    return true;
  });

  const tasks = [];
  for (const id of selectedFiles) {
    const source = fs.readFileSync(path.join(suiteRoot, id), 'utf8');
    const record = parseTestRecord(source, id);
    for (const mode of getTestModes(record, values.mode)) {
      tasks.push({id, mode});
    }
  }

  const {baseHarness, extraHarnesses} = loadHarnesses();
  const commit = readGitHead(test262Root);
  const startTime = Date.now();

  console.log(
    `Running ${tasks.length} Test262 ES5 test executions ` +
    `(${selectedFiles.length} files, mode=${values.mode}, ` +
    `target=${values.compiled ? 'acorn_interpreter.js' : 'interpreter.js'}, ` +
    `jobs=${jobs})...`
  );

  const runnerOpts = {
    compiled: values.compiled,
    baseHarness,
    extraHarnesses,
    maxSteps,
    timeoutMs,
    jobs,
  };

  const results = jobs === 1 || tasks.length <= 25
    ? await runInProcess(tasks, runnerOpts)
    : await runInWorkers(tasks, runnerOpts);

  results.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

  let passed = 0;
  let failed = 0;
  let timedOut = 0;
  for (const r of results) {
    if (r.status === 'pass') passed++;
    else if (r.status === 'timeout') timedOut++;
    else failed++;
  }

  console.log('\nSection summary:');
  for (const s of summarizeBySection(results)) {
    const pct = s.total ? ((s.passed / s.total) * 100).toFixed(1) : '0.0';
    console.log(
      `  ${s.section.padEnd(14)} ${String(s.passed).padStart(5)}/${String(s.total).padEnd(5)} ` +
      `(${pct.padStart(5)}%)  fail=${s.failed}  timeout=${s.timedOut}`
    );
  }

  const pctTotal = results.length ? ((passed / results.length) * 100).toFixed(1) : '0.0';
  console.log(
    `\nTotal: ${passed}/${results.length} passed (${pctTotal}%), ` +
    `${failed} failed, ${timedOut} timed out  [${elapsedSec}s]`
  );

  if (values['show-all']) {
    const nonPassing = results.filter((r) => r.status !== 'pass');
    printDeltaList('All non-passing tests', nonPassing, nonPassing.length, true);
  }

  if (values['update-baseline']) {
    const baseline = buildBaseline(results, {
      commit,
      mode: values.mode,
      includeIntl: values['include-intl'],
    });
    fs.writeFileSync(values.baseline, JSON.stringify(baseline, null, 2) + '\n');
    console.log(`\nWrote baseline to ${values.baseline}`);
    process.exit(0);
  }

  if (values['no-baseline'] || !fs.existsSync(values.baseline)) {
    if (!values['no-baseline']) {
      console.log(`\nNo baseline found at ${values.baseline} (run with --update-baseline to create one).`);
    }
    process.exit(0);
  }

  const baseline = JSON.parse(fs.readFileSync(values.baseline, 'utf8'));
  const isFullRun = values.filter.length === 0 &&
    values.mode === (baseline.mode || 'both') &&
    Boolean(values['include-intl']) === Boolean(baseline.includeIntl);

  if (baseline.commit && commit && baseline.commit !== commit) {
    console.log(
      `\nNote: baseline commit (${baseline.commit.slice(0, 12)}) differs from ` +
      `current test262 commit (${commit.slice(0, 12)}).`
    );
  }
  if (baseline.mode && baseline.mode !== values.mode && values.filter.length === 0) {
    console.log(`\nNote: baseline mode (${baseline.mode}) differs from current mode (${values.mode}).`);
  }

  const diff = compareWithBaseline(results, baseline, {isFullRun});
  const limit = values.verbose ? Infinity : 50;

  if (
    diff.regressions.length === 0 &&
    diff.fixes.length === 0 &&
    diff.changes.length === 0 &&
    diff.removed.length === 0
  ) {
    console.log('\nBaseline comparison: no changes.');
    process.exit(0);
  }

  printDeltaList('Regressions (expected pass)', diff.regressions, limit, true);
  printDeltaList('Fixes (unexpected pass)', diff.fixes, limit, false);
  printDeltaList('Status changes (still non-pass)', diff.changes, limit, values.verbose);
  printDeltaList('Removed from suite', diff.removed, limit, false);

  // Lenient exit code: fail only on regressions.
  process.exit(diff.regressions.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
