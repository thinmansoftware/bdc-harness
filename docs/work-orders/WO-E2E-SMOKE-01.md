# WO-E2E-SMOKE-01: smoke tests of the workflow engine

WO Class: AUDIT
Base branch: dev

A standing spec, not a task to build. The E2E Smoke Tests job runs four `e2e-*` workflows on every push to `dev` or `main`. A workflow may start only with a run authority and a spec behind it (bdc-xo#7451, `docs/operations/run-authority-required.md`), so those runs name this file.

They run a few shell and script steps and, when a key is present, one short prompt to a model. They write no code, push nothing and merge nothing. Keep the `WO Class` and `Base branch` lines: the start check reads them.
