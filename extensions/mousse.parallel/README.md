# Parallel Search Extension (`mousse.parallel`)

Standalone search provider extension for Mousse implementing `mousse/search/v1` over a private stdio server with zero external dependencies.

- Manifest: `mousse-extension.json`
- Backend: `bin/parallel-search.mjs` (calls `POST https://api.parallel.ai/v1/search` using the per-attempt key supplied by Mousse)
- Credentials: declared as `kind: "secretPool"` (`apiKeys`), stored and ordered by Mousse per profile; never read from environment variables
