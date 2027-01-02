/**
 * Pure ES module for parsing, executing, and comparing Test262 ES5 tests
 * against JS-Interpreter.
 *
 * Intentionally free of any `node:*` imports so the same module can be reused
 * by both the Node CLI runner and a future browser-based runner.
 */

/** Base harness files loaded before every test (per Test262 es5-tests). */
export const BASE_HARNESS_FILES = ['cth.js', 'sta.js', 'ed.js'];

/** Default maximum interpreter steps per test before aborting as timeout. */
export const DEFAULT_MAX_STEPS = 2_000_000;

const TEST_RECORD_PATTERN =
    /^((?:(?:\s*\/\/.*)?\r?\n)*)(?:\/\*\*?((?:\s|\S)*?)\*\/\s*\r?\n)?((?:\s|\S)*)$/;
const STARS_PATTERN = /\s*\r?\n\s*\*\s?/g;
const AT_ATTRS_PATTERN = /\s*\r?\n\s*\*\s*@/;
const INCLUDE_PATTERN = /\$INCLUDE\s*\(\s*["']([^"']+)["']\s*\)/g;

function stripStars(text) {
  return text.replace(STARS_PATTERN, '\n').trim();
}

/**
 * Parse a Test262 es5-tests file into its metadata record and test body.
 * Matches tools/packaging/parseTestRecord.py from the es5-tests branch.
 * @param {string} src Full file contents.
 * @param {string} name Test identifier (for error messages).
 * @returns {!Object}
 */
export function parseTestRecord(src, name) {
  const match = TEST_RECORD_PATTERN.exec(src);
  if (!match) {
    throw new Error('Unrecognized test record format: ' + name);
  }
  const record = {
    header: match[1].trim(),
    test: match[3], // Do not trim; preserves line numbers/syntax.
    commentary: '',
  };
  if (match[2]) {
    const propTexts = match[2].split(AT_ATTRS_PATTERN);
    record.commentary = stripStars(propTexts[0]);
    for (let i = 1; i < propTexts.length; i++) {
      const propText = propTexts[i];
      const propMatch = /^\w+/.exec(propText);
      if (!propMatch) {
        throw new Error('Malformed "@" attribute in: ' + name);
      }
      const propName = propMatch[0];
      const propVal = stripStars(propText.slice(propName.length));
      if (Object.prototype.hasOwnProperty.call(record, propName)) {
        // Keep the first occurrence if a test repeats an attribute.
        continue;
      }
      record[propName] = propVal;
    }
  }
  return record;
}

/**
 * Extract unique `$INCLUDE("file.js")` targets from a test body.
 * @param {string} testBody
 * @returns {!Array<string>}
 */
export function extractIncludes(testBody) {
  const includes = new Set();
  INCLUDE_PATTERN.lastIndex = 0;
  let match;
  while ((match = INCLUDE_PATTERN.exec(testBody)) !== null) {
    includes.add(match[1]);
  }
  return Array.from(includes);
}

/**
 * Strip leading whitespace and JS comments and check if the test body starts
 * with a `"use strict"` or `'use strict'` directive.
 * @param {string} src
 * @returns {boolean}
 */
export function startsWithUseStrict(src) {
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' ||
        ch === '\f' || ch === '\v' || ch === '\u00A0' || ch === '\uFEFF') {
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    break;
  }
  const rest = src.slice(i);
  return /^(['"])use strict\1(?:\s*;|\s*(?:\/\/[^\r\n]*)?\r?\n|$)/.test(rest);
}

/**
 * Determine which strictness modes to execute for a test record.
 * @param {!Object} record Parsed test record.
 * @param {string=} modeOption 'both' | 'non-strict' | 'strict'.
 * @returns {!Array<'non-strict'|'strict'>}
 */
export function getTestModes(record, modeOption = 'both') {
  const onlyStrict = Object.prototype.hasOwnProperty.call(record, 'onlyStrict');
  const noStrict = Object.prototype.hasOwnProperty.call(record, 'noStrict');
  if (onlyStrict && noStrict) {
    return [];
  }
  let modes;
  if (onlyStrict) {
    modes = ['strict'];
  } else if (noStrict) {
    modes = ['non-strict'];
  } else {
    modes = ['non-strict', 'strict'];
  }
  if (modeOption === 'strict') {
    return modes.filter((m) => m === 'strict');
  }
  if (modeOption === 'non-strict') {
    return modes.filter((m) => m === 'non-strict');
  }
  return modes;
}

/**
 * Format a baseline key for a test ID and strictness mode.
 * @param {string} testId Relative path under test/suite/.
 * @param {'non-strict'|'strict'} mode
 * @returns {string}
 */
export function makeResultKey(testId, mode) {
  return `${testId}::${mode}`;
}

/**
 * Format a thrown value from JS-Interpreter into a readable string.
 * @param {*} err
 * @returns {string}
 */
function formatError(err) {
  if (err === null || err === undefined) {
    return String(err);
  }
  if (typeof err === 'string') {
    return err;
  }
  if (typeof err.toString === 'function') {
    return err.toString();
  }
  return String(err);
}

/**
 * Test whether a thrown error matches a Test262 `@negative` pattern.
 * Matches tools/packaging/test262.py behavior: an empty pattern matches any
 * error; otherwise evaluate as a regular expression against the error string.
 * @param {*} err
 * @param {string} pattern
 * @returns {boolean}
 */
function matchesNegativePattern(err, pattern) {
  if (!pattern || pattern === '.') {
    return true;
  }
  const text = formatError(err);
  try {
    const re = new RegExp(pattern);
    return re.test(text);
  } catch {
    return text.includes(pattern);
  }
}

/**
 * Execute an interpreter until it completes or hits `maxSteps`, yielding to
 * the event loop whenever it is paused on an async call (such as a browser
 * RegExp Web Worker when REGEXP_MODE === 2).
 * @param {!Object} interpreter
 * @param {!Object} Status
 * @param {number} steps
 * @param {number} maxSteps
 * @returns {!Promise<number>}
 */
async function runToLimit(interpreter, Status, steps, maxSteps) {
  while (steps < maxSteps && interpreter.step()) {
    steps++;
    if (interpreter.getStatus() === Status.ASYNC) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  return steps;
}

/**
 * Execute a single Test262 ES5 test case in a fresh JS-Interpreter instance.
 * @param {{
 *   InterpreterClass: !Function,
 *   testId: string,
 *   source: string,
 *   record?: !Object,
 *   mode: 'non-strict'|'strict',
 *   baseHarness: !Array<{name: string, source: string}>,
 *   extraHarnesses?: !Object<string, string>,
 *   maxSteps?: number,
 * }} opts
 * @returns {!Promise<{
 *   key: string,
 *   id: string,
 *   mode: 'non-strict'|'strict',
 *   status: 'pass'|'fail'|'timeout',
 *   code: string,
 *   error: string,
 *   steps: number,
 * }>}
 */
export async function runSingleTest(opts) {
  const {
    InterpreterClass,
    testId,
    source,
    mode,
    baseHarness,
    extraHarnesses = {},
    maxSteps = DEFAULT_MAX_STEPS,
  } = opts;

  const key = makeResultKey(testId, mode);
  const record = opts.record || parseTestRecord(source, testId);
  const isNegative = Object.prototype.hasOwnProperty.call(record, 'negative');
  const negativePattern = isNegative ? record.negative : '';

  const includes = extractIncludes(record.test);
  const effectiveStrict = mode === 'strict' || startsWithUseStrict(record.test);

  // Build harness code. In strict mode (or when the test body itself starts
  // with "use strict"), initialize the global scope in strict mode so
  // JS-Interpreter's createScope() sets globalScope.strict = true.
  const parts = [
    effectiveStrict
        ? '"use strict";\nvar strict_mode = true;\n'
        : 'var strict_mode = false;\n',
  ];
  for (const h of baseHarness) {
    parts.push(h.source);
  }
  for (const incName of includes) {
    if (!Object.prototype.hasOwnProperty.call(extraHarnesses, incName)) {
      return {
        key,
        id: testId,
        mode,
        status: 'fail',
        code: 'fail:harness',
        error: `Missing $INCLUDE file: ${incName}`,
        steps: 0,
      };
    }
    const incSrc = extraHarnesses[incName];
    if (incSrc) {
      parts.push(incSrc);
    }
  }
  const harnessCode = parts.join('\n;\n');

  let interpreter;
  let steps = 0;
  try {
    interpreter = new InterpreterClass(harnessCode);
    steps = await runToLimit(interpreter, InterpreterClass.Status, steps, maxSteps);
    if (steps >= maxSteps) {
      return {
        key,
        id: testId,
        mode,
        status: 'timeout',
        code: 'timeout:harness',
        error: `Harness exceeded ${maxSteps} steps`,
        steps,
      };
    }
  } catch (err) {
    return {
      key,
      id: testId,
      mode,
      status: 'fail',
      code: 'fail:harness',
      error: `Harness error: ${formatError(err)}`,
      steps,
    };
  }

  // Append the test body separately so syntax/early errors throw before any
  // test code (such as `throw "NotEarlyError";`) executes.
  let thrown = false;
  let thrownValue = undefined;
  let phase = 'runtime';
  try {
    interpreter.appendCode(record.test);
  } catch (err) {
    thrown = true;
    thrownValue = err;
    phase = 'parse';
  }

  if (!thrown) {
    try {
      steps = await runToLimit(interpreter, InterpreterClass.Status, steps, maxSteps);
      if (steps >= maxSteps) {
        return {
          key,
          id: testId,
          mode,
          status: 'timeout',
          code: 'timeout',
          error: `Exceeded ${maxSteps} steps`,
          steps,
        };
      }
    } catch (err) {
      thrown = true;
      thrownValue = err;
      phase = 'runtime';
    }
  }

  if (isNegative) {
    if (!thrown) {
      return {
        key,
        id: testId,
        mode,
        status: 'fail',
        code: 'fail:negative-no-throw',
        error: `Expected error${negativePattern ? ` matching /${negativePattern}/` : ''}, but test completed normally`,
        steps,
      };
    }
    if (!matchesNegativePattern(thrownValue, negativePattern)) {
      return {
        key,
        id: testId,
        mode,
        status: 'fail',
        code: 'fail:negative-mismatch',
        error: `Expected /${negativePattern}/, got: ${formatError(thrownValue)}`,
        steps,
      };
    }
    return {key, id: testId, mode, status: 'pass', code: 'pass', error: '', steps};
  }

  if (thrown) {
    return {
      key,
      id: testId,
      mode,
      status: 'fail',
      code: `fail:${phase}`,
      error: formatError(thrownValue),
      steps,
    };
  }

  return {key, id: testId, mode, status: 'pass', code: 'pass', error: '', steps};
}

/**
 * Group a result into its top-level section name (e.g., "ch15/15.2", "annexB").
 * @param {string} testId
 * @returns {string}
 */
export function getSection(testId) {
  const parts = testId.split('/');
  if (parts.length >= 3 && /^ch\d+$/.test(parts[0])) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

/**
 * Build a compact baseline object from a full run's results.
 * Only non-passing entries are stored in `nonPassing` to keep diffs small.
 * @param {!Array<!Object>} results
 * @param {{commit?: string, mode?: string, includeIntl?: boolean}} meta
 * @returns {!Object}
 */
export function buildBaseline(results, meta = {}) {
  const nonPassing = {};
  let passed = 0;
  let failed = 0;
  let timedOut = 0;
  const sorted = results.slice().sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const r of sorted) {
    if (r.status === 'pass') {
      passed++;
    } else {
      nonPassing[r.key] = r.code;
      if (r.status === 'timeout') {
        timedOut++;
      } else {
        failed++;
      }
    }
  }
  return {
    commit: meta.commit || '',
    mode: meta.mode || 'both',
    includeIntl: Boolean(meta.includeIntl),
    summary: {
      total: sorted.length,
      passed,
      failed,
      timedOut,
    },
    nonPassing,
  };
}

/**
 * Compare current results against a baseline.
 * @param {!Array<!Object>} results
 * @param {!Object} baseline
 * @param {{isFullRun?: boolean}} opts
 * @returns {{
 *   regressions: !Array<!Object>,
 *   fixes: !Array<!Object>,
 *   changes: !Array<!Object>,
 *   removed: !Array<{key: string, expected: string}>,
 * }}
 */
export function compareWithBaseline(results, baseline, opts = {}) {
  const expected = (baseline && baseline.nonPassing) || {};
  const regressions = [];
  const fixes = [];
  const changes = [];
  const seenKeys = new Set();

  for (const r of results) {
    seenKeys.add(r.key);
    const hasExpected = Object.prototype.hasOwnProperty.call(expected, r.key);
    const expectedCode = hasExpected ? expected[r.key] : 'pass';
    if (r.code === expectedCode) {
      continue;
    }
    if (expectedCode === 'pass' && r.status !== 'pass') {
      regressions.push({...r, expected: expectedCode});
    } else if (expectedCode !== 'pass' && r.status === 'pass') {
      fixes.push({...r, expected: expectedCode});
    } else {
      changes.push({...r, expected: expectedCode});
    }
  }

  const removed = [];
  if (opts.isFullRun) {
    for (const key of Object.keys(expected)) {
      if (!seenKeys.has(key)) {
        removed.push({key, expected: expected[key]});
      }
    }
  }

  return {regressions, fixes, changes, removed};
}

/**
 * Compute per-section counts from a list of results.
 * @param {!Array<!Object>} results
 * @returns {!Array<{section: string, total: number, passed: number, failed: number, timedOut: number}>}
 */
export function summarizeBySection(results) {
  const map = new Map();
  for (const r of results) {
    const section = getSection(r.id);
    let entry = map.get(section);
    if (!entry) {
      entry = {section, total: 0, passed: 0, failed: 0, timedOut: 0};
      map.set(section, entry);
    }
    entry.total++;
    if (r.status === 'pass') {
      entry.passed++;
    } else if (r.status === 'timeout') {
      entry.timedOut++;
    } else {
      entry.failed++;
    }
  }
  return Array.from(map.values()).sort((a, b) =>
    a.section < b.section ? -1 : a.section > b.section ? 1 : 0);
}
