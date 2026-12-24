---
date: "2026-12-24"
author: "@motoki317"
status: "accepted"
---

# Context

This replaces [Real-time transport over SSE](./_20260527-realtime-transport-sse.md). A tab opens a
stream for the namespace list and one for the graph, and two more for the events and logs of an open
drawer. A browser allows six HTTP/1.1 connections per host, shared by all tabs. HTTP/2 lifts the
limit, but browsers use it only over TLS. So with `kd` or `kubectl port-forward` on localhost, the
second tab with an open drawer blocked every other request, and a third tab did not load at all.

# Decision

- Every live feed is its own **WebSocket**, on the same `…/stream` URL as before. Browsers count
  WebSockets separately and allow hundreds of them.
- The server sends JSON text messages, `{"event": "patch", "data": …}`, and ignores the client.
- A stream starts with the full state, or with the last lines of a log. So a client reconnects without
  a session on the server.
- The server sends a `ping` event every 15 s. The client replaces a stream that is silent for 40 s, and
  retries a closed one after 3 s, then more slowly, up to 30 s.
- The server collects changes before it sends them. The graph waits 300 ms. The namespace health
  recomputes at most every 15 s, because it reads every namespace. Kubernetes events are not in the
  cache, so the server lists them on an interval and sends a changed list.
- The client never polls.

# Consequences

- The handshake is a normal GET request, so the same authentication and policy apply.
- Browsers let any site open a WebSocket and send the login cookie with it. The server therefore
  rejects a handshake whose `Origin` differs from `Host`.
- The login proxy must pass WebSocket connections and keep the `Host` header.
- The client must reconnect by itself, which `EventSource` did in part.

# Alternatives

- **One SSE connection per tab for all feeds.** Rejected: the server needs a session and a second
  endpoint to add and remove feeds, and the sixth tab still blocks.
- **One WebSocket per tab for all feeds.** Rejected: it adds a subscription protocol, but the number
  of WebSockets is not a problem.
- **A SharedWorker that holds the streams of all tabs.** Rejected: it needs the same protocol
  between the worker and the tabs.
- **HTTP/2 without TLS.** Browsers do not support it.
