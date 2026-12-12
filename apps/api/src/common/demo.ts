import { ProblemError } from './problem.js';

export const demoRestricted = (detail: string, status = 403) =>
  new ProblemError(status, 'demo-restricted', detail);
