# Session Resolve Tool

A standalone Python package that converts opaque input placeholders such as
`<Contact_name1>` and `<Number1>` into `<ResolvedN>` placeholders without returning
their values to an LLM.

This branch intentionally contains no Input Guardrails implementation and imports
nothing from `input_guardrails`. The integration boundary is `ResolveStore`. A
single-table SQLite implementation is included.

## Multi-turn session behavior

Database reads are scoped by the trusted `(user_id, session_id, source)` tuple; the
resolver does not require or accept a prompt identifier:

```text
p1: Send to Aryan  -> Send to <Contact_name1>
p2: 5 ETH          -> <Number1> ETH

combined: Send <Number1> ETH to <Contact_name1>
resolved: Send <Resolved1> ETH to <Resolved2>
```

The mappings may originate in different prompts. They resolve together because they
belong to the same authenticated session. A different user, session, or source cannot
read them.

## Example

```python
from datetime import datetime, timezone
from resolve_tool import (
    Category, PhonebookProvider, PlaceholderRecord, ResolveContext,
    ResolveTool, SQLiteResolveStore, Source,
)

store = SQLiteResolveStore("resolve.db")

# The upstream placeholder producer writes this row. The resolver does not create
# input placeholders itself.
store.seed_placeholder(PlaceholderRecord(
    user_id="u1", session_id="s1", source=Source.USER,
    placeholder_name="<Contact_name1>", placeholder_value="Aryan",
    category=Category.CONTACT_NAME, created_at=datetime.now(timezone.utc),
))

provider = PhonebookProvider({
    "u1": {"Aryan": "0x1111111111111111111111111111111111111111"}
})
tool = ResolveTool(store, providers=(provider,))
context = ResolveContext.validate("u1", "s1", "USER")
response = tool.call({
    "prompt": "Send to <Contact_name1>",
    "other_info": None,
}, context=context)
print(response.to_dict())
```

When Input Guardrails is installed, its encrypted `guardrail.vault` implements the
same store protocol and can be passed directly to `ResolveTool` instead of using the
standalone SQLite adapter.

`lookup_for_execution()` is a trusted host API. Never register it as an LLM-callable
tool.

## Test

```bash
python -m unittest discover -s tests -v
```

See [architecture](docs/architecture.md), [database contract](docs/database.md), and
[testing](docs/testing.md).

