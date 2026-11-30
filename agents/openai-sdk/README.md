# OpenAI SDK wallet agent

Current architecture, flows, setup and pending work: [implementation handover](../../docs/implementation-handover.md).

Core runs the single-agent wallet runtime in [src/minimal](src/minimal/README.md).
From the repository root, start the backend with:

```bash
cd core
npm run http
```

`npm run http:minimal` explicitly selects the same runtime. For SDK checks, run
`npm run typecheck` and `npm run test:minimal` from this directory.
