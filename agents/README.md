# Agent runtimes

Interchangeable reasoning runtimes. Each one connects to the core MCP server
for tools and implements only the reasoning loop.

- `openai-sdk/` — planner-executor on the OpenAI Agents SDK
- `langgraph/` — graph-based runtime on LangGraph (Python)
- `conformance/` — scenarios every runtime must pass
