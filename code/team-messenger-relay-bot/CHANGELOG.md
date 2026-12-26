## [0.3.0]

### Changed

* `POST /api/respond-io/chats` returns HTTP 502 for bridge failures and incomplete chat responses. A missing contact still returns 404.

### Fixed

* Relink diagnostics distinguish issuing a code to a signed request from successful pairing.

## [0.2.0]

### Added

* Configure WhatsApp retry limits, delays, phone polling, code delivery, manual linking priority, contact reservations and typing through relay environment variables.
* Added an optional WhatsApp tunnel Compose overlay and a standalone SOCKS5 UDP diagnostic.

### Fixed

* A slow chat creation no longer blocks other contacts. Concurrent requests for the same new chat share one operation.
* Cancel ambiguous pending pairing codes and avoid counting a request interrupted before pairing starts.
* Respond.io again refuses a number the bridge cannot resolve as not on WhatsApp, whatever the bridge's error status (#166).
* Relink steps and failure reasons are logged again, by owner, without the number.
* Every relink start counts toward the limit of 3 again, including a bridge failure before the code reaches the phone; the default pauses are 5 and 15 minutes. Attempts saved by the previous build keep their count.

## [0.1.0]

### Added

* Automatic WhatsApp linking requires a recent phone poll and pauses after three failed attempts across restarts. Manual pairing takes priority.
* Element and Respond.io share a 48-hour reservation for a new WhatsApp contact. Active restrictions prevent starting new conversations.
* Inbox state includes the bridge error, connection phase, restriction expiry, enforcement type and linking hold when available.

### Changed

* WhatsApp searches defer phone lookup until selection. Staff read receipts still propagate and typing indicators are limited to Telegram.
* Team Messenger now limits WhatsApp history at linking and rotates production container logs.
