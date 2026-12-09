# English README screenshots

Regenerate `docs/images/readme/en/*.png`:

```bash
./run.sh
```

The script seeds a throwaway data directory (`data-readme-en/`), creates a
throwaway project in `/tmp/agentdeck-demo`, builds `agentdeck-readme`, serves it
on `127.0.0.1:8324`, and drives the real UI with Playwright.

Why it is built this way:

- **No real data.** Sessions, events, board cards and the project come from
  `seed.py` / `seed-board.py` / `make-project.sh`. The demo instance never
  scans or copies the dogfooding instance's conversations.
- **No model runs.** Every CLI path points at a nonexistent file, so a seeded
  resident or an accidental dispatch fails immediately instead of spending
  tokens with real credentials.
- **UI chrome is translated at runtime.** AgentDeck ships Chinese-only copy.
  `ui-en.js` rewrites labels, buttons and tooltips in the DOM; the screenshots
  therefore show the real layout with English copy, while the product itself is
  still Chinese. The English README says so under the gallery.
- **Deterministic stats.** `/api/stats` is intercepted with a fixed payload, so
  the stats picture never leaks the capture machine's real usage.

Requirements: Node 18+, Chrome (Playwright uses the system Chrome), and Go for
the build. `npm install` in this directory once before the first run.
