# WO-ASSIST-STANDING: general help runs

WO Class: AUDIT

A standing spec, not a task to build. A workflow may start only with a spec behind it (`docs/operations/run-authority-required.md`), so each run of `archon-assist`, the general helper, names this file.

A run answers a question, explains code or looks into a failure. Code changes that will be kept, pushes and merges need their own work order and are outside this spec. This text states the limit; nothing in the engine enforces it.

Keep the `WO Class` line: the start check reads it. There is no base-branch line on purpose: this helper runs in any registered repo, so the run uses that repo's own default branch.
