## [0.2.0]

### Added

* Configure WhatsApp retry limits, delays, phone polling, code delivery, manual linking priority, contact reservations and typing through relay environment variables.
* Added an optional WhatsApp tunnel Compose overlay and a standalone SOCKS5 UDP diagnostic.

### Fixed

* A slow chat creation no longer blocks other contacts. Concurrent requests for the same new chat share one operation.
* Cancel ambiguous pending pairing codes and avoid counting a request interrupted before pairing starts.
* A relink attempt counts toward the limit only once its code reaches the phone, so a bridge restart or error does not use one up; the pause still grows with every attempt, by default 5, 15, then 60 minutes, so a failing bridge asks for at most about 24 codes a day.
* Respond.io again refuses a number the bridge cannot resolve as not on WhatsApp, whatever the bridge's error status (#166).
* Relink steps and failure reasons are logged again, by owner, without the number.
* Respond.io no longer moves a new contact to the next number while the first number is restricted; it refuses instead.

## [0.1.0]

### Added

* Automatic WhatsApp linking requires a recent phone poll and pauses after three failed attempts across restarts. Manual pairing takes priority.
* Element and Respond.io share a 48-hour reservation for a new WhatsApp contact. Active restrictions prevent starting new conversations.
* Inbox state includes the bridge error, connection phase, restriction expiry, enforcement type and linking hold when available.

### Changed

* WhatsApp searches defer phone lookup until selection. Staff read receipts and typing still propagate; `WHATSAPP_MIRROR_TYPING=false` keeps typing off WhatsApp.
* The production relay bot, Respond.io adapter and WhatsApp bridge rotate their container logs.
