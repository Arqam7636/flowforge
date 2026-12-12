import base from './playwright.config';

export default {
  ...base,
  testDir: './screenshots',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'line',
};
