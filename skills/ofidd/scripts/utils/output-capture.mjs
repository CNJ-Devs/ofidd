import { AsyncLocalStorage } from 'node:async_hooks';
import { Console } from 'node:console';

const CAPTURE_KEY = Symbol.for('ofidd.outputCapture');
const CONSOLE_METHODS = ['log', 'info', 'debug', 'warn', 'error', 'dir', 'table'];

// Coordinate capture across runners and lazy imports without mutating globals at import time.
function getCoordinator() {
  return globalThis[CAPTURE_KEY] ??= {
    storage: new AsyncLocalStorage(),
    active: 0,
    baseStdoutWrite: null,
    baseStderrWrite: null,
    baseConsole: null,
  };
}

function retain(coordinator) {
  if (coordinator.active === 0) {
    const baseStdoutWrite = process.stdout.write;
    const baseStderrWrite = process.stderr.write;
    const baseConsole = globalThis.console;
    coordinator.baseStdoutWrite = baseStdoutWrite;
    coordinator.baseStderrWrite = baseStderrWrite;
    coordinator.baseConsole = baseConsole;
    const { storage } = coordinator;

    process.stdout.write = (...args) => {
      const capture = storage.getStore();
      if (!capture) return baseStdoutWrite.apply(process.stdout, args);
      return capture.stream === process.stderr
        ? baseStderrWrite.apply(process.stderr, args)
        : capture.stream.write(...args);
    };
    process.stderr.write = (...args) => {
      const capture = storage.getStore();
      return capture?.captureStderr ? capture.stream.write(...args) : baseStderrWrite.apply(process.stderr, args);
    };
    globalThis.console = Object.create(baseConsole);
    for (const method of CONSOLE_METHODS) {
      globalThis.console[method] = (...args) => (storage.getStore()?.console ?? baseConsole)[method](...args);
    }
  }
  coordinator.active += 1;
}

function release(coordinator) {
  coordinator.active -= 1;
  if (coordinator.active === 0) {
    process.stdout.write = coordinator.baseStdoutWrite;
    process.stderr.write = coordinator.baseStderrWrite;
    globalThis.console = coordinator.baseConsole;
    coordinator.baseStdoutWrite = null;
    coordinator.baseStderrWrite = null;
    coordinator.baseConsole = null;
  }
}

export function withCapturedOutput(fn, stream) {
  const coordinator = getCoordinator();
  const target = stream ?? coordinator.storage.getStore()?.stream ?? process.stderr;
  retain(coordinator);
  try {
    const result = coordinator.storage.run(
      { stream: target, console: new Console(target, target), captureStderr: target !== process.stderr },
      fn,
    );
    if (result && typeof result.then === 'function') {
      return result.finally(() => release(coordinator));
    }
    release(coordinator);
    return result;
  } catch (err) {
    release(coordinator);
    throw err;
  }
}
