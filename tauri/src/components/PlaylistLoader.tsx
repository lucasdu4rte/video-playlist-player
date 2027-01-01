const CLIP_PROGRESS = ["72%", "35%", "100%"];

export function PlaylistLoader() {
  return (
    <div aria-hidden="true" className="relative h-24 w-34">
      {CLIP_PROGRESS.map((progress) => (
        <div
          key={progress}
          className="playlist-loader-clip absolute inset-x-0 bottom-1.5 flex h-[78px] flex-col gap-1.5 rounded-[9px] border-2 border-foreground bg-background p-1.5"
        >
          <div className="grid flex-1 place-items-center rounded bg-foreground/[0.07]">
            <svg width="16" height="16" viewBox="0 0 16 16">
              <path d="M5 3.2v9.6l7.6-4.8z" fill="currentColor" />
            </svg>
          </div>
          <div className="h-[3px] overflow-hidden rounded-full bg-foreground/15">
            <div className="h-full bg-foreground" style={{ width: progress }} />
          </div>
        </div>
      ))}
    </div>
  );
}
