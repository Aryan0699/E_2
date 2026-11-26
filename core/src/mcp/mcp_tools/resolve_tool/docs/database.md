# Database contract

The included SQLite adapter uses one `resolve_entries` table. An upstream producer
inserts source fields; the resolver fills the nullable resolution fields.

Source fields:

```text
user_id, session_id, source, placeholder_name,
placeholder_value, tag, created_at
```

Resolution fields:

```text
resolved_placeholder, resolved_index,
resolved_value, resolver, resolved_at
```

`BEGIN IMMEDIATE` makes `<ResolvedN>` allocation atomic and idempotent. The reference
database is not encrypted. Production applications should implement `ResolveStore`
over their encrypted vault instead of copying sensitive mappings into plaintext.

