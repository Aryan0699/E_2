"""Real initialization checks. No fabricated prompts, entity data, or model scores.

Creates the configured runtime encrypted database and OS credential if available.
"""
import json
import sqlite3
import sys
from input_guardrails.bootstrap import open_vault
from input_guardrails.config.settings import Settings
from input_guardrails.core.exceptions import GuardrailError


def main() -> int:
    settings = Settings.from_env()
    try:
        vault = open_vault(settings)
    except GuardrailError as exc:
        print(json.dumps({'initialization': 'FAILED', 'reason_code': exc.code,
                          'schema_permissions_and_sqlite_rejection': 'NOT_RUN'}))
        return 1
    try:
        report = vault.diagnostics()
        report['expected_tables'] = report['tables'] == [
            'personal_placeholders', 'session_placeholder_counters',
            'tool_resolutions', 'web3_placeholders',
        ]
        report['keyring_roundtrip'] = 'PASSED'
        report['lookup_schema'] = 'session_scoped_direct'
        connection = sqlite3.connect(f'file:{settings.database_path}?mode=ro', uri=True)
        try:
            try:
                connection.execute('SELECT name FROM sqlite_master').fetchall()
                report['ordinary_sqlite_rejected'] = False
            except sqlite3.DatabaseError:
                report['ordinary_sqlite_rejected'] = True
        finally:
            connection.close()
        # POSIX mode bits are meaningless on Windows (os.stat always reports 0o666/0o777 and
        # chmod cannot tighten them); access there is governed by the user-profile ACL instead.
        if sys.platform == 'win32':
            modes_ok = True
            report['mode_check'] = 'SKIPPED_ON_WINDOWS'
        else:
            modes_ok = report['database_mode'] == '0o600' and report['directory_mode'] == '0o700'
        passed = (report['expected_tables'] and report['schema_version'] == 5
                  and report['ordinary_sqlite_rejected']
                  and report['cipher_integrity_errors'] == 0
                  and modes_ok)
        report['result'] = 'PASSED' if passed else 'FAILED'
        print(json.dumps(report, indent=2))
        return 0 if passed else 1
    finally:
        vault.close()

if __name__ == '__main__':
    raise SystemExit(main())
