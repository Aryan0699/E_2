"""Composition helpers for implemented adapters, not a complete processing API."""
import hashlib
import os
from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
from input_guardrails.adapters.key_store.file_key_store import FileKeyStore
from input_guardrails.adapters.key_store.os_keyring import OSKeyring
from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
from input_guardrails.config.settings import Settings
from input_guardrails.stages.stage3_entity_replacement import EntityReplacementStage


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


def create_entity_stage(settings: Settings) -> tuple[EntityReplacementStage, SQLiteVault]:
    detector = PresidioDetector(settings)
    vault = open_vault(settings)
    return EntityReplacementStage(settings, detector, vault), vault
