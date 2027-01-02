import { useEffect, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link, useSearchParams } from "@/lib/router";
import { AuthApiError, authApi } from "../api/auth";
import { describeError } from "../api/errors";
import { Button } from "@/components/ui/button";
import { AsciiArtAnimation } from "@/components/AsciiArtAnimation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { PaperclipLockup } from "../components/PaperclipLockup";

// paperclip#169: forgot-password and reset-password screens. Layout mirrors the
// sign-in page (form half + ASCII art half, art hidden on mobile).

export const RESEND_COOLDOWN_SECONDS = 30;
export const MIN_PASSWORD_LENGTH = 8;

const inputClassName =
  "w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50 disabled:opacity-60";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function AuthShell({ children }: { children: ReactNode }) {
  return (
    <div className="fixed inset-0 flex bg-background">
      <div className="absolute top-4 right-4 z-10">
        <ThemeToggle />
      </div>
      <div className="w-full md:w-1/2 flex flex-col overflow-y-auto">
        <div className="w-full max-w-md mx-auto my-auto px-8 py-12">
          <div className="mb-8">
            <PaperclipLockup className="h-5 w-auto" />
          </div>
          {children}
        </div>
      </div>
      <div className="hidden md:block w-1/2 overflow-hidden">
        <AsciiArtAnimation />
      </div>
    </div>
  );
}

function BackToSignIn() {
  return (
    <div className="mt-5 text-sm">
      <Link to="/auth" className="font-medium text-foreground underline underline-offset-2">
        ← Back to sign in
      </Link>
    </div>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const mutation = useMutation({
    mutationFn: (target: string) => authApi.requestPasswordReset({ email: target }),
    onSuccess: (_data, target) => {
      setNetworkError(null);
      setSentTo(target);
      setCooldown(RESEND_COOLDOWN_SECONDS);
    },
    onError: (error) => setNetworkError(describeError(error).body),
  });

  function submit() {
    const target = email.trim();
    if (!EMAIL_PATTERN.test(target)) {
      setFieldError("Enter a valid email address.");
      return;
    }
    setFieldError(null);
    mutation.mutate(target);
  }

  if (sentTo) {
    return (
      <AuthShell>
        <h1 className="text-xl font-semibold">Check your email</h1>
        <p className="mt-2 text-sm text-muted-foreground" role="status">
          If an account exists for <span className="font-medium text-foreground">{sentTo}</span>, you'll get a link to
          reset your password. The link works once and expires in 1 hour.
        </p>
        <p className="mt-3 text-xs text-muted-foreground">
          We show this message whether or not the email has an account, to keep accounts private. No email? Ask an
          admin of your company to send you a reset link from the members page.
        </p>
        {networkError && (
          <p role="alert" className="mt-3 text-xs text-destructive">{networkError}</p>
        )}
        <div className="mt-6 flex flex-col gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={cooldown > 0 || mutation.isPending}
            onClick={() => mutation.mutate(sentTo)}
          >
            {mutation.isPending ? "Sending link…" : cooldown > 0 ? `Resend email (${cooldown}s)` : "Resend email"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setSentTo(null);
              setCooldown(0);
              setNetworkError(null);
            }}
          >
            Use a different email
          </Button>
        </div>
        <BackToSignIn />
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <h1 className="text-xl font-semibold">Reset your password</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Enter the email you use to sign in and we'll send you a link to choose a new password.
      </p>
      <form
        className="mt-6 space-y-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!mutation.isPending) submit();
        }}
      >
        <div>
          <label htmlFor="forgot-email" className="text-xs text-muted-foreground mb-1 block">Email</label>
          <input
            id="forgot-email"
            name="email"
            type="email"
            className={inputClassName}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="username"
            disabled={mutation.isPending}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={fieldError ? "forgot-email-error" : undefined}
            autoFocus
          />
          {fieldError && (
            <p id="forgot-email-error" role="alert" className="mt-1 text-xs text-destructive">{fieldError}</p>
          )}
        </div>
        {networkError && (
          <p role="alert" className="text-xs text-destructive">{networkError}</p>
        )}
        <Button type="submit" className="w-full" disabled={mutation.isPending}>
          {mutation.isPending ? "Sending link…" : networkError ? "Try again" : "Send reset link"}
        </Button>
      </form>
      <BackToSignIn />
    </AuthShell>
  );
}

function isInvalidTokenError(error: unknown) {
  return error instanceof AuthApiError && (error.code === "INVALID_TOKEN" || error.status === 400 && /token/i.test(error.message));
}

export function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token")?.trim() ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [tokenInvalid, setTokenInvalid] = useState(!token || searchParams.get("error") === "INVALID_TOKEN");
  const [done, setDone] = useState(false);

  const mutation = useMutation({
    mutationFn: () => authApi.resetPassword({ token, newPassword: password }),
    onSuccess: () => {
      setFormError(null);
      setDone(true);
    },
    onError: (error) => {
      if (isInvalidTokenError(error)) {
        setTokenInvalid(true);
        return;
      }
      setFormError(describeError(error).body);
    },
  });

  if (done) {
    return (
      <AuthShell>
        <h1 className="text-xl font-semibold">Password changed</h1>
        <p className="mt-2 text-sm text-muted-foreground" role="status">
          Your password was updated and other sessions were signed out. Sign in with your new password.
        </p>
        <Button asChild className="mt-6 w-full">
          <Link to="/auth">Sign in</Link>
        </Button>
      </AuthShell>
    );
  }

  if (tokenInvalid) {
    return (
      <AuthShell>
        <h1 className="text-xl font-semibold">This link can't be used</h1>
        <p className="mt-2 text-sm text-muted-foreground" role="alert">
          The reset link is invalid, was already used, or has expired. Request a new one.
        </p>
        <Button asChild className="mt-6 w-full">
          <Link to="/auth/forgot-password">Request a new link</Link>
        </Button>
        <BackToSignIn />
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <h1 className="text-xl font-semibold">Choose a new password</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Use at least {MIN_PASSWORD_LENGTH} characters. Other sessions will be signed out.
      </p>
      <form
        className="mt-6 space-y-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (mutation.isPending) return;
          if (password.length < MIN_PASSWORD_LENGTH) {
            setFormError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
            return;
          }
          if (password !== confirm) {
            setFormError("The passwords don't match.");
            return;
          }
          setFormError(null);
          mutation.mutate();
        }}
      >
        <div>
          <label htmlFor="reset-password" className="text-xs text-muted-foreground mb-1 block">New password</label>
          <input
            id="reset-password"
            name="password"
            type="password"
            className={inputClassName}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            disabled={mutation.isPending}
            autoFocus
          />
        </div>
        <div>
          <label htmlFor="reset-password-confirm" className="text-xs text-muted-foreground mb-1 block">Confirm new password</label>
          <input
            id="reset-password-confirm"
            name="confirmPassword"
            type="password"
            className={inputClassName}
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            autoComplete="new-password"
            disabled={mutation.isPending}
          />
        </div>
        {formError && (
          <p role="alert" className="text-xs text-destructive">{formError}</p>
        )}
        <Button type="submit" className="w-full" disabled={mutation.isPending}>
          {mutation.isPending ? "Saving…" : "Set new password"}
        </Button>
      </form>
      <BackToSignIn />
    </AuthShell>
  );
}
