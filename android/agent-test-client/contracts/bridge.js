'use strict';

window.addEventListener('message', ({ ports }) => {
  if (ports.length !== 1) return;
  const port = ports[0];
  const worker = new Worker('worker.js');
  worker.onmessage = event => port.postMessage(JSON.stringify(event.data));
  worker.onerror = () => port.postMessage(JSON.stringify({ error: 'Compiler worker failed.' }));
  port.onmessage = event => worker.postMessage(JSON.parse(event.data));
}, { once: true });
