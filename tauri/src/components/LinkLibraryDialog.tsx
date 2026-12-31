import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Recents } from "@/lib/store";
import { isSharing, setOnWeb, syncSharedLibrary } from "@/lib/sharing";
import { linkLibrary, upsertLibrary, type LinkRequest } from "@/lib/sync";

type Props = {
  request: LinkRequest | null;
  onClose: (request: LinkRequest) => void;
};

export function LinkLibraryDialog({ request, onClose }: Props) {
  const [busy, setBusy] = useState(false);
  const lastRequestRef = useRef<LinkRequest | null>(null);
  if (request) lastRequestRef.current = request;
  const displayed = request ?? lastRequestRef.current;

  useEffect(() => {
    setBusy(false);
  }, [request?.path]);

  const choose = async (libraryId: string | null) => {
    if (!request) return;
    setBusy(true);
    try {
      if (libraryId) {
        await linkLibrary(request.path, libraryId, request.name);
        await syncSharedLibrary(libraryId);
      } else {
        const id = Recents.libraryIdFor(request.path);
        await upsertLibrary(id, request.name);
        if (isSharing()) await setOnWeb(id, true);
      }
    } catch (error) {
      console.error("library sync failed", error);
    } finally {
      setBusy(false);
      onClose(request);
    }
  };

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => !open && request && onClose(request)}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Link existing library?</DialogTitle>
          <DialogDescription>
            Sync progress and notes for “{displayed?.name}” with another device.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          {displayed?.candidates.map((library) => (
            <Button
              key={library.id}
              variant="outline"
              className="justify-start"
              disabled={busy}
              onClick={() => void choose(library.id)}
            >
              {library.name}
            </Button>
          ))}
        </div>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={() => void choose(null)}>
            Keep separate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
