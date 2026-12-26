# Separation staging plan

No production changes authorized yet. Preview is static and has no credentials or network calls.

- Create independent Digital Den repository and hosting project; preserve main website.
- Create separate Firebase project, migrate Digital Den applications, business settings, partnership inquiries, announcements, Discord links, restock and LOA records; preserve document IDs and timestamps. Review admin authentication and rules. Never copy credentials into Git.
- Stage dedicated Worker using configurable origin, Firebase project and administrator identity; use test Discord guild/bot and no production cron during testing.
- Replace absolute /remingtonsDD/ paths for subdomain root, review OAuth redirects and CORS.
- Verify all workflows and compare migration counts; freeze writes briefly for final delta migration only after approval.
- Switch DNS and Discord interaction endpoint only after approval; prevent duplicate scheduled workers. Retain old URLs as redirects and preserve rollback configuration.
