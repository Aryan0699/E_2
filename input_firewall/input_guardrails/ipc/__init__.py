"""Stdio IPC between the TypeScript core and the Python worker (stdlib only)."""
from input_guardrails.ipc.channel import ChannelClosed, PROTOCOL_VERSION, StdioChannel

__all__ = ['ChannelClosed', 'PROTOCOL_VERSION', 'StdioChannel']
