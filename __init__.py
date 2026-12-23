"""Agent half of the context-window plugin.

The real work lives in dashboard/plugin_api.py (mounted by the gateway web
server at /api/plugins/context-window). This module exists so the gateway's
plugin loader finds a loadable package; nothing to register agent-side.
"""


def register(ctx):
    return None
