/**
 * Injected into the delivered observer runtime bundle in place of the global
 * `setTimeout` and `setInterval` (see bundleObserverRuntimeEntry): every timer
 * created inside the bundle -- the OpenTelemetry SDK's export timeouts, batch
 * delays and retry backoffs included -- is unref'd, so Eveland's private
 * telemetry never keeps a stopping Agent process alive. An export already on
 * the wire still finishes, since its socket keeps the process up; what is
 * dropped is only a retry the process would otherwise have waited for, while
 * the Collector is unreachable anyway.
 *
 * Only identifiers inside the bundle are rewritten. The Agent's own code and
 * the globals it sees are untouched.
 */
export function setTimeout<TArgs extends unknown[]>(
  callback: (...args: TArgs) => void,
  delay?: number,
  ...args: TArgs
): NodeJS.Timeout {
  return globalThis.setTimeout(callback, delay, ...args).unref();
}

export function setInterval<TArgs extends unknown[]>(
  callback: (...args: TArgs) => void,
  delay?: number,
  ...args: TArgs
): NodeJS.Timeout {
  return globalThis.setInterval(callback, delay, ...args).unref();
}
