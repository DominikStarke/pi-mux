# Running pi in the container

A ready-made test container lives in `docker/` — the extension sources are
live-mounted, so host edits show up inside without a rebuild:

```bash
cd docker
docker compose build                           # once — and after Dockerfile changes
docker compose up -d                           # (up would build automatically if the image is missing)
docker compose exec agent bash                 # interactive shell inside the container
```

Note: `src/` source changes need NO rebuild — they are live-mounted. Only
Dockerfile/compose changes do.

Inside the container pi loads `/opt/src/index.ts` automatically — agents live in
`/workspace` (mounted from `docker/workspace`):

```bash
cd /workspace
MUX_NAME=alpha pi                              # first agent boots the shared server (:9417)
MUX_NAME=beta pi                               # second agent joins the same space
/reload                                       # pick up host src/ changes without restart
```

The `pi-home` volume persists sessions across container restarts; several
containers in the same workspace share one server per `MUX_PORT`.
