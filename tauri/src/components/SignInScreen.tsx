import { useState, type FormEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Effect } from "@animate-ui/react/primitives/effects/effect";
import { AppLogo } from "@/components/AppLogo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { verifyEmailCode } from "@/lib/auth";
import { sendEmailLink, signInWithGoogleRedirect } from "@/lib/webAuth";

function redirectError(): string | null {
  return new URLSearchParams(window.location.search).get("error_description");
}

const STEP_TRANSITION = { duration: 0.18, ease: [0.22, 1, 0.36, 1] as const };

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
    <main className="grid h-full place-items-center overflow-auto px-4 py-8 sm:py-10">
      <Effect
        fade
        slide={{ direction: "up", offset: 12 }}
        className="flex w-full max-w-sm flex-col gap-6"
      >
        <header className="flex flex-col items-center gap-3 text-center">
          <AppLogo />
          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-semibold tracking-[-0.03em]">Video Playlist Player</h1>
            <p className="text-sm text-muted-foreground">Sign in to watch</p>
          </div>
        </header>

        <AnimatePresence mode="wait" initial={false}>
          {sentTo ? (
            <motion.form
              key="code-step"
              onSubmit={verifyCode}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={STEP_TRANSITION}
              className="flex flex-col gap-3"
            >
              <p className="text-sm">
                Check your email. Open the link we sent to {sentTo}, or type the
                6-digit code.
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
            </motion.form>
          ) : (
            <motion.div
              key="email-step"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={STEP_TRANSITION}
              className="flex flex-col gap-6"
            >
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
                  Send email
                </Button>
              </form>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {error && (
            <motion.p
              role="alert"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={STEP_TRANSITION}
              className="text-center text-sm text-destructive"
            >
              {error}
            </motion.p>
          )}
        </AnimatePresence>
      </Effect>
    </main>
  );
}
