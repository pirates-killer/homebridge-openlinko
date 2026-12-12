// Whole-home command guard. Siri's "turn on everything" (or a misheard request) writes On=true to
// every switch in the Home in the same instant, and the car's Find / Windows Vent / Sunroof Tilt
// tiles are switches too: the horn and an open sunroof at night. A person taps one car tile at a
// time, so the plugin holds each car command for a moment; if commands for two or more car tiles
// arrive together, it was a whole-home command and none of them is sent.

export const GROUP_WINDOW_MS = 1_000;

interface Held {
  tile: string;      // accessory UUID: several writes to ONE tile (A/C on + temperature) are fine
  label: string;
  run: () => void;
  cancel: () => void;
}

export class CommandGate {
  private held: Held[] = [];
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly enabled: boolean,
    private readonly onBlocked: (labels: string[], count: number) => void,
    private readonly windowMs = GROUP_WINDOW_MS,
  ) {}

  submit(tile: string, label: string, run: () => void, cancel: () => void): void {
    if (!this.enabled) {
      run();
      return;
    }
    this.held.push({ tile, label, run, cancel });
    this.timer ??= setTimeout(() => this.flush(), this.windowMs);
  }

  private flush(): void {
    const batch = this.held;
    this.held = [];
    this.timer = undefined;
    if (new Set(batch.map((h) => h.tile)).size > 1) {
      this.onBlocked([...new Set(batch.map((h) => h.label))], batch.length);
      for (const h of batch) {
        h.cancel();
      }
      return;
    }
    for (const h of batch) {
      h.run();
    }
  }
}
