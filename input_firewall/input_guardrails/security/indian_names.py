"""Packaged first-name lookup for the Stage 3 person detector."""
import csv
import re
from functools import lru_cache
from importlib.resources import files


NAME_WORD_RE = re.compile(r'(?<!\w)[^\W\d_]+(?!\w)', re.UNICODE)


@lru_cache(maxsize=1)
def indian_first_names() -> frozenset[str]:
    """Load both lists once; prompt scans use casefolded set membership."""
    resources = files('input_guardrails.security')
    with resources.joinpath('indian_names_740_distinct.csv').open('r', encoding='utf-8-sig', newline='') as source:
        reader = csv.DictReader(source)
        if reader.fieldnames != ['first_name']:
            raise ValueError('Invalid first-name CSV header')
        names = {row['first_name'].strip().casefold() for row in reader}
    with resources.joinpath('Indian_Names_lowercase.txt').open('r', encoding='utf-8-sig') as source:
        names.update(line.strip().casefold() for line in source)
    if not names or any(not name.isalpha() for name in names):
        raise ValueError('Invalid first-name list')
    return frozenset(names)
