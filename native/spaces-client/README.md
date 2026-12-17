# Spaces client

`mousse-spaces-client`, the chat Group client of
[mousse-spaces](https://github.com/mousse-agent/mousse-spaces), built at the commit in `SPACES_COMMIT` with the
[mousse-net](https://github.com/mousse-agent/mousse-net) sibling at `NET_COMMIT` (the commit the mousse-spaces README
names for it). `node scripts/build-spaces-client.mjs` builds it into `target/package`, which electron-builder copies
to `resources/spaces-client`. Move both pins together.
