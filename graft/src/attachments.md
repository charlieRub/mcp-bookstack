# src/attachments.mjs

- keyOf · function · L14-L14 — keyOf = ({owner, chat})
- Attachments · class · L16-L84 — class Attachments
- constructor · method · L21-L23 — constructor({maxTotal = MAX_TOTAL_BYTES, maxChat = MAX_CHAT_BYTES, ttl = TTL_MS, now = Date.now} = {})
- add · method · L29-L33 — add(who, original)
- addNow · method · L35-L60 — async addNow(who, original)
- list · method · L62-L65 — list(who)
- touch · method · L67-L74 — touch(key)
- drop · method · L76-L79 — drop(key)
- expire · method · L81-L83 — expire()
