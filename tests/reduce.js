const assert = require('assert');

global.acorn = require('../acorn');
require('../interpreter');

function evaluate(code) {
  const interpreter = new Interpreter(code);
  interpreter.run();
  return interpreter.value;
}

assert.strictEqual(evaluate(`
  [1, 2].reduce(function(a, b) { return a + b; }, 10, 'ignored');
`), 13);

assert.strictEqual(evaluate(`
  [].reduce(function() { throw new Error('unexpected callback'); },
      10, 'ignored');
`), 10);

console.log('Array.prototype.reduce regression tests passed.');
