# WO-AUTHOR-STANDING: writing work-order drafts

WO Class: DOCUMENTATION-ONLY
Base branch: main

A standing spec, not a task to build. A workflow may start only with a spec behind it (`docs/operations/run-authority-required.md`), and `bdc-wo-author` cannot name the work order it is about to write, so each of its runs names this file.

A run drafts one new work-order file in `docs/work-orders/` of bdc-xo, checks it, and puts it on a held `wo/author-` branch with a pull request. It changes no product code, never edits a spec that is already on bdc-xo `main`, and merges nothing.

Keep the `WO Class` and `Base branch` lines: the start check reads them. The ID has no number at the end on purpose, so the intake never takes it for the ID of the new work order.
