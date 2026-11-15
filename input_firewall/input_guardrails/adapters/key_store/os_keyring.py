import secrets
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError

class OSKeyring:
    """OS credential storage only. Caller serializes initialization across processes."""
    def __init__(self, service: str, account: str):
        self.service = service
        self.account = account

    def get_or_create_key(self, *, allow_create: bool = True) -> bytes:
        try:
            import keyring
        except ImportError:
            raise DependencyUnavailable('KEYRING_UNAVAILABLE') from None
        try:
            backend = keyring.get_keyring()
            # Explicit allowlist excludes null, plaintext and third-party file backends.
            approved = {
                ('keyring.backends.SecretService', 'Keyring'),
                ('keyring.backends.macOS', 'Keyring'),
                ('keyring.backends.Windows', 'WinVaultKeyring'),
            }
            if (type(backend).__module__, type(backend).__name__) not in approved:
                raise GuardrailError('INSECURE_KEYRING_BACKEND')
            value = backend.get_password(self.service, self.account)
            if value is None:
                if not allow_create:
                    raise GuardrailError('VAULT_KEY_MISSING')
                value = secrets.token_hex(32)
                backend.set_password(self.service, self.account, value)
            if backend.get_password(self.service, self.account) != value:
                raise GuardrailError('KEYRING_ROUNDTRIP_FAILED')
            key = bytes.fromhex(value)
            if len(key) != 32:
                raise GuardrailError('INVALID_VAULT_KEY')
            return key
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('KEYRING_ACCESS_FAILED') from None
