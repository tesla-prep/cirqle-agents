## [0.1.0]

### Added

* Automatic WhatsApp linking requires a recent phone poll and pauses after three failed attempts across restarts. Manual pairing takes priority.
* Element and Respond.io share a 48-hour reservation for a new WhatsApp contact. Active restrictions prevent starting new conversations.
* Inbox state includes the bridge error, connection phase, restriction expiry, enforcement type and linking hold when available.

### Changed

* WhatsApp searches defer phone lookup until selection. Staff read receipts still propagate and typing indicators are limited to Telegram.
* Team Messenger now limits WhatsApp history at linking and rotates production container logs.
