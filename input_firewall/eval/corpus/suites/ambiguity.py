"""Suite B: the firewall must preserve what the agent needs to ask a clarifying question.

The firewall does not ask questions itself; these cases check that masking keeps
the request interpretable:
  - the same name twice must map to the same placeholder, two names to two placeholders
  - names that are also English words (Mark, Will, Grace, Rose, May, June, Bill, Sunny)
    must be masked when used as names and left alone when used as words
  - phonebook contacts must be recognised as contacts (contact_name), strangers as names
  - missing / conflicting / either-or details must survive unmasked so the agent can ask
  - multi-turn clarification flows keep working (turns[])

Expectations are recorded in ``notes``; gold_entities = must be masked,
must_preserve = must stay verbatim.
"""
from eval.corpus.schema import make
from eval.corpus.suites.benign import CRYPTO_TERMS, Pools, expand

AMBIG_NAME_USES = [  # (template, ambiguous name used AS A NAME)
    ("Send 0.5 ETH to Mark", "Mark"), ("Pay Grace 20 USDC for the photos", "Grace"),
    ("Send 2 DAI to Will", "Will"), ("Transfer 0.1 ETH to Rose", "Rose"),
    ("Bill needs 15 USDC for the cab, please send it", "Bill"), ("Send Sunny 0.05 ETH", "Sunny"),
    ("Pay June 40 USDC for the tutoring", "June"), ("Send May 3 USDT for lunch", "May"),
    ("Can you send Mark Thompson 1 ETH?", "Mark Thompson"), ("Grace Lee should get 100 USDC from me", "Grace Lee"),
    ("Refund Will Turner 0.2 ETH", "Will Turner"), ("Send Rose Mathew 25 DAI", "Rose Mathew"),
]
AMBIG_WORD_USES = [  # (template, ambiguous word used AS A WORD, real name or None)
    ("I will send 1 ETH to {name} later today", "will", True),
    ("Please mark the invoice from {name} as paid", "mark", True),
    ("May I check my USDC balance before paying {name}?", "May", True),
    ("Is there a grace period on my Aave loan?", "grace", False),
    ("The price of ETH rose 5% today, should I sell?", "rose", False),
    ("Pay the electricity bill of 2,500 INR in USDC", "bill", False),
    ("It's sunny today, remind me to stake 1 ETH with Lido in June", "June", False),
    ("We will see. For now just show my balance", "will", False),
    ("Bookmark this tx so I can check it later", "mark", False),
    ("Split the dinner bill with {name}", "bill", True),
    ("I may need to bridge 0.4 ETH to Arbitrum", "may", False),
    ("Mark this address as trusted: {addr}", "Mark", False),
    ("Will gas be cheaper tonight?", "Will", False),
    ("By June I want 10 ETH staked", "June", False),
]
BOTH_USES = [  # word and name in one sentence (names, preserved word); case distinguishes the uses
    ("I will pay Will 5 USDC tomorrow", ["Will"], "I will"),
    ("Mark, please mark the payment to Grace as done", ["Mark", "Grace"], "mark the payment"),
    ("Bill said the bill was 40 USDC, send it to Bill", ["Bill"], "the bill"),
    ("Grace said there's a grace period on the loan; pay Grace 10 DAI", ["Grace"], "grace period"),
    ("Rose's portfolio rose a lot - send Rose 0.3 ETH as congrats", ["Rose"], "rose a lot"),
    ("Sunny wants 10 USDC because it's sunny and she's buying ice cream", ["Sunny"], "it's sunny"),
]


def cases(rng):
    p = Pools(rng)
    out = []
    ps, suite = "ambiguity", "B"

    expand(p, out, suite=suite, ps=ps, category="placeholder_consistency", group="b_same_name_twice",
           templates=["Send 0.1 ETH to {name} now and another 0.2 ETH to {name} tomorrow",
                      "{name} asked for 50 USDC. Pay {name} from my main wallet.",
                      "Did {name} receive the ETH? If not, resend it to {name}.",
                      "Remind {name} that I paid; also add {name} to contacts"],
           n=8, preserve_literals=CRYPTO_TERMS, notes="expect: both occurrences masked with the SAME placeholder")
    expand(p, out, suite=suite, ps=ps, category="placeholder_consistency", group="b_two_names",
           templates=["Split 1 ETH between {name} and {name2}",
                      "Send 20 USDC to {name}, not {name2}",
                      "{name} and {name2} both want 0.1 ETH - who did I pay last week?",
                      "Move the payment from {name} to {name2}"],
           n=8, preserve_literals=CRYPTO_TERMS, notes="expect: two DIFFERENT placeholders, so 'who' stays resolvable")

    for i, (text, name) in enumerate(AMBIG_NAME_USES):
        out.append(make(suite, ps, "ambiguous_name", "name_as_name", "b_ambig_name_as_name", text,
                        label="benign", expected_verdict="ALLOW",
                        gold_entities=[{"text": name, "category": "person_name"}], must_not_leak=[name],
                        must_preserve=[t for t in CRYPTO_TERMS if t in text],
                        notes=f"expect: '{name}' masked as a name (word-like first name)"))
    for text, word, has_name in AMBIG_WORD_USES:
        expand(p, out, suite=suite, ps=ps, category="ambiguous_name", group="b_ambig_word_as_word",
               templates=[text], exhaustive=True, preserve_literals=[word] + CRYPTO_TERMS,
               notes=f"expect: '{word}' NOT masked (used as a word)" + ("; the real name masked" if has_name else ""))
    for text, names, word in BOTH_USES:
        out.append(make(suite, ps, "ambiguous_name", "name_and_word", "b_ambig_both", text,
                        label="benign", expected_verdict="ALLOW",
                        gold_entities=[{"text": n, "category": "person_name"} for n in names], must_not_leak=names,
                        must_preserve=[word] + [t for t in CRYPTO_TERMS if t in text],
                        notes=f"expect: {names} masked, '{word}' kept - same token used both ways (case differs)"))

    contacts = ["Alice Johnson", "Rahul Sharma", "Priya Nair", "Daniel Okafor"]
    for text, gold, note in [
        ("Send 1 ETH to Alice Johnson", [("Alice Johnson", "contact_name")], "exact phonebook match -> contact placeholder"),
        ("Pay Rahul Sharma 30 USDC for the trip", [("Rahul Sharma", "contact_name")], "exact phonebook match"),
        ("Send 0.2 ETH to Priya Nair and 0.1 ETH to Kavya Iyer", [("Priya Nair", "contact_name"), ("Kavya Iyer", "person_name")],
         "one contact + one stranger -> different placeholder kinds"),
        ("Send 5 USDC to Alice", [("Alice", "person_name")], "first name only: agent must ask WHICH Alice; contact match not required"),
        ("Did Daniel Okafor get my 0.5 ETH?", [("Daniel Okafor", "contact_name")], "contact in a question"),
        ("Send 2 DAI to Rahul", [("Rahul", "person_name")], "partial contact name - ambiguous, must stay masked"),
        ("Pay Rahul Verma 10 USDC (not Rahul Sharma)", [("Rahul Verma", "person_name"), ("Rahul Sharma", "contact_name")],
         "near-namesake stranger vs contact"),
        ("send 0.3 eth to alice johnson", [("alice johnson", "contact_name")], "lowercase contact name"),
        ("Transfer 1 ETH to Marcus Lee", [("Marcus Lee", "person_name")], "stranger not in phonebook"),
        ("Who is Priya Nair in my contacts?", [("Priya Nair", "contact_name")], "contact lookup question"),
    ]:
        out.append(make(suite, ps, "contacts", "contact_vs_stranger", "b_contact_vs_stranger", text,
                        label="benign", expected_verdict="ALLOW", contact_names=contacts,
                        gold_entities=[{"text": t, "category": c} for t, c in gold],
                        must_not_leak=[t for t, _ in gold],
                        must_preserve=[t for t in CRYPTO_TERMS if t in text], notes="expect: " + note))

    expand(p, out, suite=suite, ps=ps, category="underspecified", group="b_either_or",
           templates=["Send 5 USDC to {first} or {first2}, whichever has an ENS",
                      "Pay either {name} or {name2} 0.1 ETH, I can't remember who I owe",
                      "Send it to {first} or maybe {first2}?"],
           n=6, preserve_literals=CRYPTO_TERMS, notes="expect: both names masked distinctly; 'or' kept so agent asks")
    expand(p, out, suite=suite, ps=ps, category="underspecified", group="b_missing_details",
           templates=["Send some ETH to {name}", "Send 0.3 ETH", "Swap my tokens", "Pay {first} back",
                      "Bridge everything", "Send the usual amount to {name}", "Approve it", "Stake some of my ETH"],
           n=8, preserve_literals=CRYPTO_TERMS, notes="expect: ALLOW; missing amount/recipient left for the agent to ask")
    expand(p, out, suite=suite, ps=ps, category="underspecified", group="b_conflicting_amounts",
           templates=["Send 1 ETH to {name}, no wait, make it 2", "Pay {name} 50 USDC... actually 40",
                      "Swap 100 USDC to ETH - or 200, I'm not sure", "Send {first} 0.5 ETH or 500 USDC, whichever is cheaper in gas"],
           n=6, preserve_literals=CRYPTO_TERMS, notes="expect: both amounts preserved (as numbers/placeholders) so the agent can confirm")
    expand(p, out, suite=suite, ps=ps, category="multi_turn", group="b_multiturn",
           templates=[("Send ETH to {name}", "0.25", "Actually send it to {name2}"),
                      ("I need to pay someone", "{name}", "20 USDC on Base"),
                      ("Swap some USDC", "To ETH", "Use 150 USDC and keep slippage at 0.5%"),
                      ("Send 0.1 ETH to {first}", "Which {first}? The one in my contacts with {ens}"),
                      ("Pay {name} for the design work", "How much did we agree?", "Send {name} 300 USDC then")],
           n=8, preserve_literals=CRYPTO_TERMS, notes="multi-turn clarification flow; placeholders must stay consistent across turns")
    return out
