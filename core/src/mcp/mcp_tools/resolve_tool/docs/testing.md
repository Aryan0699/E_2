# Testing

```bash
npm run typecheck
npm test
npm run build
```

The test suite covers single-placeholder session resolution, scope isolation,
placeholder/tag validation, provider fallback and failure, direct categories,
unresolved results, idempotent counters, atomic rollback, database constraints,
live on-chain ENS resolution with viem (`vitalik.eth`), and trusted execution lookup.

