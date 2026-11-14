class GuardrailError(Exception):
    """Only safe reason codes may cross the security boundary."""
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)

class LimitExceeded(GuardrailError):
    pass

class DependencyUnavailable(GuardrailError):
    pass
