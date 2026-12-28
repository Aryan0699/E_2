use aderyn_core::{
    ast::{Node, SourceUnit},
    context::{
        graph::{LegacyWorkspaceCallGraph, Transpose, WorkspaceCallGraphs},
        router::Router,
        workspace::WorkspaceContext,
    },
    detect::detector::{IssueSeverity, get_all_issue_detectors},
};
use jni::{
    JNIEnv,
    objects::{JObject, JString},
    sys::jstring,
};
use serde_json::{Value, json};
use std::{panic::{AssertUnwindSafe, catch_unwind}, ptr};

/// Interpret compiler output directly, keeping imported files available for semantic queries.
pub fn analyze(input: &str) -> Result<Value, String> {
    let request: Value = serde_json::from_str(input).map_err(|_| "invalid AST input")?;
    let root = request["root"].as_str().ok_or("missing root")?;
    let files = request["files"].as_object().ok_or("missing sources")?;
    if !files.contains_key(root) {
        return Err("missing contract AST".into());
    }

    let mut context = WorkspaceContext::default();
    context.evm_version = "osaka".parse().map_err(|_| "unsupported EVM version")?;
    for (path, file) in files {
        let mut unit: SourceUnit =
            serde_json::from_value(file["ast"].clone()).map_err(|_| "unsupported AST")?;
        unit.absolute_path = Some(path.clone());
        unit.source = Some(file["source"].as_str().ok_or("missing source")?.into());
        unit.accept(&mut context).map_err(|_| "AST visit failed")?;
        context.src_filepaths.push(path.clone());
    }
    let inward = LegacyWorkspaceCallGraph::from_context(&context)
        .map_err(|_| "call graph failed")?;
    context.outward_callgraph = Some(LegacyWorkspaceCallGraph {
        raw_callgraph: inward.raw_callgraph.reverse(),
    });
    context.inward_callgraph = Some(inward);
    context.router = Some(Router::build(&context));
    context.callgraphs = Some(WorkspaceCallGraphs::build(&context));

    let mut findings = Vec::new();
    for mut detector in get_all_issue_detectors() {
        if !detector.detect(&context).map_err(|_| "detector failed")? {
            continue;
        }
        let severity = match detector.severity() {
            IssueSeverity::High => "high",
            IssueSeverity::Low => "low",
        };
        for ((path, line, location), _) in detector.instances() {
            if path == root {
                findings.push(json!({
                    "id": detector.name(), "title": detector.title(),
                    "severity": severity, "line": line, "location": location
                }));
            }
        }
    }
    Ok(json!({ "analyzer": "aderyn_core 0.6.8", "findings": findings }))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ethereumagent_agent_testclient_AderynBridge_analyzeNative(
    mut env: JNIEnv, _object: JObject, input: JString,
) -> jstring {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<Value, String> {
        let input: String = env.get_string(&input).map_err(|_| "invalid JNI input")?.into();
        analyze(&input)
    }));
    let output = match result {
        Ok(Ok(report)) => report,
        Ok(Err(error)) => json!({ "error": error }),
        Err(_) => json!({ "error": "Analyzer failed." }),
    };
    env.new_string(output.to_string()).map_or(ptr::null_mut(), |value| value.into_raw())
}
