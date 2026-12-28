use ethereum_agent_contracts::analyze;
use serde_json::Value;
use std::io;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let workspaces: Vec<Value> = serde_json::from_reader(io::stdin().lock())?;
    assert!(!workspaces.is_empty());
    for input in workspaces {
        let report = analyze(&input.to_string())?;
        if input["root"] == "MobileCustom.sol" {
            let findings = report["findings"].as_array().expect("findings missing");
            assert!(findings.iter().any(|finding| finding["id"] == "unspecific-solidity-pragma"));
        }
        eprintln!("Analyzed {}", input["root"]);
    }
    assert!(analyze("{\"root\":\"missing.sol\",\"files\":{}}").is_err());
    Ok(())
}
