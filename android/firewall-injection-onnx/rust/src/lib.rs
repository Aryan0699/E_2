use jni::objects::{JByteArray, JClass, JString};
use jni::sys::{jlong, jobjectArray};
use jni::JNIEnv;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use tokenizers::{Tokenizer, TruncationParams};

const WINDOW_TOKENS: usize = 512;
const WINDOW_OVERLAP: usize = 64;

#[no_mangle]
pub extern "system" fn Java_com_ethereumagent_firewall_injection_onnx_NativeInjectionTokenizer_open(
    mut env: JNIEnv,
    _class: JClass,
    path: JString,
) -> jlong {
    let result = catch_unwind(AssertUnwindSafe(|| -> Option<Tokenizer> {
        let path: String = env.get_string(&path).ok()?.into();
        let mut tokenizer = Tokenizer::from_file(path).ok()?;
        tokenizer.with_padding(None);
        tokenizer
            .with_truncation(Some(TruncationParams {
                max_length: WINDOW_TOKENS,
                stride: WINDOW_OVERLAP,
                ..Default::default()
            }))
            .ok()?;
        Some(tokenizer)
    }));
    match result {
        Ok(Some(tokenizer)) => Box::into_raw(Box::new(tokenizer)) as jlong,
        _ => {
            throw_tokenizer_error(&mut env, "Could not load the prompt injection tokenizer");
            0
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_com_ethereumagent_firewall_injection_onnx_NativeInjectionTokenizer_encodeWindows(
    mut env: JNIEnv,
    _class: JClass,
    handle: jlong,
    utf8: JByteArray,
) -> jobjectArray {
    let result = catch_unwind(AssertUnwindSafe(|| -> Option<jobjectArray> {
        // Kotlin owns the pointer and serializes its use and release with a mutex.
        let tokenizer = unsafe { (handle as *const Tokenizer).as_ref() }?;
        let bytes = env.convert_byte_array(utf8).ok()?;
        let text = std::str::from_utf8(&bytes).ok()?;
        let encoding = tokenizer.encode(text, true).ok()?;
        let windows = std::iter::once(&encoding).chain(encoding.get_overflowing());
        let count = 1 + encoding.get_overflowing().len();
        let result = env
            .new_object_array(count as i32, "[J", jni::objects::JObject::null())
            .ok()?;
        for (index, window) in windows.enumerate() {
            let ids: Vec<jlong> = window.get_ids().iter().map(|&id| jlong::from(id)).collect();
            let values = env.new_long_array(ids.len() as i32).ok()?;
            env.set_long_array_region(&values, 0, &ids).ok()?;
            env.set_object_array_element(&result, index as i32, &values)
                .ok()?;
            env.delete_local_ref(values).ok()?;
        }
        Some(result.into_raw())
    }));
    match result {
        Ok(Some(windows)) => windows,
        _ => {
            throw_tokenizer_error(&mut env, "Could not tokenize the message");
            ptr::null_mut()
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_com_ethereumagent_firewall_injection_onnx_NativeInjectionTokenizer_close(
    _env: JNIEnv,
    _class: JClass,
    handle: jlong,
) {
    if handle != 0 {
        // Kotlin releases the tokenizer exactly once after any active inference has finished.
        drop(unsafe { Box::from_raw(handle as *mut Tokenizer) });
    }
}

fn throw_tokenizer_error(env: &mut JNIEnv, message: &str) {
    if matches!(env.exception_check(), Ok(false)) {
        let _ = env.throw_new("java/lang/IllegalStateException", message);
    }
}
