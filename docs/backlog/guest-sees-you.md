---
worth: later
where: dist/host.js
added: 2026-12-03
---
# A guest sees the owner's comments as "You"

The issue window's head and comment rows (`windowHead`, `commentRow`) render "You" for the owner once, for every copy,
so a guest reads the owner's comments as their own (review R5-7, team run 006). Render per copy from `from.person`, or
name the owner for guests.
