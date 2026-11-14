# Database contract

The included SQLite adapter uses one table: `resolve_entries`.

An upstream component inserts the source mapping fields:

- `user_id`, `session_id`, and `source`;
- `placeholder_name`, `placeholder_value`, and `tag`;
- `created_at`.

The resolver fills the nullable resolution fields:

- `resolved_placeholder` and `resolved_index`;
- `resolved_value`, `resolver`, and `resolved_at`.

Input placeholder creation and its sequential category counters are owned by the
upstream producer. The resolver only requires placeholder names to be unique inside
`(user_id, session_id, source)`.

Resolution allocation uses `BEGIN IMMEDIATE` and an indexed
`MAX(resolved_index) + 1` query. It is idempotent: resolving the same source
placeholder again returns its existing `<ResolvedN>` value.

The supplied adapter uses standard SQLite for portability. Applications requiring
at-rest encryption should provide an encrypted SQLite connection/store implementation
without changing `ResolveTool`.

