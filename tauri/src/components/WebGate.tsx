import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Effect } from "@animate-ui/react/primitives/effects/effect";
import { AppLogo } from "@/components/AppLogo";
import { Button } from "@/components/ui/button";
import { PlaylistLoader } from "@/components/PlaylistLoader";
import { SignInScreen } from "@/components/SignInScreen";
import { currentAccount, onAccountChange, signOut, type Account } from "@/lib/auth";
import { startSync } from "@/lib/sync";
import { isAllowed } from "@/lib/webAuth";
import { resolveWebGate, type GateState } from "@/lib/webGate";

function dropAuthParams() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("code")) return;
  window.history.replaceState(null, "", url.pathname);
}

export function WebGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<GateState>({ kind: "checking" });
  const gateRef = useRef<GateState>(gate);
  gateRef.current = gate;
  const checkSeqRef = useRef(0);
  const aliveRef = useRef(true);

  const runCheck = useCallback(async (knownAccount?: Account | null) => {
    if (
      knownAccount &&
      gateRef.current.kind === "ready" &&
      gateRef.current.account.userId === knownAccount.userId
    ) {
      return;
    }

    const seq = ++checkSeqRef.current;
    const isCancelled = () => !aliveRef.current || seq !== checkSeqRef.current;

    if (knownAccount === null) {
      setGate({ kind: "signedOut" });
      return;
    }

    if (gateRef.current.kind === "unreachable") {
      setGate({ kind: "checking" });
    }

    const next = await resolveWebGate({
      loadAccount: currentAccount,
      checkAllowed: isAllowed,
      isCancelled,
    });
    if (isCancelled()) return;

    if (
      next.kind === "unreachable" &&
      gateRef.current.kind === "ready"
    ) {
      return;
    }

    if (next.kind === "ready" || next.kind === "notInvited") {
      dropAuthParams();
    }
    setGate(next);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void runCheck();

    const unsubscribe = onAccountChange((account) => {
      void runCheck(account);
    });

    const recoverIfNeeded = () => {
      if (document.visibilityState === "hidden") return;
      if (gateRef.current.kind !== "unreachable") return;
      void runCheck();
    };

    document.addEventListener("visibilitychange", recoverIfNeeded);
    window.addEventListener("pageshow", recoverIfNeeded);
    window.addEventListener("online", recoverIfNeeded);

    return () => {
      aliveRef.current = false;
      checkSeqRef.current++;
      unsubscribe();
      document.removeEventListener("visibilitychange", recoverIfNeeded);
      window.removeEventListener("pageshow", recoverIfNeeded);
      window.removeEventListener("online", recoverIfNeeded);
    };
  }, [runCheck]);

  const userId = gate.kind === "ready" ? gate.account.userId : null;
  const email = gate.kind === "ready" ? gate.account.email : null;
  useEffect(() => {
    if (!userId || !email) return;
    return startSync({ userId, email });
  }, [userId, email]);

  if (gate.kind === "ready") return <>{children}</>;
  if (gate.kind === "signedOut") return <SignInScreen />;
  if (gate.kind === "checking") {
    return (
      <GateMessage
        key="checking"
        art={<PlaylistLoader />}
        title="Getting your playlists ready…"
      />
    );
  }
  if (gate.kind === "unreachable") {
    return (
      <GateMessage
        key="unreachable"
        title="Couldn't connect"
        body="Check your internet and try again."
        action={<Button onClick={() => void runCheck()}>Try again</Button>}
      />
    );
  }
  return (
    <GateMessage
      key="notInvited"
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
  art = <AppLogo />,
  title,
  body,
  action,
}: {
  art?: ReactNode;
  title: string;
  body?: string;
  action?: ReactNode;
}) {
  return (
    <main className="grid h-full place-items-center overflow-auto px-4 py-8">
      <Effect
        fade
        slide={{ direction: "up", offset: 10 }}
        className="flex max-w-sm flex-col items-center gap-3 text-center"
      >
        {art}
        <h1 className="text-2xl font-semibold tracking-[-0.03em]">{title}</h1>
        {body && <p className="text-sm text-muted-foreground">{body}</p>}
        {action}
      </Effect>
    </main>
  );
}
