# Browser cookie sync

Paseo Desktop shares each browser profile's cookies between machines through a daemon they both connect to, so a login on one machine works on the others. The same mechanism keeps a profile's local partition and its host-proxied partitions (see [`browser-partition.ts`](../packages/desktop/src/features/browser-partition.ts)) on one cookie set.

## Pieces

| Piece      | Where                                                         | Owns                                                                       |
| ---------- | ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Engine     | `packages/desktop/src/features/browser-cookie-sync/engine.ts` | Watching every partition of a profile, applying remote changes, the ledger |
| Controller | `packages/app/src/desktop/browser/cookie-sync/controller.ts`  | One daemon client: catch up, push, apply                                   |
| Store      | `packages/server/src/server/browser-cookie-sync/store.ts`     | The daemon's copy, revisions, pruning                                      |
| Protocol   | `packages/protocol/src/browser-cookie-sync.ts`                | `browser.cookie_sync.*`, limits, the merge rule                            |

## Merge rule

Every replica, the daemon and each desktop, keeps the newest version of each cookie with `browserCookieVersionWins`. A cookie is keyed by host-only flag, lowercased domain, path and name. The newest `updatedAt`/`removedAt` wins, a deletion beats a set from the same millisecond, and equal-time sets resolve by content. Keep the rule in the protocol package so the replicas cannot drift apart.

Chromium does not expose when a cookie last changed, so the desktop keeps a ledger in `userData/browser-cookie-sync-ledger.json`: per cookie, when it changed and a fingerprint of its value. It holds no values. A cookie the ledger has never seen counts as changed at time 0, so it loses to anything synced. This is what keeps the connect-time merge from replacing a newer login with an older one: the desktop applies only versions newer than its own, then pushes its whole profile, and the daemon keeps only versions newer than its own.

The daemon caps timestamps at five minutes ahead of its own clock, so one machine with a fast clock cannot win every merge.

## Echo and causes

Before the engine writes a cookie into a partition, it updates its winning version and records the write as an expected echo for that partition and cookie. The `changed` event Chromium raises for the write consumes the expectation and is not sent anywhere. Don't replace this with a suppression window: events arrive after the write settles, and a timed window either drops a real change or echoes ours.

Chromium may store a cookie differently from how it was written: it caps expiry at 400 days from now, so a 400-day cookie from a machine whose clock runs ahead, or any longer one, comes back with a shorter expiry. An echo matches when everything but the expiry is equal and the stored expiry is not later than the written one. The engine then records what Chromium stored and keeps the cookie's `updatedAt`. Treating the shortened copy as a new local change sends it back with a fresh timestamp, and two machines would trade the cookie forever.

Only `cause === "explicit"` removals become tombstones. `overwrite` removals precede the insert that replaces them, `expired` happens on every machine by itself, and `evicted` is one partition's capacity.

## Partitions

A profile's partitions are its local one plus one per host it was browsed through. The first snapshot or apply of a profile attaches the local partition and every partition of the profile under `userData/Partitions/`, so a login made through a host-proxied tab in an earlier launch syncs before any tab opens. Partitions created later attach when their webview does.

## Delivery

`browser.cookie_sync.pull.request` with `observe: true` opens an owned subscription; the daemon sends `browser.cookie_sync.changed` on it when another session's push changes that profile. The pushing session is not notified. Pull pages hold at most 500 entries and each stored change has its own revision, so `sinceRevision` resumes exactly. The client observation re-pulls from the last revision on reconnect, and the controller then pushes the local snapshot again.

Each window runs its own daemon clients, and main sends every local change to every window. Two rules keep that to one push per machine:

- Main tags each batch with an id. A connected window claims the batch for its daemon (`paseo:browser:cookie-sync:claim`) before pushing it, and only the first claim per daemon succeeds.
- Every window pushes with main's per-launch `sourceClientId`. When the daemon reports one window's push to another window of the same machine, the controller sees its own id and does not apply it.

Remote changes are not re-emitted by the engine, so a desktop connected to two daemons does not relay one daemon's changes to the other.

## Security

Synced cookies are live sessions, including `httpOnly` ones. The daemon stores them in plaintext in `$PASEO_HOME/browser-cookie-sync.json` (mode 0600), and every `browser.cookie_sync.*` operation requires `workspace.write`, the authority that already lets a client drive the desktop browser through the network tunnel. Any principal with `workspace.write` on the daemon can read every synced login. Only Paseo windows may call the desktop IPC (`paseo:browser:cookie-sync:*`); a webview cannot. Never log cookie values.
