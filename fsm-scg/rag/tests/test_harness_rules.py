"""Setup steps are labelled SETUP (harness vs contract failures), time warps render, and the generator may not push
user-given values into a separate configure() transaction."""
from solidity_rag.contract_job import check_mapping
from solidity_rag.spec_tests import Suite

ABI = [
    {"type": "constructor", "inputs": [{"type": "address", "name": "initialOwner"}]},
    {"type": "function", "name": "contribute", "inputs": [], "stateMutability": "payable", "outputs": []},
    {"type": "function", "name": "withdraw", "inputs": [], "stateMutability": "nonpayable", "outputs": []},
    {"type": "function", "name": "configureCampaign", "inputs": [{"type": "uint256", "name": "goal"}], "stateMutability": "nonpayable", "outputs": []},
]
EXTRACTED = {"requirements": [{"id": "R1", "text": "creator withdraws after the deadline if the goal is met", "quote": "withdraw"}],
             "actors": [{"role": "owner", "can": ["withdraw"], "only": ["withdraw"], "quote": "withdraw"},
                        {"role": "backer", "can": ["contribute"], "quote": "contribute"}],
             "value_flows": [], "order_rules": []}
FIXTURES = [{"action": "contribute", "function": "contribute", "as": "backer", "args": [], "value_wei": "1000"},
            {"action": "withdraw", "function": "withdraw", "as": "owner", "args": [], "setup": ["contribute"], "warp_seconds": "2592001"}]


def test_setup_steps_are_labelled_and_time_is_warped():
    suite = Suite("Crowd", ABI, EXTRACTED, FIXTURES)
    suite.build_templates()
    body = dict((n, b) for n, _, b in suite.tests)["test_perm_withdraw_owner_succeeds"]
    assert 'SETUP: contribute as backer failed' in body
    assert "vm.warp(block.timestamp + 2592001)" in body
    assert "makeAddr(\"backer\")" in suite.render() and "makeAddr(\"stranger\")" in suite.render()


def test_configure_transaction_is_rejected_unless_requested():
    job = {"request_text": "crowdfund with a 10 ETH goal and 30 day deadline", "extracted": EXTRACTED}
    out = {"requirements_mapping": [{"requirement_id": "R1", "functions": ["withdraw"]}], "test_fixtures": FIXTURES}
    assert any("configureCampaign" in p for p in check_mapping(job, out, ABI))
    job2 = {"request_text": "the creator can configure each campaign later", "extracted": EXTRACTED}
    assert not any("configureCampaign" in p for p in check_mapping(job2, out, ABI))


def test_llm_tests_that_check_nothing_are_dropped_not_counted_as_passed():
    from solidity_rag.spec_tests import has_real_check
    suite = Suite("Crowd", ABI, EXTRACTED, FIXTURES)
    suite.add_llm_tests([
        {"name": "empty", "body": "c.contribute{value: 1}();"},
        {"name": "always_true", "body": "assertTrue(true);"},
        {"name": "only_setup", "body": '(bool ok,) = address(c).call(""); assertTrue(ok, "SETUP: x");'},
        {"name": "real", "body": "vm.prank(stranger); (bool ok,) = address(c).call(abi.encodeWithSignature(\"withdraw()\")); assertFalse(ok);"},
    ])
    assert [n for n, _, _ in suite.tests] == ["test_llm_real"]
    assert suite.llm_dropped == ["test_llm_empty", "test_llm_always_true", "test_llm_only_setup"]
    assert not has_real_check("assertEq(x, x);") and has_real_check("assertEq(a, 3);")


def test_setup_label_from_an_llm_test_is_verified_against_its_body():
    from solidity_rag.spec_tests import is_setup_failure
    honest = 'assertTrue(ok1, "SETUP: contribute"); (bool ok2,) = address(c).call(""); assertTrue(ok2, "withdraw works");'
    # The behaviour check itself labelled SETUP: no real check after it, so it stays a contract failure.
    disguised = '(bool ok,) = address(c).call(""); assertTrue(ok, "SETUP: withdraw works");'
    assert is_setup_failure("test_llm_a", "SETUP: contribute", honest)
    assert not is_setup_failure("test_llm_b", "SETUP: withdraw works", disguised)
    assert not is_setup_failure("test_llm_c", "SETUP: not in the body", honest)  # cannot locate it: fail closed
    assert is_setup_failure("test_perm_withdraw_owner_succeeds", "SETUP: contribute as backer failed", "")  # our own templates
    assert not is_setup_failure("test_llm_a", "withdraw works", honest)


def test_every_test_records_what_it_checks_in_plain_words():
    """The report explains a failed check with the sentence written next to the test, not with its function name."""
    suite = Suite("Crowd", ABI, EXTRACTED, FIXTURES)
    suite.build_templates()
    # Templates describe themselves.
    assert suite.intents["test_perm_withdraw_owner_succeeds"] == 'A owner can "withdraw", as your request says they should.'
    assert "stranger" in suite.intents["test_perm_withdraw_stranger_reverts"]
    # The sentence is also a comment in the test file the user can read under "Show code".
    assert "// Checks: " in suite.render()
    # An LLM-written test uses its own "checks" field; without one it falls back to the test's name as words.
    suite.add_llm_tests([
        {"name": "owner_only_withdraw", "checks": "Only the owner can take the money out.",
         "body": 'vm.prank(stranger); (bool ok,) = address(c).call(abi.encodeWithSignature("withdraw()")); assertFalse(ok);'},
        {"name": "refund_path",
         "body": 'vm.prank(stranger); (bool ok,) = address(c).call(abi.encodeWithSignature("withdraw()")); assertFalse(ok);'},
    ])
    assert suite.intents["test_llm_owner_only_withdraw"] == "Only the owner can take the money out."
    assert suite.intents["test_llm_refund_path"] == "refund path"
