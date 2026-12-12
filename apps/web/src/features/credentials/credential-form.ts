import { z } from '@/lib/zod';
import type { Schemas } from '@/lib/api';

export type CredentialType = Schemas['CredentialType'];

export const CREDENTIAL_TYPE_LABEL: Record<CredentialType, string> = {
  http_bearer: 'Bearer token',
  api_key: 'API key',
  http_basic: 'Basic auth',
  smtp: 'SMTP',
};

const secret = z.string().max(4096);

/**
 * Form schema. Secret fields are optional when editing (empty = keep the stored secret) and
 * required when creating; that rule is applied in `credentialFormSchema(mode)`.
 */
export function credentialFormSchema(mode: 'create' | 'edit') {
  return z
    .object({
      name: z.string().trim().min(1, 'Enter a name.').max(100),
      type: z.enum(['http_bearer', 'api_key', 'http_basic', 'smtp']),
      replaceSecret: z.boolean(),
      token: secret,
      key: secret,
      username: z.string().max(256),
      password: secret,
      host: z.string().max(253),
      port: z.string(),
      secure: z.boolean(),
      from: z.string().max(320),
    })
    .superRefine((v, ctx) => {
      if (mode === 'edit' && !v.replaceSecret) return;
      const need = (
        field: 'token' | 'key' | 'username' | 'password' | 'host' | 'from',
        message: string,
      ) => {
        if (!v[field].trim()) ctx.addIssue({ code: 'custom', path: [field], message });
      };
      if (v.type === 'http_bearer') need('token', 'Enter the token.');
      if (v.type === 'api_key') need('key', 'Enter the key.');
      if (v.type === 'http_basic') {
        need('username', 'Enter the username.');
        need('password', 'Enter the password.');
      }
      if (v.type === 'smtp') {
        need('host', 'Enter the SMTP host.');
        const port = Number(v.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          ctx.addIssue({
            code: 'custom',
            path: ['port'],
            message: 'Enter a port between 1 and 65535.',
          });
        if (!z.email().safeParse(v.from).success)
          ctx.addIssue({ code: 'custom', path: ['from'], message: 'Enter the sender address.' });
      }
    });
}

export type CredentialFormValues = z.infer<ReturnType<typeof credentialFormSchema>>;

export function toCredentialData(v: CredentialFormValues): Schemas['CredentialData'] {
  switch (v.type) {
    case 'http_bearer':
      return { type: 'http_bearer', token: v.token };
    case 'api_key':
      return { type: 'api_key', key: v.key };
    case 'http_basic':
      return { type: 'http_basic', username: v.username, password: v.password };
    case 'smtp':
      return {
        type: 'smtp',
        host: v.host,
        port: Number(v.port),
        secure: v.secure,
        username: v.username,
        password: v.password,
        from: v.from,
      };
  }
}
