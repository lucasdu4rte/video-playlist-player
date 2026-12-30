import { accessToken } from "@/lib/auth";
import { setServerLibraries, startServer, stopServer } from "@/lib/platform";
import { Recents } from "@/lib/store";

// Console handle for exercising the PC server until plan 4 adds the sharing
// toggle; plan 4 deletes this file and its import in main.tsx.
export function installDevServer(): void {
  Object.assign(window, {
    devServer: {
      start: async (root: string) => {
        const id = Recents.libraryIdFor(root);
        await startServer([{ id, root }]);
        return id;
      },
      stop: stopServer,
      setLibraries: setServerLibraries,
      token: accessToken,
    },
  });
}
