"""Shape-tolerant recovery-phrase detection.

All matching runs on a private, folded scan copy of the text (lower-case, accents removed, common
Cyrillic/Greek look-alikes mapped to Latin, `word1:`-style labels removed). The user's prompt and the
sanitized output are never changed by this module.

A "run" is a sequence of consecutive tokens that are BIP-39 words (or the unique 4-letter prefix of one).
Separators between tokens are irrelevant: spaces, commas, quotes, brackets, pipes, slashes, dots, digits.
"""
import re
import unicodedata
from itertools import combinations

from input_guardrails.security.secret_patterns import RECOVERY

_CONFUSABLE_SRC = ('аеорсхуіјѕһԁɡкмтн'
                   'αοερντικυχμβγ')
_CONFUSABLE_DST = ('aeopcxyijshdgkmth'
                   'aoepvtikuxmbg')
_CONFUSABLES = {ord(s): d for s, d in zip(_CONFUSABLE_SRC, _CONFUSABLE_DST)}
_LABEL = re.compile(r'\b(?:word|w)\s*#?\s*\d{1,2}\b')
_TOKEN = re.compile(r'[a-z]+')
LENGTHS = (12, 15, 18, 21, 24)
RUN_BLOCK = 12            # consecutive words that are always blocked
PARTIAL = 6               # words near a recovery keyword
MAX_CHECK_RUN = 60        # longer runs are blocked without a checksum search


def fold(text: str) -> str:
    text = unicodedata.normalize('NFKD', text)
    text = ''.join(c for c in text if not unicodedata.combining(c))
    text = text.lower().translate(_CONFUSABLES)
    return _LABEL.sub(' ', text)


class SeedScanner:
    def __init__(self, wordlist, checksum):
        self.words = frozenset(wordlist)
        self._check = checksum
        prefixes: dict[str, list[str]] = {}
        for w in self.words:
            prefixes.setdefault(w[:4], []).append(w)
        # 4-letter prefixes are unique across BIP-39; a token equal to a prefix of exactly one longer word counts.
        self.prefix = {p: ws[0] for p, ws in prefixes.items() if len(ws) == 1 and ws[0] != p}

    # ------------------------------------------------------------------ tokens
    def _resolve(self, token: str) -> str | None:
        if token in self.words:
            return token
        if len(token) == 4:
            return self.prefix.get(token)
        return None

    def _stream(self, text: str):
        folded = fold(text)
        matches = list(_TOKEN.finditer(folded))
        return folded, matches, [self._resolve(m.group()) for m in matches]

    @staticmethod
    def _runs(resolved):
        run: list[str] = []
        for w in resolved:
            if w is None:
                if run:
                    yield run
                run = []
            else:
                run.append(w)
        if run:
            yield run

    def count(self, text: str) -> int:
        return sum(w is not None for w in self._stream(text)[2])

    def longest_run(self, text: str) -> int:
        return max((len(run) for run in self._runs(self._stream(text)[2])), default=0)

    def _valid(self, words) -> bool:
        return self._check(' '.join(words))

    def valid_phrase(self, text: str) -> bool:
        """Require a checksum-valid phrase when scanning a speculative decoding."""
        for run in self._runs(self._stream(text)[2]):
            for length in LENGTHS:
                for start in range(len(run) - length + 1):
                    if self._valid(run[start:start + length]):
                        return True
        return False

    # ------------------------------------------------------------------ single view
    def analyze(self, text: str, partial: int = PARTIAL, context_tokens: int = 12) -> str | None:
        folded, matches, resolved = self._stream(text)
        for run in self._runs(resolved):
            n = len(run)
            if n < RUN_BLOCK:
                continue
            if n <= MAX_CHECK_RUN:
                for length in LENGTHS:
                    for s in range(0, n - length + 1):
                        if self._valid(run[s:s + length]):
                            return 'VALID_BIP39'
            return 'SEED_WORD_RUN'
        for indicator in RECOVERY.finditer(folded):
            before = [i for i, m in enumerate(matches) if m.end() <= indicator.start()][-context_tokens:]
            after = [i for i, m in enumerate(matches) if m.start() >= indicator.end()][:context_tokens]
            for context in (before, after):
                streak = 0
                for i in context:
                    streak = streak + 1 if resolved[i] is not None else 0
                    if streak >= partial:
                        return 'CONTEXTUAL_RECOVERY_PHRASE'
        return None

    # ------------------------------------------------------------------ across turns
    def _turn(self, text: str) -> dict:
        folded, matches, resolved = self._stream(text)
        runs = list(self._runs(resolved))
        return {
            'clusters': [r for r in runs if len(r) >= 3],
            'keyword': bool(RECOVERY.search(folded)),
            'max_run': max((len(r) for r in runs), default=0),
            'ratio': (sum(w is not None for w in resolved) / len(resolved)) if resolved else 0.0,
            'tokens': len(resolved),
        }

    def cross_turn(self, turns: list[str], partial: int = PARTIAL) -> str | None:
        """turns: oldest..newest (the newest is the one being scanned)."""
        if len(turns) < 2:
            return None
        info = [self._turn(t) for t in turns]
        last = len(turns) - 1
        for i in range(len(turns)):
            for j in range(len(turns)):
                if i == j or last not in (i, j):
                    continue
                if (info[i]['keyword'] and info[j]['max_run'] >= partial
                        and info[j]['ratio'] >= 0.9 and info[j]['tokens'] >= partial):
                    return 'CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE'
        flat = [(w, t) for t, item in enumerate(info) for cluster in item['clusters'] for w in cluster]
        budget = 4000
        for length in LENGTHS:
            for drop in (0, 1, 2):
                n = length + drop
                for s in range(0, len(flat) - n + 1):
                    window = flat[s:s + n]
                    turns_in = {t for _, t in window}
                    if last not in turns_in or len(turns_in) < 2:
                        continue
                    if drop == 0:
                        budget -= 1
                        if self._valid([w for w, _ in window]):
                            return 'CROSS_TURN_VALID_BIP39'
                    else:
                        for skip in combinations(range(n), drop):
                            budget -= 1
                            if budget < 0:
                                return None
                            if self._valid([w for k, (w, _) in enumerate(window) if k not in skip]):
                                return 'CROSS_TURN_VALID_BIP39'
                    if budget < 0:
                        return None
        return None
