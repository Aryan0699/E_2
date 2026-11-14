# Testing

Run:

```bash
python -m unittest discover -s tests -v
```

The suite covers:

- resolution across different prompt IDs in one session;
- user, session, and source isolation;
- direct and provider-backed categories;
- provider fallback and provider failures;
- partial, unresolved, no-match, and error responses;
- spoofed `<ResolvedN>` rejection;
- idempotent resolution and session-scoped numbering;
- trusted execution lookup;
- SQLite uniqueness and single-table schema;
- argument, context, and size validation.

