# VMI RateCalc

Standalone piece-rate calculator and approval workflow for **Vijaya Manohar Industries**, independent of ProTrack and its database.

## Quick start (local demo mode)

No build step or package installation is required. Run from this folder with Python 3:

```powershell
py -m http.server 8082 --bind 127.0.0.1 --directory dist
```

On macOS/Linux, replace `py` with `python3`. Open **http://127.0.0.1:8082/**.

In demo mode, data is stored in browser IndexedDB (`vmiplRC`, store `data`, key `1`), with simulated role switching between **Sohail Pathan (Calculator)** and **Vivek Mittal (Plant Head)**.

## Authenticated server mode (Node.js 24+)

Uses only Node.js built-ins (`node:http`, `node:crypto`, `node:fs`, `node:sqlite`) — zero npm dependencies.

```powershell
# 1. Provision Sohail Pathan (calculator) and Vivek Mittal (approver)
#    Optional env vars: VMI_SOHAIL_USER, VMI_SOHAIL_PASSWORD, VMI_VIVEK_USER, VMI_VIVEK_PASSWORD
node server/setup.cjs

# 2. Start the server (default http://127.0.0.1:8083/)
node server/server.cjs
```

Runtime files (`data/ratecalc.db` and private versioned drawings in `data/drawings/`) are excluded by `.gitignore`. Set `VMI_SECURE_COOKIE=1` behind HTTPS in production.

## Tests

```powershell
node check.cjs        # Calculation, formatting, escaping, UX, and script syntax checks
node server/test.cjs  # Auth, RBAC, recalculation, uploads, concurrency, immutability, backup/restore
```

## Key features

- Three screens: **Calculator**, **Approvals**, and **History** with split drawing/operation view and white total panel.
- Clean drawing viewer (PDFs shown without browser PDF toolbar/sidebar, `50%`–`400%` zoom, reset, fullscreen, `Ctrl`/scroll zoom & drag-to-pan on images/SVGs).
- Immutable revision snapshots (`R00`, `R01`, ...), one `Pending` revision per part, required remarks on return, status filters, revision compare (`Diff`), CSV export, and printable rate sheets.
- JSON backup export and dry-run validated merge import for migrating existing `vmiplRC` browser data safely.

## Calculation notes

Preserves `3.14` for Excel parity and keeps full precision until display:

- `RPM = 1000 × speed (m/min) / (3.14 × diameter in mm)`
- `feed (mm/min) = RPM × feed (mm/rev)`
- `run (min/cycle) = travel (mm/cycle) / feed (mm/min)`
- `minutes/pc = ((run + handling/cycle) × cycles/pc + setup/batch / batch qty) × (1 + allowance% / 100)`
- `rate/pc = sum(unrounded operation minutes × hourly rate / 60)`

See [ANTIGRAVITY.md](ANTIGRAVITY.md) for engineering handoff notes and open owner confirmations (Cutting, Bending, Fabrication, Powder coating formulas, AMP charges, handling basis, and setup allocation).
