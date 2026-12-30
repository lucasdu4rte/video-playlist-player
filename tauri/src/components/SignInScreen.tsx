import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { verifyEmailCode } from "@/lib/auth";
import { sendEmailLink, signInWithGoogleRedirect } from "@/lib/webAuth";

function redirectError(): string | null {
  return new URLSearchParams(window.location.search).get("error_description");
}

export function SignInScreen() {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(redirectError);

  const attempt = async (action: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      console.error(failure, e);
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const sendLink = (event: FormEvent) => {
    event.preventDefault();
    const address = email.trim();
    if (!address) return;
    void attempt(async () => {
      await sendEmailLink(address);
      setSentTo(address);
      setCode("");
    }, "Couldn't send the email. Check the address and try again.");
  };

  const verifyCode = (event: FormEvent) => {
    event.preventDefault();
    if (!sentTo) return;
    void attempt(
      () => verifyEmailCode(sentTo, code.trim()),
      "That code didn't work. Check it or send a new email."
    );
  };

  const continueWithGoogle = () =>
    void attempt(signInWithGoogleRedirect, "Couldn't start Google sign-in. Try again.");

  return (
    <main className="grid h-full place-items-center overflow-auto px-4 py-10">
      <div className="flex w-full max-w-sm flex-col gap-6">
        <header className="flex flex-col gap-2 text-center">
          <h1 className="text-2xl font-semibold tracking-[-0.03em]">Sign in to watch</h1>
          <p className="text-sm text-muted-foreground">
            Only invited people can open these libraries.
          </p>
        </header>

        {sentTo ? (
          <form onSubmit={verifyCode} className="flex flex-col gap-3">
            <p className="text-sm">
              <strong>Check your email.</strong> We sent a link to {sentTo}. Open it
              on this device, or enter the 6-digit code from the same email.
            </p>
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="123456"
              aria-label="6-digit code"
            />
            <Button type="submit" disabled={busy || code.trim().length !== 6}>
              Verify code
            </Button>
            <Button type="button" variant="ghost" onClick={() => setSentTo(null)}>
              Use a different email
            </Button>
          </form>
        ) : (
          <>
            <Button size="lg" disabled={busy} onClick={continueWithGoogle}>
              Continue with Google
            </Button>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
            <form onSubmit={sendLink} className="flex flex-col gap-3">
              <Input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                placeholder="you@example.com"
                aria-label="Email"
              />
              <Button type="submit" variant="outline" disabled={busy}>
                Email me a sign-in link
              </Button>
            </form>
          </>
        )}

        {error && (
          <p role="alert" className="text-center text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}
