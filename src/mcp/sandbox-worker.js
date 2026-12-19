/**
 * Worker entry for the MCP tool sandbox (#417, #787).
 *
 * Receives a handler name and the path of the registry module. It loads the
 * registry, looks the handler up by name and runs it. No code is evaluated:
 * the main thread never sends a function body.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const { handlerName, params, options } = workerData;

(async () => {
  try {
    const { timeoutMs, maxPayloadSize } = options;
    const { handlers } = await import(pathToFileURL(options.registryPath).href);
    const handlerFn = handlers?.[handlerName];

    if (typeof handlerFn !== 'function') {
      parentPort.postMessage({
        error: 'handler_not_registered',
        message: `no sandbox handler named '${handlerName}'`,
      });
      return;
    }

    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('execution_timeout')), timeoutMs);
    });

    const execPromise = (async () => {
      const result = await handlerFn(params);
      const serialized = JSON.stringify(result);
      if (serialized && Buffer.byteLength(serialized, 'utf8') > maxPayloadSize) {
        throw new Error('payload_too_large');
      }
      return result;
    })();

    const result = await Promise.race([execPromise, timeoutPromise]);
    parentPort.postMessage({ result });
  } catch (err) {
    parentPort.postMessage({ error: err.name, message: err.message });
  }
})();
