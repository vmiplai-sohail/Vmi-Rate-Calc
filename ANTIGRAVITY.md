# VMI RateCalc | Engineering handoff

Continue the existing standalone application for Vijaya Manohar Industries. Preserve the three screens, split drawing and operation view, VMI branding and white total panel with dark text. Keep this project independent of ProTrack and its database.

## Start here

Open this folder in Antigravity. The complete editable source is dist/index.html, including CSS, JavaScript and sample SVG. Keep dist under version control. There is no build step, dependency install or environment file. Source commit 6154aa9a7023ae6af06282c54e2b0a3b300a3d2e. Hosting configuration is intentionally excluded.

Run from this directory on Windows with Python 3 installed.

    py -m http.server 8082 --bind 127.0.0.1 --directory dist

On macOS or Linux replace py with python3. Open http://127.0.0.1:8082/ and use Ctrl+C to stop. Run node check.cjs for a calculation regression check if Node.js is installed.

## First task for Antigravity

Launch the existing demo, run the baseline checks and report findings before changing calculation rules. Preserve the functioning UI. Work locally until deployment is requested.

1. Verify 332/P1050, batch 18, allowance 15%, hourly rate ₹90. Five operations should total 46.05258122 min and ₹69.08 per piece. The Ø16 operation uses 35 m/min. The SVG is illustrative only.
2. Add another part and attach a sample PDF or PNG. Switch parts, reload and verify each drawing. Check the total and submit button at mobile and desktop widths.
3. Submit as Sohail, switch to Vivek, open Approvals and return with remarks. Edit the draft, resubmit and approve. Verify both snapshots in History, including drawings and inputs. Editing a draft must leave previous revisions unchanged.

## Calculation rules

See calc, seed, sum and breakdown. Preserve 3.14 for Excel compatibility. Keep precision until display.

    RPM = 1000 × speed (m/min) / (3.14 × diameter in mm)
    feed (mm/min) = RPM × feed (mm/rev)
    run (min/cycle) = travel (mm/cycle) / feed (mm/min)
    minutes/pc = ((run + handling per cycle) × cycles per piece
                  + setup minutes per batch / batch quantity) × (1 + allowance % / 100)
    rate/pc = sum of unrounded operation minutes × respective hourly rates / 60

Loading and manual entries use measured run minutes. Cutting, Bending, Fabrication and Powder currently use measured times too. Validate department-specific formulas with the owner. Confirm AMP charges, handling per piece versus per pass, setup allocation and hourly rate meaning before expanding the Excel rules. Avoid double-counting passes or allowances.

## Production priorities

- Current roles simulate approval. Implement two authenticated accounts with server-enforced permissions. Sohail Pathan prepares and submits. Vivek Mittal, Plant Head, approves or returns with remarks. Recompute totals server-side and reject invalid inputs.
- Replace local persistence with a dedicated database and private versioned drawing storage. Link parts by unique part number. Keep immutable submitted inputs, drawing revision, calculation version, totals, reviewer, timestamps and remarks. Allow one pending revision per part. Preserve approved history and test backup restoration.
- IndexedDB vmiplRC, store data, key 1 contains parts and history on each browser origin. This ZIP contains source and seed data only. Provide export from the original origin before migration. Validate imports on a copy and reconcile records. Never clear existing browser data during migration.
- Test permissions across separate sessions, concurrent decisions, reloads, drawing replacement and historical calculations. Keep credentials outside client code and Git. Use sample data until access and storage are verified.
