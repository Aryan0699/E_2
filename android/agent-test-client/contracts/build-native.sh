#!/usr/bin/env bash
set -euo pipefail
contracts=$1
staging=$2
sdk=$3
output=$4
revision=a288420403cb1ae5f38ce606c3a6d4e605b9c81d
archive_sha=d647c10083959717eabeeb9178f3bbaa4f88e712c4645a15b0ad433ff44d47fa
mkdir -p "$staging/rust" "$staging/aderyn"
if [[ ! -f "$staging/aderyn-$revision.tgz" ]]; then
    curl -fLsS --retry 2 "https://codeload.github.com/Cyfrin/aderyn/tar.gz/$revision" -o "$staging/aderyn-$revision.tgz.part"
    mv "$staging/aderyn-$revision.tgz.part" "$staging/aderyn-$revision.tgz"
fi
printf '%s  %s\n' "$archive_sha" "$staging/aderyn-$revision.tgz" | sha256sum -c -
tar -xzf "$staging/aderyn-$revision.tgz" --strip-components=1 -C "$staging/aderyn"
cp "$contracts/rust/Cargo.toml" "$contracts/rust/Cargo.lock" "$staging/rust/"
cp -r "$contracts/rust/src" "$contracts/rust/examples" "$staging/rust/"
cd "$staging/rust"
export ANDROID_NDK_HOME="$sdk/ndk/28.0.13004108"
cargo +stable ndk --target arm64-v8a --platform 31 --output-dir "$output" build --release --locked
