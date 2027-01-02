import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { KeyRound, LoaderCircle } from "lucide-react";
import { authApi } from "@/api/auth";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const MIN_PASSWORD_LENGTH = 8;

/** paperclip#169: a signed-in user changes their own password (current password required). */
export function ChangePasswordCard() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [signOutOthers, setSignOutOthers] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const mutation = useMutation({
    mutationFn: () =>
      authApi.changePassword({ currentPassword, newPassword, revokeOtherSessions: signOutOthers }),
    onSuccess: () => {
      setError(null);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSaved(true);
    },
    onError: (err) => {
      setSaved(false);
      setError(describeError(err).body);
    },
  });

  return (
    <form
      className="space-y-4 rounded-lg border border-border/70 p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (mutation.isPending) return;
        if (!currentPassword) {
          setError("Enter your current password.");
          return;
        }
        if (newPassword.length < MIN_PASSWORD_LENGTH) {
          setError(`Use at least ${MIN_PASSWORD_LENGTH} characters for the new password.`);
          return;
        }
        if (newPassword !== confirmPassword) {
          setError("The new passwords don't match.");
          return;
        }
        setError(null);
        setSaved(false);
        mutation.mutate();
      }}
    >
      <div>
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <KeyRound className="size-4" /> Password
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">Change the password you use to sign in.</p>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        <div className="space-y-2">
          <Label htmlFor="current-password">Current password</Label>
          <Input
            id="current-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            disabled={mutation.isPending}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="new-password">New password</Label>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            disabled={mutation.isPending}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="confirm-new-password">Confirm new password</Label>
          <Input
            id="confirm-new-password"
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            disabled={mutation.isPending}
          />
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <input
          type="checkbox"
          checked={signOutOthers}
          onChange={(event) => setSignOutOthers(event.target.checked)}
          disabled={mutation.isPending}
        />
        Sign out of other sessions
      </label>
      {error && (
        <p role="alert" className="text-xs text-destructive">{error}</p>
      )}
      {saved && !error && (
        <p role="status" className="text-xs text-muted-foreground">Password changed.</p>
      )}
      <div className="flex justify-end">
        <Button type="submit" disabled={mutation.isPending}>
          {mutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <KeyRound className="size-4" />}
          {mutation.isPending ? "Saving..." : "Change password"}
        </Button>
      </div>
    </form>
  );
}
