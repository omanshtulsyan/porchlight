# Protocol fixtures

These files are the canonical wire examples for the Porchlight protocol: client and server WebSocket messages, the `GET /v1/graph` response, and the Argon2id prehash vectors. The server tests (vitest, imported as JSON), the Rust app tests (`include_str!`) and the Node tests under `tools/fake-friend` all parse them, so change a fixture only together with all three implementations. Each file holds exactly one JSON value.
