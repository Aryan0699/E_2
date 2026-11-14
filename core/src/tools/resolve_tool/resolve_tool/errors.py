class ResolveError(Exception):
    """Stable resolver error that is safe to translate into an error code."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code

