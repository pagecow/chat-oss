# Migrating users from the built-in apps to the .aip apps

**Status:** PLAN ONLY — nothing here is implemented, and nothing here should be implemented until
the `.aip` apps have been tested heavily in a real release. The built-in apps stay exactly where
they are.

**The constraint that shapes everything:** customers are actively using ChatOSS right now, and
their conversation history is the most valuable thing in the product. A migration that loses it —
or that cannot be undone when it goes wrong — is worse than never migrating.

---

## 1. The good news: three of the four are nearly free

The migration is much smaller than it looks, because the apps do not all store data the same way.

| app | where its data lives today | what migration actually needs |
| --- | -------------------------- | ----------------------------- |
| **Kanban** | the shared `boards` API — the same host store the `.aip` app already reads | **nothing.** Both read the same boards. Install the `.aip` and the user's boards are already there. |
| **Connect** | server configs in host storage; secrets already in the OS keychain | **small.** Copy the server list; the keychain entries are re-pointed by name, never re-entered. |
| **Create** | no durable user data of its own (it operates on folders on disk) | **nothing.** |
| **Code** | conversations + messages in `chatoss.db` | **the whole job.** This is the only real migration. |

So the plan below is essentially "how do we move Code conversations safely," and the rest is a
footnote. Confirm the Kanban claim with a real side-by-side test before relying on it — it is the
single biggest simplification available.

---

## 2. Why the app cannot just read the old data

A `.aip` app's SQLite database lives in `app-dbs/<appId>/`, and it has no access to `chatoss.db`.
That isolation is correct and must not be weakened for this: an app that can read the host database
can read every other app's data.

So the export has to be **host-driven**. The platform hands the data over; the app writes it into
its own store. The host decides what is exportable and the user consents once; the app owns the
transform, because only the app knows its own schema.

### The proposed API

Gated on the app declaring `supersedes: ["code"]` (the mechanism landed in Wave A) plus a
prompt-once `migrate` capability. Both conditions, not either — an app that is not offering itself
as a replacement for a built-in has no business reading that built-in's data.

```ts
migrate.preview(module)            → { conversations, messages, attachments, bytes }
migrate.export(module, { after?, limit? })
                                   → { schema: 1, module, exportedAt, cursor,
                                       conversations: [...], messages: [...],
                                       attachments: [{ ref: 'blobs/<sha256>', bytes, mime }],
                                       done: boolean }
migrate.complete(module, { counts }) → { verified: boolean, mismatch?: {...} }
```

Four properties do the real work:

- **`preview` first.** The user sees *"1,284 conversations, 96,401 messages, 2.1 GB of
  attachments"* and decides. No migration should ever start as a surprise. (Note the scale this has
  to survive: a real user's `chatoss.db` on this machine is already **363 MB**.)
- **Cursored and chunked.** `export` returns a page and a cursor. Never one 363 MB payload, never
  one giant transaction. An interrupted migration resumes from the cursor instead of starting over.
- **Attachments by reference.** Blobs are already content-addressed in `blobs/<sha256>`; the export
  passes references, and the app copies or links them. Serialising binaries through the bridge
  would be slow, memory-hungry, and pointless.
- **Idempotent by original id.** The app writes with `INSERT … ON CONFLICT DO NOTHING` keyed on the
  *source* conversation and message ids. Re-running the import is a no-op for anything already
  there. This is the property that makes everything else safe.

---

## 3. The switch: verified, reversible, non-destructive

```
  install .aip  →  preview  →  import (chunked, resumable)  →  verify counts  →  supersede
                                                                                     │
                                                        "Switch back" ───────────────┘
```

Three rules, and they matter more than the mechanism:

1. **The source is never deleted.** Migration copies. The built-in's rows stay in `chatoss.db`
   untouched, indefinitely. Retiring that data is a separate decision, taken much later, with its
   own explicit confirmation — or never. Disk is cheaper than a support incident.
2. **Supersede only activates on a verified import.** The app reports its written counts;
   `migrate.complete` compares them against the source counts and refuses on mismatch. A partial
   import must not be allowed to become the user's only view of their history.
3. **"Switch back" is always one click.** Supersede is reversible by design (Wave A). Un-superseding
   restores the built-in instantly, with all of its data intact — because of rule 1.

Because the import is idempotent and the source is never deleted, a user can flip back and forth
freely. Anything they create in the built-in while switched back is picked up by simply re-running
the import. That is what makes this a safe experiment rather than a one-way door.

---

## 4. What will not migrate cleanly — say so up front

Be honest in the UI rather than silently dropping things:

- **In-flight runs and live PTY sessions.** Refuse to start a migration while a run is active;
  terminal sessions do not transfer.
- **Worktree and orchestrator state.** Export the records so the new app can *show* them, even in a
  release where it cannot yet drive them. A read-only history beats a hole.
- **Anything the `.aip` app does not yet implement.** Import the data anyway and keep it, so a later
  version of the app can surface it. Never discard on import because the current UI has no place to
  put it — a lossy import cannot be fixed later; a lossy *display* can.

---

## 5. Rollout

| stage | what ships | gate to the next stage |
| ----- | ---------- | ---------------------- |
| **1. Side by side** | `.aip` apps installable, superseding nothing. Two pills in the dock. | The owner has used them daily and is satisfied. |
| **2. Opt-in switch** | "Try the new Code app" → preview → import → supersede, with a visible **Switch back**. | A real cohort switched, and the switch-back rate and reported issues are acceptable. |
| **3. Default for new installs** | New users get the `.aip` apps; existing users keep their choice. | A full release cycle with no data-loss reports. |
| **4. Retire the built-in** | Only if stage 3 is boring. | — |

Stage 1 is where you are now. The only thing standing between here and stage 2 is the `migrate`
API and a lot of real-world testing.

**Do not skip stage 2 to save time.** The most likely failure mode is not a bug in the export — it
is discovering that the `.aip` Code app is missing something the user depended on daily. A
reversible opt-in surfaces that in a support message; an irreversible default surfaces it as
churn.

---

## 6. Before any of this: the honest prerequisite

The `.aip` apps do not yet have full feature parity with the built-ins. The 2026-08-21 audit counted
roughly two dozen user-visible Code capabilities with no counterpart, and while today's work closed
a large part of that, it did not close all of it. Migration is a data problem *and* a parity
problem, and the data half is the easier one.

So: **use the new apps yourself, hard, for a while first.** The parity gaps will announce
themselves faster than any checklist, and every one you find before stage 2 is one a customer does
not find after it.
