import { useEffect, useState, type ReactNode } from "react";
import { AppLogo } from "@/components/AppLogo";
import { Button } from "@/components/ui/button";
import { SignInScreen } from "@/components/SignInScreen";
import { currentAccount, onAccountChange, signOut, type Account } from "@/lib/auth";
import { startSync } from "@/lib/sync";
import { isAllowed } from "@/lib/webAuth";

type Gate =
  | { kind: "checking" }
  | { kind: "signedOut" }
  | { kind: "unreachable" }
  | { kind: "notInvited"; account: Account }
  | { kind: "ready"; account: Account };

async function gateFor(account: Account | null): Promise<Gate> {
  if (!account) return { kind: "signedOut" };
  try {
    const allowed = await isAllowed();
    return allowed ? { kind: "ready", account } : { kind: "notInvited", account };
  } catch (error) {
    console.error("is_allowed failed", error);
    return { kind: "unreachable" };
  }
}

function dropAuthParams() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("code")) return;
  window.history.replaceState(null, "", url.pathname);
}

export function WebGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<Gate>({ kind: "checking" });

  useEffect(() => {
    let alive = true;
    let latest = 0;
    const settle = async (account: Account | null) => {
      const seq = ++latest;
      const next = await gateFor(account);
      if (!alive || seq !== latest) return;
      if (account) dropAuthParams();
      setGate(next);
    };
    currentAccount().then(settle, () => {
      if (alive) setGate({ kind: "unreachable" });
    });
    const unsubscribe = onAccountChange((account) => void settle(account));
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  const userId = gate.kind === "ready" ? gate.account.userId : null;
  const email = gate.kind === "ready" ? gate.account.email : null;
  useEffect(() => {
    if (!userId || !email) return;
    return startSync({ userId, email });
  }, [userId, email]);

  if (gate.kind === "ready") return <>{children}</>;
  if (gate.kind === "signedOut") return <SignInScreen />;
  if (gate.kind === "checking") return <GateMessage title="Checking your account…" />;
  if (gate.kind === "unreachable") {
    return (
      <GateMessage
        title="Couldn't connect"
        body="Check your internet and try again."
        action={<Button onClick={() => window.location.reload()}>Try again</Button>}
      />
    );
  }
  return (
    <GateMessage
      title="You need an invite"
      body={`Ask the owner to invite ${gate.account.email}.`}
      action={
        <Button variant="outline" onClick={() => void signOut()}>
          Sign out
        </Button>
      }
    />
  );
}

function GateMessage({
  title,
  body,
  action,
}: {
  title: string;
  body?: string;
  action?: ReactNode;
}) {
  return (
    <main className="grid h-full place-items-center overflow-auto px-4 py-8">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <AppLogo />
        <h1 className="text-2xl font-semibold tracking-[-0.03em]">{title}</h1>
        {body && <p className="text-sm text-muted-foreground">{body}</p>}
        {action}
      </div>
    </main>
  );
}
