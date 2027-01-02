importScripts('../acorn.js', '../interpreter.js');

var myInterpreter;

self.onmessage = function (event) {
  var message = event.data;
  if (!message || typeof message !== 'object') {
    console.error('Invalid message: ' + message);
    return;
  }

  if (message['type'] === 'init') {
    myInterpreter = new Interpreter(message['code'], initAlert);
    postMessage({'type': 'initalized'});

  } else if (message['type'] === 'step') {
    var stack = myInterpreter.getStateStack();
    if (stack.length) {
      var node = stack[stack.length - 1].node;
      var start = node.start;
      var end = node.end;
    } else {
      var start = 0;
      var end = 0;
    }
    postMessage({'type': 'selection', 'start': start, 'end': end});
    try {
      var ok = myInterpreter.step();
    } finally {
      if (ok) {
        postMessage({'type': 'stepped'});
      } else {
        postMessage({'type': 'done', 'value': myInterpreter.value});
      }
    }

  } else if (message['type'] === 'run') {
    run();

  } else if (message['type'] === 'append') {
    myInterpreter.append(message['code']);
    postMessage({'type': 'appended'});

  } else {
    console.error('Invalid message: ' + message);
  }
}

function run() {
  if (myInterpreter.run()) {
    // Async function hit.  There's more code to run.
    setTimeout(run, 100);
  } else {
    postMessage({'type': 'done', 'value': myInterpreter.value});
  }
}

function initAlert(interpreter, globalObject) {
  var wrapper = function alert(text) {
    // Send the alert message to the main thread.
    postMessage({'type': 'alert', value: arguments.length ? text : ''});
  };
  interpreter.setProperty(globalObject, 'alert',
      interpreter.createNativeFunction(wrapper));
}
