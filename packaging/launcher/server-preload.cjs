'use strict';
/*
 * Loaded with `node --require` in front of BookOrbit's unmodified dist/main.js.
 *
 * BookOrbit shuts down cleanly when it receives SIGTERM (NestJS shutdown hooks).
 * Windows cannot deliver SIGTERM to another process, so the portable launcher asks
 * for a shutdown over the IPC channel and this file raises the signal in-process.
 * It also stops the server when the launcher disappears.
 */
let stopping = false;

function gracefulStop() {
  if (stopping) return;
  stopping = true;
  // Hard deadline in case a shutdown hook hangs.
  setTimeout(() => process.exit(0), 20000).unref();
  // Real signal events carry the signal name as their first argument.
  const handled = process.emit('SIGTERM', 'SIGTERM');
  // No listener yet (still booting): nothing to clean up.
  if (!handled) process.exit(0);
}

if (typeof process.send === 'function') {
  process.on('message', (message) => {
    if (message && message.type === 'shutdown') gracefulStop();
  });
  process.on('disconnect', gracefulStop);
}
