import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { z } from '@/lib/zod';
import { Button } from '@/components/ui/button';
import { describedBy, Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { api, ApiError, errorMessage, unwrap } from '@/lib/api';
import { AuthLayout, FormError } from './auth-layout';
import { safeNext } from './require-auth';
import { useAcceptSession } from './session';

// Browser-side mirrors of the contract rules; the API re-validates every field.
const email = z.email('Enter a valid email address.').max(320);
const newPassword = z.string().min(12, 'Use at least 12 characters.').max(256);

function authErrorMessage(err: unknown, fallback401: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return fallback401;
    if (err.status === 429) return 'Too many attempts. Wait a minute and try again.';
  }
  return errorMessage(err);
}

const loginSchema = z.object({ email, password: z.string().min(1, 'Enter your password.') });

export function LoginPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const accept = useAcceptSession();
  const form = useForm<z.infer<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: '', password: '' },
  });
  const login = useMutation({
    mutationFn: (body: z.infer<typeof loginSchema>) => unwrap(api.POST('/auth/login', { body })),
    onSuccess: (me) => {
      accept(me);
      navigate(safeNext(params.get('next')), { replace: true });
    },
  });
  const errors = form.formState.errors;
  return (
    <AuthLayout
      title="Sign in to FlowForge"
      footer={
        <>
          New here?{' '}
          <Link
            className="text-accent hover:underline"
            to={`/register${params.size ? `?${params}` : ''}`}
          >
            Create an account
          </Link>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        noValidate
        onSubmit={form.handleSubmit((v) => login.mutate(v))}
      >
        <FormError
          message={
            login.isError ? authErrorMessage(login.error, 'Email or password is incorrect.') : null
          }
        />
        <Field id="email" label="Email" error={errors.email?.message}>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            autoFocus
            aria-invalid={!!errors.email}
            aria-describedby={describedBy('email', errors.email?.message)}
            {...form.register('email')}
          />
        </Field>
        <Field id="password" label="Password" error={errors.password?.message}>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            aria-invalid={!!errors.password}
            aria-describedby={describedBy('password', errors.password?.message)}
            {...form.register('password')}
          />
        </Field>
        <div className="flex items-center justify-between">
          <Link to="/forgot-password" className="text-[13px] text-accent hover:underline">
            Forgot password?
          </Link>
          <Button type="submit" variant="primary" disabled={login.isPending}>
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </Button>
        </div>
      </form>
    </AuthLayout>
  );
}

const registerSchema = z.object({
  displayName: z.string().trim().min(1, 'Enter your name.').max(100),
  email,
  password: newPassword,
  workspaceName: z.string().trim().max(100).optional(),
});

export function RegisterPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const accept = useAcceptSession();
  const form = useForm<z.infer<typeof registerSchema>>({
    resolver: zodResolver(registerSchema),
    defaultValues: { displayName: '', email: '', password: '', workspaceName: '' },
  });
  const register = useMutation({
    mutationFn: (v: z.infer<typeof registerSchema>) =>
      unwrap(
        api.POST('/auth/register', { body: { ...v, workspaceName: v.workspaceName || undefined } }),
      ),
    onSuccess: (me) => {
      accept(me);
      navigate(safeNext(params.get('next')), { replace: true });
    },
  });
  const errors = form.formState.errors;
  const conflict = register.error instanceof ApiError && register.error.status === 409;
  return (
    <AuthLayout
      title="Create your account"
      subtitle="You get a workspace of your own; invite teammates later."
      footer={
        <>
          Already have an account?{' '}
          <Link
            className="text-accent hover:underline"
            to={`/login${params.size ? `?${params}` : ''}`}
          >
            Sign in
          </Link>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        noValidate
        onSubmit={form.handleSubmit((v) => register.mutate(v))}
      >
        <FormError
          message={
            register.isError
              ? conflict
                ? 'An account with this email already exists. Sign in instead.'
                : authErrorMessage(register.error, 'Registration failed.')
              : null
          }
        />
        <Field id="displayName" label="Your name" error={errors.displayName?.message}>
          <Input
            id="displayName"
            autoComplete="name"
            autoFocus
            aria-invalid={!!errors.displayName}
            {...form.register('displayName')}
          />
        </Field>
        <Field id="email" label="Email" error={errors.email?.message}>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            aria-invalid={!!errors.email}
            {...form.register('email')}
          />
        </Field>
        <Field
          id="password"
          label="Password"
          hint="At least 12 characters. A passphrase works well."
          error={errors.password?.message}
        >
          <Input
            id="password"
            type="password"
            autoComplete="new-password"
            aria-invalid={!!errors.password}
            aria-describedby={describedBy('password', errors.password?.message, true)}
            {...form.register('password')}
          />
        </Field>
        <Field
          id="workspaceName"
          label="Workspace name"
          hint="Optional. Defaults to your name."
          error={errors.workspaceName?.message}
        >
          <Input
            id="workspaceName"
            aria-describedby="workspaceName-hint"
            {...form.register('workspaceName')}
          />
        </Field>
        <Button type="submit" variant="primary" disabled={register.isPending} className="self-end">
          {register.isPending ? 'Creating account…' : 'Create account'}
        </Button>
      </form>
    </AuthLayout>
  );
}

export function ForgotPasswordPage() {
  const form = useForm<{ email: string }>({
    resolver: zodResolver(z.object({ email })),
    defaultValues: { email: '' },
  });
  const request = useMutation({
    mutationFn: (body: { email: string }) =>
      unwrap(api.POST('/auth/password/reset-request', { body })),
  });
  return (
    <AuthLayout
      title="Reset your password"
      footer={
        <Link className="text-accent hover:underline" to="/login">
          Back to sign in
        </Link>
      }
    >
      {request.isSuccess ? (
        <p role="status" className="text-[13px]">
          If an account exists for that address, a reset link is on its way. The link works once and
          expires soon.
        </p>
      ) : (
        <form
          className="flex flex-col gap-4"
          noValidate
          onSubmit={form.handleSubmit((v) => request.mutate(v))}
        >
          <FormError
            message={request.isError ? authErrorMessage(request.error, 'Request failed.') : null}
          />
          <Field id="email" label="Email" error={form.formState.errors.email?.message}>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              autoFocus
              {...form.register('email')}
            />
          </Field>
          <Button type="submit" variant="primary" disabled={request.isPending} className="self-end">
            Send reset link
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

const resetSchema = z
  .object({ newPassword, confirm: z.string() })
  .refine((v) => v.newPassword === v.confirm, {
    path: ['confirm'],
    message: 'The passwords do not match.',
  });

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [done, setDone] = useState(false);
  const form = useForm<z.infer<typeof resetSchema>>({
    resolver: zodResolver(resetSchema),
    defaultValues: { newPassword: '', confirm: '' },
  });
  const reset = useMutation({
    mutationFn: (v: z.infer<typeof resetSchema>) =>
      unwrap(api.POST('/auth/password/reset', { body: { token, newPassword: v.newPassword } })),
    onSuccess: () => setDone(true),
  });
  if (!token) {
    return (
      <AuthLayout
        title="Reset link missing"
        footer={
          <Link className="text-accent hover:underline" to="/forgot-password">
            Request a new link
          </Link>
        }
      >
        <p className="text-[13px]">Open the link from your email, or request a new one.</p>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout
      title="Choose a new password"
      footer={
        <Link className="text-accent hover:underline" to="/login">
          Back to sign in
        </Link>
      }
    >
      {done ? (
        <p role="status" className="text-[13px]">
          Password updated. All existing sessions were signed out.{' '}
          <Link className="text-accent hover:underline" to="/login">
            Sign in
          </Link>{' '}
          with the new password.
        </p>
      ) : (
        <form
          className="flex flex-col gap-4"
          noValidate
          onSubmit={form.handleSubmit((v) => reset.mutate(v))}
        >
          <FormError
            message={
              reset.isError
                ? reset.error instanceof ApiError && reset.error.status === 400
                  ? 'This reset link is invalid or has expired. Request a new one.'
                  : errorMessage(reset.error)
                : null
            }
          />
          <Field
            id="newPassword"
            label="New password"
            hint="At least 12 characters."
            error={form.formState.errors.newPassword?.message}
          >
            <Input
              id="newPassword"
              type="password"
              autoComplete="new-password"
              autoFocus
              {...form.register('newPassword')}
            />
          </Field>
          <Field
            id="confirm"
            label="Repeat password"
            error={form.formState.errors.confirm?.message}
          >
            <Input
              id="confirm"
              type="password"
              autoComplete="new-password"
              {...form.register('confirm')}
            />
          </Field>
          <Button type="submit" variant="primary" disabled={reset.isPending} className="self-end">
            Update password
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}
