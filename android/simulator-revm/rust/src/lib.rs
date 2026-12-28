use jni::objects::{GlobalRef, JClass, JObject, JString, JValue};
use jni::sys::{jlong, jstring};
use jni::{JNIEnv, JavaVM};
use once_cell::sync::Lazy;
use revm::context::TxEnv;
use revm::context_interface::result::{EVMError, ExecutionResult};
use revm::database::CacheDB;
use revm::database_interface::DBErrorMarker;
use revm::primitives::{hardfork::SpecId, Address, Bytes, B256, U256};
use revm::state::{AccountInfo, Bytecode};
use revm::{Context, DatabaseRef, ExecuteCommitEvm, MainBuilder, MainContext};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::str::FromStr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

// ── Logging helpers (direct NDK liblog via FFI, zero extra crate deps) ─────
#[cfg(target_os = "android")]
mod alog {
    use std::ffi::CString;
    use std::os::raw::{c_char, c_int};

    const ANDROID_LOG_DEBUG: c_int = 3;
    const ANDROID_LOG_INFO: c_int = 4;
    const ANDROID_LOG_WARN: c_int = 5;
    const ANDROID_LOG_ERROR: c_int = 6;

    #[link(name = "log")]
    extern "C" {
        fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }

    pub fn d(tag: &str, msg: &str) { write(ANDROID_LOG_DEBUG, tag, msg); }
    pub fn i(tag: &str, msg: &str) { write(ANDROID_LOG_INFO,  tag, msg); }
    pub fn w(tag: &str, msg: &str) { write(ANDROID_LOG_WARN,  tag, msg); }
    pub fn e(tag: &str, msg: &str) { write(ANDROID_LOG_ERROR, tag, msg); }

    fn write(prio: c_int, tag: &str, msg: &str) {
        let ctag = CString::new(tag).unwrap_or_default();
        let cmsg = CString::new(msg).unwrap_or_default();
        unsafe { __android_log_write(prio, ctag.as_ptr(), cmsg.as_ptr()); }
    }
}

// No-op stubs for non-Android targets (host unit tests)
#[cfg(not(target_os = "android"))]
mod alog {
    pub fn d(_: &str, msg: &str) { eprintln!("[D] {msg}"); }
    pub fn i(_: &str, msg: &str) { eprintln!("[I] {msg}"); }
    pub fn w(_: &str, msg: &str) { eprintln!("[W] {msg}"); }
    pub fn e(_: &str, msg: &str) { eprintln!("[E] {msg}"); }
}

const TAG_RUST: &str = "SIM_REVM_RUST";

static SESSIONS: Lazy<Mutex<HashMap<i64, Arc<Mutex<Session>>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static NEXT_HANDLE: AtomicI64 = AtomicI64::new(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionInput {
    snapshot: SnapshotInput,
    intent: IntentInput,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotInput {
    pinned_block: PinnedBlockInput,
    gas_limit: String,
    beneficiary: String,
    prevrandao: Option<String>,
    priority_fee_per_gas: String,
    accounts: Vec<AccountInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PinnedBlockInput {
    chain_id: u64,
    number: String,
    timestamp: String,
    base_fee_per_gas: String,
    spec: String,
    #[allow(dead_code)]
    hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountInput {
    address: String,
    balance: String,
    nonce: String,
    code: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IntentInput {
    chain_id: u64,
    account: IntentAccount,
    steps: Vec<StepInput>,
    #[allow(dead_code)]
    version: String,
    #[allow(dead_code)]
    request_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IntentAccount {
    address: String,
    #[allow(dead_code)]
    r#type: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepInput {
    to: String,
    value: String,
    gas: Option<String>,
    fees: Option<FeesInput>,
    nonce: Option<String>,
    kind: String,
    data: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FeesInput {
    max_fee_per_gas: String,
    max_priority_fee_per_gas: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeStepFacts {
    index: usize,
    status: &'static str,
    reason_code: Option<&'static str>,
    gas_used: String,
    effective_gas_price: String,
    gas_limit: String,
    max_fee_per_gas: String,
    sender_balance_before: String,
    sender_balance_after: String,
    sender_nonce_before: String,
    sender_nonce_after: String,
    recipient_balance_before: String,
    recipient_balance_after: String,
    duration_ms: u128,
    max_priority_fee_per_gas: Option<String>,
    output: Option<String>,
    logs: Vec<SimulationLog>,
}

#[derive(Debug, Serialize)]
struct SimulationLog {
    address: String,
    topics: Vec<String>,
    data: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeEnvelope<T: Serialize> {
    ok: bool,
    facts: Option<T>,
    error: Option<NativeError>,
}

#[derive(Debug, Serialize)]
struct NativeError {
    code: &'static str,
    message: &'static str,
}

struct Session {
    db: CacheDB<ForkDb>,
    sender: Address,
    steps: Vec<PreparedStep>,
    chain_id: u64,
    spec: SpecId,
    block_number: U256,
    block_timestamp: U256,
    block_gas_limit: u64,
    base_fee: u64,
    beneficiary: Address,
    prevrandao: Option<B256>,
    next_step: usize,
    stopped: bool,
}

struct PreparedStep {
    recipient: Address,
    value: U256,
    gas_limit: u64,
    max_fee_per_gas: u128,
    max_priority_fee_per_gas: u128,
    nonce: Option<u64>,
    data: Bytes,
}

impl Session {
    #[cfg(test)]
    fn new(input: SessionInput) -> Result<Self, &'static str> {
        Self::with_state(input, ForkDb::default())
    }

    fn with_state(input: SessionInput, state: ForkDb) -> Result<Self, &'static str> {
        if input.intent.chain_id != input.snapshot.pinned_block.chain_id {
            alog::e(TAG_RUST, "[DBG-RUST-ERR1] chain_mismatch in Session::new");
            return Err("chain_mismatch");
        }
        let spec = match input.snapshot.pinned_block.spec.as_str() {
            "OSAKA" => SpecId::OSAKA,
            "AMSTERDAM" => SpecId::AMSTERDAM,
            _ => return Err("unsupported_spec"),
        };
        let sender = parse_address(&input.intent.account.address)?;
        let base_fee = parse_u64(&input.snapshot.pinned_block.base_fee_per_gas)?;
        let default_priority = parse_u128(&input.snapshot.priority_fee_per_gas)?;
        let mut db = CacheDB::new(state);
        for account in &input.snapshot.accounts {
            let address = parse_address(&account.address)?;
            let info = AccountInfo {
                balance: parse_u256(&account.balance)?,
                nonce: parse_u64(&account.nonce)?,
                ..Default::default()
            }.with_code(parse_code(&account.code)?);
            if info.is_empty() {
                db.cache.accounts.insert(address, revm::database::DbAccount::new_not_existing());
            } else {
                db.insert_account_info(address, info);
            }
        }
        if !db.cache.accounts.contains_key(&sender) {
            return Err("sender_state_missing");
        }
        let mut steps = Vec::with_capacity(input.intent.steps.len());
        for step in input.intent.steps {
            let (max_fee_per_gas, max_priority_fee_per_gas) = match step.fees {
                Some(fees) => (
                    parse_u128(&fees.max_fee_per_gas)?,
                    parse_u128(&fees.max_priority_fee_per_gas)?,
                ),
                None => (
                    (base_fee as u128)
                        .checked_mul(2)
                        .and_then(|v| v.checked_add(default_priority))
                        .ok_or("fee_overflow")?,
                    default_priority,
                ),
            };
            if max_priority_fee_per_gas > max_fee_per_gas {
                return Err("invalid_fee");
            }
            let data = Bytes::from_str(&step.data).map_err(|_| "invalid_calldata")?;
            if step.kind == "contract_call" && db.db.reader.is_none() && !cfg!(test) {
                return Err("fork_reader_missing");
            }
            steps.push(PreparedStep {
                data,
                recipient: parse_address(&step.to)?,
                value: parse_u256(&step.value)?,
                gas_limit: step
                    .gas
                    .as_deref()
                    .map(parse_u64)
                    .transpose()?
                    .unwrap_or(21_000),
                max_fee_per_gas,
                max_priority_fee_per_gas,
                nonce: step.nonce.as_deref().map(parse_u64).transpose()?,
            });
        }
        Ok(Self {
            db,
            sender,
            steps,
            chain_id: input.intent.chain_id,
            spec,
            block_number: parse_u256(&input.snapshot.pinned_block.number)?,
            block_timestamp: parse_u256(&input.snapshot.pinned_block.timestamp)?,
            block_gas_limit: parse_u64(&input.snapshot.gas_limit)?,
            base_fee,
            beneficiary: parse_address(&input.snapshot.beneficiary)?,
            prevrandao: input
                .snapshot
                .prevrandao
                .as_deref()
                .map(parse_b256)
                .transpose()?,
            next_step: 1,
            stopped: false,
        })
    }

    fn run_step(&mut self, step_index: usize) -> Result<NativeStepFacts, &'static str> {
        alog::d(TAG_RUST, &format!(
            "[DBG-RUST-04] run_step({step_index}) — next_step={} stopped={} steps={}",
            self.next_step, self.stopped, self.steps.len()
        ));
        if self.stopped
            || step_index != self.next_step
            || step_index == 0
            || step_index > self.steps.len()
        {
            alog::e(TAG_RUST, &format!("[DBG-RUST-ERR2] run_step({step_index}) → session_invalid"));
            return Err("session_invalid");
        }
        let started = Instant::now();
        let step = &self.steps[step_index - 1];
        let sender_before = account(&self.db, self.sender)?;
        let recipient_before = account(&self.db, step.recipient)?;
        let nonce = step.nonce.unwrap_or(sender_before.nonce);
        let effective_price = step
            .max_fee_per_gas
            .min((self.base_fee as u128).saturating_add(step.max_priority_fee_per_gas));
        let db_before = self.db.clone();
        let tx = TxEnv::builder()
            .caller(self.sender)
            .to(step.recipient)
            .value(step.value)
            .data(step.data.clone())
            .gas_limit(step.gas_limit)
            .max_fee_per_gas(step.max_fee_per_gas)
            .gas_priority_fee(Some(step.max_priority_fee_per_gas))
            .nonce(nonce)
            .chain_id(Some(self.chain_id))
            .build()
            .map_err(|_| "invalid_transaction")?;
        let context = Context::mainnet()
            .modify_cfg_chained(|cfg| {
                cfg.chain_id = self.chain_id;
                cfg.set_spec_and_mainnet_gas_params(self.spec);
            })
            .modify_block_chained(|block| {
                block.number = self.block_number;
                block.timestamp = self.block_timestamp;
                block.gas_limit = self.block_gas_limit;
                block.basefee = self.base_fee;
                block.beneficiary = self.beneficiary;
                block.prevrandao = self.prevrandao;
            })
            .with_db(&mut self.db);
        let mut evm = context.build_mainnet();
        let result = evm.transact_commit(tx);
        drop(evm);
        match result {
            Ok(execution) if execution.is_success() => {
                let gas_used = execution.tx_gas_used();
                let sender_after = account(&self.db, self.sender)?;
                let recipient_after = account(&self.db, step.recipient)?;
                self.next_step += 1;
                Ok(NativeStepFacts {
                    index: step_index,
                    status: "success",
                    reason_code: None,
                    gas_used: gas_used.to_string(),
                    effective_gas_price: effective_price.to_string(),
                    gas_limit: step.gas_limit.to_string(),
                    max_fee_per_gas: step.max_fee_per_gas.to_string(),
                    sender_balance_before: sender_before.balance.to_string(),
                    sender_balance_after: sender_after.balance.to_string(),
                    sender_nonce_before: sender_before.nonce.to_string(),
                    sender_nonce_after: sender_after.nonce.to_string(),
                    recipient_balance_before: recipient_before.balance.to_string(),
                    recipient_balance_after: recipient_after.balance.to_string(),
                    duration_ms: started.elapsed().as_millis(),
                    max_priority_fee_per_gas: (!step.data.is_empty()).then(|| step.max_priority_fee_per_gas.to_string()),
                    output: (!step.data.is_empty()).then(|| execution.output().map(ToString::to_string)).flatten(),
                    logs: if step.data.is_empty() { Vec::new() } else {
                        execution.logs().iter().map(|log| SimulationLog {
                            address: format!("{:#x}", log.address),
                            topics: log.data.topics().iter().map(|topic| format!("{topic:#x}")).collect(),
                            data: log.data.data.to_string(),
                        }).collect()
                    },
                })
            }
            Ok(execution) => {
                self.db = db_before;
                self.stopped = true;
                let reason = if matches!(&execution, ExecutionResult::Halt { reason, .. } if format!("{reason:?}").contains("OutOfGas")) {
                    "gas_too_low"
                } else {
                    match execution {
                        ExecutionResult::Revert { .. } => "execution_reverted",
                        ExecutionResult::Halt { .. } => "execution_halted",
                        ExecutionResult::Success { .. } => "execution_failed",
                    }
                };
                alog::w(TAG_RUST, &format!("[DBG-RUST-WARN1] step {step_index} REJECTED — reason={reason}"));
                let mut facts = rejected_facts(step_index, step, &sender_before, &recipient_before, reason, started);
                if !step.data.is_empty() && reason == "execution_reverted" {
                    facts.gas_used = execution.tx_gas_used().to_string();
                    facts.effective_gas_price = effective_price.to_string();
                    facts.output = execution.output().map(ToString::to_string);
                }
                Ok(facts)
            }
            Err(EVMError::Database(_)) => {
                self.db = db_before;
                self.stopped = true;
                Err("fork_state_read")
            }
            Err(error) => {
                self.db = db_before;
                self.stopped = true;
                let text = format!("{error:?}");
                let reason = if text.contains("LackOfFundForMaxFee") {
                    "not_enough_eth"
                } else if text.contains("NonceTooHigh") || text.contains("NonceTooLow") {
                    "nonce_mismatch"
                } else if text.contains("CallGasCostMoreThanGasLimit")
                    || text.contains("GasFloorMoreThanGasLimit")
                {
                    "gas_too_low"
                } else if text.contains("GasPriceLessThanBasefee")
                    || text.contains("PriorityFeeGreaterThanMaxFee")
                {
                    "fee_too_low"
                } else {
                    "execution_rejected"
                };
                alog::w(TAG_RUST, &format!("[DBG-RUST-WARN2] step {step_index} REJECTED (Err) — reason={reason}"));
                Ok(rejected_facts(
                    step_index,
                    step,
                    &sender_before,
                    &recipient_before,
                    reason,
                    started,
                ))
            }
        }
    }
}

fn rejected_facts(
    index: usize,
    step: &PreparedStep,
    sender: &AccountInfo,
    recipient: &AccountInfo,
    reason: &'static str,
    started: Instant,
) -> NativeStepFacts {
    NativeStepFacts {
        index,
        status: "rejected",
        reason_code: Some(reason),
        gas_used: "0".to_owned(),
        effective_gas_price: "0".to_owned(),
        gas_limit: step.gas_limit.to_string(),
        max_fee_per_gas: step.max_fee_per_gas.to_string(),
        sender_balance_before: sender.balance.to_string(),
        sender_balance_after: sender.balance.to_string(),
        sender_nonce_before: sender.nonce.to_string(),
        sender_nonce_after: sender.nonce.to_string(),
        recipient_balance_before: recipient.balance.to_string(),
        recipient_balance_after: recipient.balance.to_string(),
        duration_ms: started.elapsed().as_millis(),
        max_priority_fee_per_gas: (!step.data.is_empty()).then(|| step.max_priority_fee_per_gas.to_string()),
        output: None,
        logs: Vec::new(),
    }
}

fn account(db: &CacheDB<ForkDb>, address: Address) -> Result<AccountInfo, &'static str> {
    db.cache
        .accounts
        .get(&address)
        .map(|a| a.info.clone())
        .ok_or("account_state_missing")
}

#[derive(Clone, Default)]
struct ForkDb {
    reader: Option<Arc<JavaForkReader>>,
}

struct JavaForkReader {
    vm: JavaVM,
    reader: GlobalRef,
}

#[derive(Debug, thiserror::Error)]
#[error("pinned fork data is unavailable")]
struct ForkReadError;

impl DBErrorMarker for ForkReadError {}

impl JavaForkReader {
    fn read(&self, method: &str, key: &str, slot: Option<&str>) -> Result<String, ForkReadError> {
        let mut env = self.vm.get_env().map_err(|_| ForkReadError)?;
        env.with_local_frame(8, |env| {
            let method = env.new_string(method)?;
            let key = env.new_string(key)?;
            let slot = slot.map(|value| env.new_string(value)).transpose()?.unwrap_or_default();
            let response = env.call_method(
                self.reader.as_obj(),
                "read",
                "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&method), JValue::Object(&key), JValue::Object(&slot)],
            )?.l()?;
            if response.is_null() {
                return Err(jni::errors::Error::NullPtr("pinned fork data"));
            }
            let response = JString::from(response);
            let value = env.get_string(&response)?.into();
            Ok::<String, jni::errors::Error>(value)
        }).map_err(|_| ForkReadError)
    }
}

impl DatabaseRef for ForkDb {
    type Error = ForkReadError;

    fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
        let Some(reader) = &self.reader else { return Ok(None) };
        let address = format!("{address:#x}");
        let balance = parse_u256(&reader.read("eth_getBalance", &address, None)?).map_err(|_| ForkReadError)?;
        let nonce = U256::from_str(&reader.read("eth_getTransactionCount", &address, None)?)
            .ok().and_then(|value| u64::try_from(value).ok()).ok_or(ForkReadError)?;
        let code = parse_code(&reader.read("eth_getCode", &address, None)?).map_err(|_| ForkReadError)?;
        let info = AccountInfo { balance, nonce, ..Default::default() }.with_code(code);
        Ok((!info.is_empty()).then_some(info))
    }

    fn code_by_hash_ref(&self, _hash: B256) -> Result<Bytecode, Self::Error> {
        // Every loaded account supplies its bytecode together with its hash.
        Err(ForkReadError)
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        let Some(reader) = &self.reader else { return Ok(U256::ZERO) };
        let value = reader.read("eth_getStorageAt", &format!("{address:#x}"), Some(&format!("{index:#x}")))?;
        parse_u256(&value).map_err(|_| ForkReadError)
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        let Some(reader) = &self.reader else { return Ok(B256::ZERO) };
        let hash = reader.read("eth_getBlockByNumber", &format!("{number:#x}"), None)?;
        parse_b256(&hash).map_err(|_| ForkReadError)
    }
}

fn parse_code(value: &str) -> Result<Bytecode, &'static str> {
    let bytes = Bytes::from_str(value).map_err(|_| "invalid_bytecode")?;
    Bytecode::new_raw_checked(bytes).map_err(|_| "unsupported_bytecode")
}

fn parse_address(v: &str) -> Result<Address, &'static str> {
    Address::from_str(v).map_err(|_| "invalid_address")
}
fn parse_b256(v: &str) -> Result<B256, &'static str> {
    B256::from_str(v).map_err(|_| "invalid_hash")
}
fn parse_u256(v: &str) -> Result<U256, &'static str> {
    U256::from_str(v).map_err(|_| "invalid_integer")
}
fn parse_u64(v: &str) -> Result<u64, &'static str> {
    v.parse().map_err(|_| "integer_out_of_range")
}
fn parse_u128(v: &str) -> Result<u128, &'static str> {
    v.parse().map_err(|_| "integer_out_of_range")
}

fn success<T: Serialize>(facts: T) -> String {
    serde_json::to_string(&NativeEnvelope {
        ok: true,
        facts: Some(facts),
        error: None,
    })
    .unwrap_or_else(|_| internal_error())
}
fn error(code: &'static str, message: &'static str) -> String {
    serde_json::to_string(&NativeEnvelope::<NativeStepFacts> {
        ok: false,
        facts: None,
        error: Some(NativeError { code, message }),
    })
    .unwrap_or_else(|_| internal_error())
}
fn internal_error() -> String {
    "{\"ok\":false,\"facts\":null,\"error\":{\"code\":\"INTERNAL_ERROR\",\"message\":\"Native simulator failed\"}}".to_owned()
}
fn read_jstring(env: &mut JNIEnv, value: JString) -> Result<String, ()> {
    env.get_string(&value).map(|v| v.into()).map_err(|_| ())
}
fn return_jstring(env: &mut JNIEnv, value: String) -> jstring {
    env.new_string(value)
        .map(|v| v.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_com_ethereumagent_simulator_revm_NativeRevmBridge_nativeVersion(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    alog::i(TAG_RUST, "[DBG-RUST-00] nativeVersion() called");
    return_jstring(&mut env, "revm-43.0.3".to_owned())
}

#[no_mangle]
pub extern "system" fn Java_com_ethereumagent_simulator_revm_NativeRevmBridge_nativeOpenSession(
    mut env: JNIEnv,
    _class: JClass,
    input: JString,
    reader: JObject,
) -> jlong {
    alog::d(TAG_RUST, "[DBG-RUST-01] nativeOpenSession() — parsing SessionInput JSON");
    let result = catch_unwind(AssertUnwindSafe(|| {
        let text = read_jstring(&mut env, input).map_err(|_| ())?;
        let parsed: SessionInput = serde_json::from_str(&text).map_err(|_| {
            alog::e(TAG_RUST, "[DBG-RUST-ERR3] nativeOpenSession parse error");
        })?;
        let state = if reader.is_null() { ForkDb::default() } else {
            let vm = env.get_java_vm().map_err(|_| ())?;
            let reader = env.new_global_ref(reader).map_err(|_| ())?;
            ForkDb { reader: Some(Arc::new(JavaForkReader { vm, reader })) }
        };
        let session = Session::with_state(parsed, state).map_err(|e| {
            alog::e(TAG_RUST, &format!("[DBG-RUST-ERR4] Session::new error: {e}"));
        })?;
        let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
        SESSIONS.lock().map_err(|_| ())?.insert(handle, Arc::new(Mutex::new(session)));
        alog::i(TAG_RUST, &format!("[DBG-RUST-03] nativeOpenSession() → handle={handle}"));
        Ok::<i64, ()>(handle)
    }))
    .ok()
    .and_then(Result::ok)
    .unwrap_or(0);
    if result == 0 {
        alog::e(TAG_RUST, "[DBG-RUST-ERR5] nativeOpenSession() → 0 (FAILED)");
    }
    result
}

#[no_mangle]
pub extern "system" fn Java_com_ethereumagent_simulator_revm_NativeRevmBridge_nativeRunStep(
    mut env: JNIEnv,
    _class: JClass,
    handle: jlong,
    step_index: jlong,
) -> jstring {
    alog::d(TAG_RUST, &format!("[DBG-RUST-04A] nativeRunStep(handle={handle}, step_index={step_index})"));
    let output = catch_unwind(AssertUnwindSafe(|| {
        if handle <= 0 || step_index <= 0 {
            alog::e(TAG_RUST, &format!("[DBG-RUST-ERR6] nativeRunStep invalid args handle={handle} step_index={step_index}"));
            return error("SESSION_INVALID", "Native session is invalid");
        }
        let registry = match SESSIONS.lock() {
            Ok(v) => v,
            Err(_) => {
                alog::e(TAG_RUST, "[DBG-RUST-ERR7] SESSIONS mutex poisoned");
                return internal_error();
            }
        };
        let session = match registry.get(&handle) {
            Some(v) => Arc::clone(v),
            None => {
                alog::e(TAG_RUST, &format!("[DBG-RUST-ERR8] handle={handle} not found in SESSIONS"));
                return error("SESSION_INVALID", "Native session is closed or stale");
            }
        };
        drop(registry);
        let Ok(mut session) = session.lock() else { return internal_error() };
        match session.run_step(step_index as usize) {
            Ok(facts) => success(facts),
            Err("session_invalid") => error("SESSION_INVALID", "Native step order is invalid"),
            Err("fork_state_read") => error("STATE_READ_FAILED", "Pinned contract state could not be read"),
            Err(e) => {
                alog::e(TAG_RUST, &format!("[DBG-RUST-ERR9] session.run_step failed: {e}"));
                internal_error()
            }
        }
    }))
    .unwrap_or_else(|_| {
        alog::e(TAG_RUST, "[DBG-RUST-ERR10] panic caught in nativeRunStep");
        internal_error()
    });
    return_jstring(&mut env, output)
}

#[no_mangle]
pub extern "system" fn Java_com_ethereumagent_simulator_revm_NativeRevmBridge_nativeCloseSession(
    _env: JNIEnv,
    _class: JClass,
    handle: jlong,
) {
    alog::i(TAG_RUST, &format!("[DBG-RUST-06] nativeCloseSession(handle={handle})"));
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if handle > 0 {
            if let Ok(mut registry) = SESSIONS.lock() {
                let removed = registry.remove(&handle).is_some();
                alog::d(TAG_RUST, &format!("[DBG-RUST-07] nativeCloseSession(handle={handle}) removed={removed} remaining={}", registry.len()));
            }
        }
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(spec: &str, sender_balance: &str, nonces: bool, second_value: &str) -> Session {
        let nonce = |value: &str| if nonces { Some(value.to_owned()) } else { None };
        Session::new(SessionInput {
            snapshot: SnapshotInput {
                pinned_block: PinnedBlockInput {
                    chain_id: 1,
                    number: "24000000".into(),
                    hash: format!("0x{}", "11".repeat(32)),
                    timestamp: "1800000000".into(),
                    base_fee_per_gas: "1000000000".into(),
                    spec: spec.into(),
                },
                gas_limit: "30000000".into(),
                beneficiary: "0x00000000000000000000000000000000000000aa".into(),
                prevrandao: Some(format!("0x{}", "22".repeat(32))),
                priority_fee_per_gas: "1000000000".into(),
                accounts: vec![
                    AccountInput {
                        address: "0x0000000000000000000000000000000000000011".into(),
                        balance: sender_balance.into(),
                        nonce: "7".into(),
                        code: "0x".into(),
                    },
                    AccountInput {
                        address: "0x0000000000000000000000000000000000000022".into(),
                        balance: "0".into(),
                        nonce: "0".into(),
                        code: "0x".into(),
                    },
                ],
            },
            intent: IntentInput {
                version: "1".into(),
                request_id: "test".into(),
                chain_id: 1,
                account: IntentAccount {
                    r#type: "eoa".into(),
                    address: "0x0000000000000000000000000000000000000011".into(),
                },
                steps: vec![
                    StepInput {
                        kind: "native_transfer".into(),
                        to: "0x0000000000000000000000000000000000000022".into(),
                        value: "1000".into(),
                        data: "0x".into(),
                        gas: None,
                        fees: None,
                        nonce: nonce("7"),
                    },
                    StepInput {
                        kind: "native_transfer".into(),
                        to: "0x0000000000000000000000000000000000000022".into(),
                        value: second_value.into(),
                        data: "0x".into(),
                        gas: None,
                        fees: None,
                        nonce: nonce("8"),
                    },
                ],
            },
        })
        .unwrap()
    }

    #[test]
    fn two_steps_commit_balances_and_nonces() {
        let mut s = session("OSAKA", "1000000000000000", true, "2000");
        let first = s.run_step(1).unwrap();
        let second = s.run_step(2).unwrap();
        assert_eq!(first.status, "success");
        assert_eq!(first.sender_nonce_after, "8");
        assert_eq!(second.status, "success");
        assert_eq!(second.sender_nonce_before, "8");
        assert_eq!(second.sender_nonce_after, "9");
        assert_eq!(second.recipient_balance_after, "3000");
    }

    #[test]
    fn failed_step_does_not_commit_and_stops_session() {
        let mut s = session("OSAKA", "100000000000000", false, "999999999999999999");
        assert_eq!(s.run_step(1).unwrap().status, "success");
        let before = account(&s.db, s.sender).unwrap().balance;
        let failed = s.run_step(2).unwrap();
        assert_eq!(failed.status, "rejected");
        assert_eq!(failed.reason_code, Some("not_enough_eth"));
        assert_eq!(account(&s.db, s.sender).unwrap().balance, before);
        assert_eq!(s.run_step(2).unwrap_err(), "session_invalid");
    }

    #[test]
    fn nonce_mismatch_and_low_gas_are_rejected() {
        let mut nonce = session("OSAKA", "1000000000000000", true, "1");
        nonce.steps[0].nonce = Some(8);
        assert_eq!(
            nonce.run_step(1).unwrap().reason_code,
            Some("nonce_mismatch")
        );
        let mut gas = session("OSAKA", "1000000000000000", false, "1");
        gas.steps[0].gas_limit = 20_999;
        assert_eq!(gas.run_step(1).unwrap().reason_code, Some("gas_too_low"));
    }

    #[test]
    fn explicit_osaka_and_amsterdam_execute_native_transfer() {
        let mut osaka = session("OSAKA", "1000000000000000", false, "1");
        let osaka_facts = osaka.run_step(1).unwrap();
        assert_eq!(osaka_facts.status, "success");
        assert_eq!(osaka_facts.gas_used, "21000");

        // Amsterdam's state-gas rules make a 21,000 limit insufficient even for this transfer.
        let mut amsterdam_default = session("AMSTERDAM", "1000000000000000", false, "1");
        assert_eq!(amsterdam_default.run_step(1).unwrap().status, "rejected");
        let mut amsterdam_explicit = session("AMSTERDAM", "100000000000000000000", false, "1");
        amsterdam_explicit.steps[0].gas_limit = 10_000_000;
        let amsterdam_facts = amsterdam_explicit.run_step(1).unwrap();
        assert_eq!(
            amsterdam_facts.status, "success",
            "{:?}",
            amsterdam_facts.reason_code
        );
    }
}
