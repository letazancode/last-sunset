import { TASKS, transferables } from './worldBake.js';

self.onmessage = ({ data: name }) => {
  const result = TASKS[name]();
  self.postMessage({ name, result }, transferables(result));
};
