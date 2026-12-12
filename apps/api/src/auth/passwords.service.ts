import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import argon2 from 'argon2';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

/**
 * Argon2id password hashing. Defaults follow the OWASP Password Storage Cheat Sheet minimum
 * (m=19456 KiB, t=2, p=1); operators can raise them via ARGON2_* (lowering is rejected by config
 * validation). Parameters are encoded in each hash, so changing them only affects new hashes and
 * `needsRehash` upgrades old ones on the next successful login.
 */
@Injectable()
export class PasswordsService implements OnModuleInit {
  private dummyHash = '';

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private get options() {
    return {
      type: argon2.argon2id,
      memoryCost: this.config.ARGON2_MEMORY_KIB,
      timeCost: this.config.ARGON2_ITERATIONS,
      parallelism: this.config.ARGON2_PARALLELISM,
    } as const;
  }

  async onModuleInit(): Promise<void> {
    // Verifying against this hash when a user does not exist keeps login timing uniform.
    this.dummyHash = await this.hash('flowforge-dummy-password-for-timing');
  }

  hash(password: string): Promise<string> {
    return argon2.hash(password, this.options);
  }

  async verify(hash: string | null, password: string): Promise<boolean> {
    try {
      const ok = await argon2.verify(hash ?? this.dummyHash, password);
      return hash !== null && ok;
    } catch {
      return false;
    }
  }

  needsRehash(hash: string): boolean {
    return argon2.needsRehash(hash, this.options);
  }
}
