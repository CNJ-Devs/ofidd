import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { withCapturedOutput } from './utils/output-capture.mjs';
import { assertValidOutDir, inspectExistingTarget, isMainScript } from './render-templates.mjs';

export function validateCheckResult(result) {
  if (
    result === null || typeof result !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(result))
  ) {
    throw new Error('Expected a plain rollback-check result object');
  }
  const { required, reasons } = result;
  if (typeof required !== 'boolean' || !Array.isArray(reasons) || (required && !reasons.length)) {
    throw new Error('Expected boolean required and a reasons array with at least one reason when required');
  }
  for (const reason of reasons) {
    if (typeof reason !== 'string' || !reason || reason !== reason.trim()) {
      throw new Error('Expected non-empty trimmed rollback-check reasons');
    }
  }
  return { required, reasons };
}

function validateVerifyResult(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(result)) ||
      Reflect.ownKeys(result).some(key => key !== 'verified' && key !== 'reasons')) {
    throw new Error('Expected a plain verifyRollback result with only verified and optional reasons');
  }
  const verified = result.verified;
  if (!Object.hasOwn(result, 'verified') || typeof verified !== 'boolean') {
    throw new Error('Expected boolean verified');
  }
  const supplied = Object.hasOwn(result, 'reasons') ? result.reasons : [];
  if (!Array.isArray(supplied)) throw new Error('Expected a verifyRollback reasons array');
  const reasons = [];
  for (let i = 0; i < supplied.length; i++) {
    const reason = supplied[i];
    if (typeof reason !== 'string' || !reason || reason !== reason.trim()) {
      throw new Error('Expected non-empty trimmed verifyRollback reasons');
    }
    reasons.push(reason);
  }
  return { verified, reasons };
}

export function sanitizeErrorMessage(error, scriptRoot) {
  try {
    const message = typeof error === 'string' ? error : error?.message;
    // A trusted module runs in a fresh temporary directory on each pass.
    const text = typeof message === 'string' &&
      message.replaceAll(pathToFileURL(scriptRoot).href, '<rollback-root>').replaceAll(scriptRoot, '<rollback-root>')
        .replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (text) return text;
  } catch {}
  return 'verifyRollback failed';
}

async function runVerification(mod, input, shouldVerify, scriptRoot, trusted) {
  const configured = mod.verifyRollback !== undefined;
  if (!shouldVerify) return { configured, status: 'not_run', reasons: [] };
  if (!configured) return { configured, status: 'absent', reasons: [] };
  if (typeof mod.verifyRollback !== 'function') {
    return { configured, status: 'invalid', reasons: ['Expected verifyRollback export to be a function'] };
  }
  let result;
  try {
    result = await mod.verifyRollback(input);
  } catch (error) {
    return { configured, status: 'error', reasons: [sanitizeErrorMessage(error, scriptRoot)] };
  }
  try {
    const { verified, reasons } = validateVerifyResult(result);
    return {
      configured, status: verified ? 'verified' : 'failed',
      reasons: trusted ? reasons.map(reason => sanitizeErrorMessage(reason, scriptRoot)) : reasons,
    };
  } catch (error) {
    return { configured, status: 'invalid', reasons: [sanitizeErrorMessage(error, scriptRoot)] };
  }
}

function sendMessage(message) {
  if (!process.connected) return Promise.resolve(false);
  return new Promise(resolve => {
    try {
      process.send(message, error => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}

function nextMessage() {
  const ac = new AbortController();
  const onDisconnect = () => ac.abort();
  process.once('disconnect', onDisconnect);
  const pending = once(process, 'message', { signal: ac.signal });
  pending.catch(() => {});
  return {
    abort: () => ac.abort(),
    cleanup: () => process.off('disconnect', onDisconnect),
    async value() {
      if (!process.connected) ac.abort();
      return (await pending)[0];
    },
  };
}

async function runChild() {
  const initial = nextMessage();
  let scriptRoot, scriptPath, input, trusted;
  try {
    ({ scriptRoot, scriptPath, input, trusted } = await initial.value());
  } finally {
    initial.cleanup();
  }
  await withCapturedOutput(async () => {
    const { state, absTarget } = inspectExistingTarget(assertValidOutDir(scriptRoot), scriptPath);
    if (state !== 'file') throw new Error(`Unsafe rollback check: ${scriptPath} (${state})`);
    const mod = await import(pathToFileURL(absTarget).href);
    if (typeof mod.default !== 'function') throw new Error('Expected a default rollback-check function');
    const verificationInput = { ...input, files: [...input.files] };
    const check = validateCheckResult(await mod.default(input));
    if (process.exitCode) throw new Error(`Rollback check exited with code ${process.exitCode}`);
    // Wait for the parent to validate the snapshot before running any verifier.
    const decision = nextMessage();
    let shouldVerify;
    try {
      if (!await sendMessage({ check, configured: mod.verifyRollback !== undefined })) {
        decision.abort();
        throw new Error('Rollback worker IPC channel closed');
      }
      shouldVerify = await decision.value();
    } finally {
      decision.cleanup();
    }
    const verification = await runVerification(mod, verificationInput, shouldVerify, scriptRoot, trusted);
    if (process.exitCode) throw new Error(`verifyRollback exited with code ${process.exitCode}`);
    if (!await sendMessage({ verification })) {
      throw new Error('Rollback worker IPC channel closed');
    }
  }, process.stderr);
}

if (isMainScript(import.meta.url)) {
  if (typeof process.send !== 'function') throw new Error('Rollback worker requires an IPC channel');
  try {
    await runChild();
  } catch (error) {
    process.exitCode = 1;
    await sendMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    if (process.connected) process.disconnect();
  }
}
