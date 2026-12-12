import type { Provider } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { Keyring } from './crypto.js';

export const KEYRING = Symbol('KEYRING');

export const keyringProvider: Provider = {
  provide: KEYRING,
  inject: [APP_CONFIG],
  useFactory: (config: AppConfig) =>
    new Keyring(config.keyring, config.FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID),
};
