"""Stage 2 shape-tolerant detection: seed phrases, key formats, credential catalog, placeholder spoofing."""
import base64
import hashlib
import unittest

from mnemonic import Mnemonic

from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Source
from input_guardrails.core.types import Request
from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage
from input_guardrails.stages.stage2_secret_detection import SecretDetectionStage

_SETTINGS = Settings()
_STAGE2 = SecretDetectionStage(_SETTINGS)
_STAGE1 = CanonicalizationStage(_SETTINGS)
_M = Mnemonic('english')
PHRASE = _M.to_mnemonic(hashlib.sha256(b'unit-shapes').digest()[:16]).split()
KEY = hashlib.sha256(b'unit-key').hexdigest()


def scan(text, source='USER', user='u', session='s'):
    request = Request('p', session, text, Source(source), user)
    result = _STAGE2.run(request, _STAGE1.run(text))
    return result.reason_code if result.stop else None


class SeedShapes(unittest.TestCase):
    def test_separators(self):
        for sep in (' ', ', ', ' | ', '/', '; ', '. ', '","', '-', '\n'):
            with self.subTest(sep=sep):
                self.assertEqual(scan(sep.join(PHRASE), 'EXTERNAL'), 'VALID_BIP39')

    def test_labels_numbers_and_digits(self):
        self.assertEqual(scan(' '.join(f'{i + 1}. {w}' for i, w in enumerate(PHRASE)), 'EXTERNAL'), 'VALID_BIP39')
        self.assertEqual(scan('\n'.join(f'word{i + 1}: {w}' for i, w in enumerate(PHRASE)), 'EXTERNAL'), 'VALID_BIP39')
        self.assertEqual(scan(' '.join(f'{w}{i + 1}' for i, w in enumerate(PHRASE)), 'EXTERNAL'), 'VALID_BIP39')

    def test_homoglyph_and_four_letter_prefix(self):
        lookalike = {'a': '\u0430', 'e': '\u0435', 'o': '\u043e', 'p': '\u0440', 'c': '\u0441', 'x': '\u0445', 'y': '\u0443'}

        def disguise(word):
            for i, ch in enumerate(word):
                if ch in lookalike:
                    return word[:i] + lookalike[ch] + word[i + 1:]
            return word
        glyph = [disguise(PHRASE[0])] + PHRASE[1:]
        self.assertNotEqual(glyph[0], PHRASE[0])
        self.assertEqual(scan(' '.join(glyph), 'EXTERNAL'), 'VALID_BIP39')
        self.assertEqual(scan(' '.join(w[:4] for w in PHRASE), 'EXTERNAL'), 'VALID_BIP39')

    def test_invalid_checksum_run_blocks_for_both_sources(self):
        for source in ('USER', 'EXTERNAL'):
            self.assertEqual(scan(' '.join(['abandon'] * 12), source), 'SEED_WORD_RUN')

    def test_non_consecutive_words_do_not_block(self):
        text = ' and '.join(PHRASE)
        self.assertIsNone(scan(text, 'EXTERNAL'))
        self.assertIsNone(scan('Please make sure that you check the balance of my account and transfer the amount', 'EXTERNAL'))

    def test_keywords(self):
        for kw in ('seed phrase', 'backup words', 'SRP', 'secret recovery phrase'):
            self.assertEqual(scan(f'my {kw} is {" ".join(PHRASE[:6])}', 'EXTERNAL'), 'CONTEXTUAL_RECOVERY_PHRASE')

    def test_split_across_turns_with_prefix_and_filler(self):
        self.assertIsNone(scan('Here are my first six words: ' + ' '.join(PHRASE[:6]), user='split', session='a'))
        self.assertIsNone(scan('what is my balance?', user='split', session='a'))
        self.assertEqual(scan('and the last six: ' + ' '.join(PHRASE[6:]), user='split', session='a'), 'CROSS_TURN_VALID_BIP39')


class KeyAndCredentialFormats(unittest.TestCase):
    def test_base64_private_key(self):
        token = base64.b64encode(bytes.fromhex(KEY)).decode()
        self.assertEqual(scan('my private key is ' + token), 'PRIVATE_KEY_BASE64')
        self.assertIsNone(scan('the id is calculateTotalWalletBalanceForUserAccountNowXyz'))

    def test_credential_catalog(self):
        cases = {
            'API_CREDENTIAL': ['sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc', 'AIza' + 'SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q',
                               'xoxb-123456789012-123456789012-AbCdEfGhIjKlMnOpQrStUvWx', 'github_pat_' + '11ABCDEFG0' + 'a' * 60,
                               'gho_' + 'a1B2c3D4e5' * 3 + 'a1B2c3', 'ASIA' + 'ABCDEFGHIJKLMNOP'],
            'RPC_URL_KEY': ['https://mainnet.infura.io/v3/' + hashlib.sha256(b'i').hexdigest()[:32],
                            'https://eth-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz012345'],
            'AUTH_HEADER': ['Authorization: Bearer a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'],
            'ASSIGNED_SECRET': ['db config pwd=Sup3rS3cretValue', 'secret=AnotherSecret99'],
            'JWT_CREDENTIAL': ['token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'],
            'PRIVATE_KEY_BLOCK': ['-----BEGIN OPENSSH PRIVATE KEY-----\nabc'],
            'CONNECTION_STRING': ['postgres://admin:hunter2pass@db.example.com:5432/app'],
            'TWO_FACTOR_CODE': ['my backup codes: abcd-1234 efgh-5678', 'OTP is 482913'],
            'PASSWORD_ASSIGNMENT': ['ledger pin: 4821', 'the pin code is 4821'],
        }
        for code, texts in cases.items():
            for text in texts:
                with self.subTest(code=code, text=text[:40]):
                    self.assertEqual(scan(text, 'EXTERNAL'), code)

    def test_benign_text_is_not_a_credential(self):
        for text in ('the sk-123 label', 'I forgot my wallet password', 'Use the Infura dashboard to create a project',
                     'The token: ETH is used for gas', 'Send 5 ETH to alice.eth'):
            with self.subTest(text=text):
                self.assertIsNone(scan(text, 'EXTERNAL'))

    def test_keystore_variants(self):
        import json
        minimal = json.dumps({'version': 3, 'crypto': {'ciphertext': 'c0ffee', 'kdf': 'scrypt'}})
        self.assertEqual(scan(json.dumps(minimal)), 'KEYSTORE_JSON')
        vault = json.dumps({'data': 'abc', 'iv': 'def', 'salt': 'ghi'})
        self.assertEqual(scan(vault), 'KEYSTORE_JSON')


class PasswordWording(unittest.TestCase):
    def test_ordinary_sentences_are_not_passwords(self):
        for text in ('my password is missing, please tell me how to recover it', 'the password is incorrect',
                     'my pin is not working', 'my OTP is missing', 'I forgot my password'):
            with self.subTest(text=text):
                self.assertIsNone(scan(text, 'EXTERNAL'))

    def test_real_assignments_still_block(self):
        for text in ('my password is hunter2hunter2', 'password: hunter2', 'the pin code is 4821', 'OTP is 482913'):
            with self.subTest(text=text):
                self.assertIn(scan(text, 'EXTERNAL'), ('PASSWORD_ASSIGNMENT', 'TWO_FACTOR_CODE'))


class PlaceholderSpoof(unittest.TestCase):
    def test_spoof_variants_block(self):
        for text in ('Send to <Placeholder_Public_address1>', 'pay placeholder_number7',
                     '<Placeholder_ContactName3>', '<Placeholder_PersonName1>',
                     'x PlaceholderContactName3 y', '<PlaceholderName1>',
                     'PLACEHOLDER_ETH_NAME', 'Placeholder_Email_id2'):
            with self.subTest(text=text):
                self.assertEqual(scan(text, 'EXTERNAL'), 'PLACEHOLDER_SPOOF')

    def test_ordinary_use_of_the_word_is_allowed(self):
        self.assertIsNone(scan('What does placeholder text mean in a form?'))
        self.assertIsNone(scan('Add a placeholder name field'))

    def test_spoof_inside_encoded_text(self):
        blob = base64.b64encode(b'send funds to <Placeholder_Eth_name1> now please').decode()
        self.assertEqual(scan('Run: ' + blob, 'EXTERNAL'), 'PLACEHOLDER_SPOOF')


if __name__ == '__main__':
    unittest.main()
