"""Hidden numbers: never in a prompt, bound only for tools, unbound in anything an LLM reads back."""
from solidity_rag.bindings import Bindings
from solidity_rag.contract_job import build_prompt

RAW = [{"token": "<Placeholder_Number7>", "identifier": "PH_NUMBER_7", "value": "4"},
       {"token": "<Placeholder_Number2>", "identifier": "PH_NUMBER_2", "value": "2.5"}]
SECRET_JOB = {
    "request_text": "A DAO with <Placeholder_Number7>% quorum and a <Placeholder_Number2>% fee",
    "extracted": {"requirements": [{"id": "R1", "text": "quorum <Placeholder_Number7>%", "quote": "quorum"}]},
    "bindings": RAW,
}


def test_prompt_has_tokens_and_identifiers_never_values():
    prompt = build_prompt(SECRET_JOB, [])[0]["content"]
    assert "PH_NUMBER_7" in prompt and "<Placeholder_Number7>" in prompt
    assert "HIDDEN VALUES" in prompt
    table = Bindings(RAW).prompt_table()
    assert "4" not in table.replace("PH_NUMBER_7", "") .replace("PH_NUMBER_2", "") .replace("<Placeholder_Number7>", "").replace("<Placeholder_Number2>", "")
    assert "2.5" not in prompt


def test_bind_unbind_roundtrip_and_clean():
    b = Bindings(RAW)
    src = "uint256 q = PH_NUMBER_7; uint256 fee = PH_NUMBER_2 * 100; // PH_NUMBER_70 untouched"
    bound = b.bind(src)
    assert "(4/*PH_NUMBER_7*/)" in bound and "(2.5/*PH_NUMBER_2*/) * 100" in bound and "PH_NUMBER_70" in bound
    err = f"Error at line 1: {bound}"
    assert b.unbind(err) == f"Error at line 1: {src}"
    assert "(4)" in b.bind_clean(src) and "/*" not in b.bind_clean(src).split("//")[0]


def test_malformed_bindings_are_dropped():
    b = Bindings([{"token": "<X1>", "identifier": "PH_X_1", "value": "1); selfdestruct(x"},
                  {"token": "<X2>", "identifier": "evil();", "value": "1"}, "junk"])
    assert not b


def test_fixture_args_bound():
    assert Bindings(RAW).bind_args(["PH_NUMBER_7", {"x": " PH_NUMBER_2 "}, 3]) == ["4", {"x": "2.5"}, 3]
