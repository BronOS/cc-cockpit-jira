---
worth: later
where: dist/host.js
added: 2026-12-03
---
# Mark read closes the window even when saving "seen" failed

Since 0.11.0 Mark read closes the issue window. When the seen state fails to save, the window still closes and the
issue stays unread with no notice (team run 006, N10). Keep the window open and show the error instead.
