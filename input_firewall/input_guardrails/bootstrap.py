"""Compose the standalone encrypted vault using the configured key backend."""
import hashlib
import os
from input_guardrails.adapters.key_store.file_key_store import FileKeyStore
from input_guardrails.adapters.key_store.os_keyring import OSKeyring
from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.config.settings import Settings


def open_vault(settings: Settings) -> SQLiteVault:
    # Every physical vault has a separately scoped OS credential.
    # Lowercased so `c:` and `C:` spellings share one key; must match
    # keyringAccountForPath in core/src/connectors/sqlcipher/keyProvider.ts.
    account = hashlib.sha256(str(settings.database_path.absolute()).lower().encode()).hexdigest()
    # DB_KEY_BACKEND=file (containers): the same key file core's FileKeyProvider uses for this database.
    if os.environ.get('DB_KEY_BACKEND') == 'file':
        key_dir = os.environ.get('DB_KEY_DIR')
        if not key_dir:
            raise ValueError('DB_KEY_DIR is required when DB_KEY_BACKEND=file')
        return SQLiteVault(settings.database_path, FileKeyStore(key_dir, account))
    return SQLiteVault(settings.database_path, OSKeyring(settings.keyring_service, account))
