import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../logger/logger.js';
import { FirewallStartupError } from './errors.js';
import { NdjsonDecoder } from './ndjson.js';

const MANIFEST_FILE = 'guardrails-model.json';
const OUTPUT_LINE_LIMIT = 64 * 1024;

export interface ModelProvisionResult {
  readonly status: 'present' | 'downloaded' | 'skipped';
  readonly revision?: string;
}

export interface ModelProvisionerOptions {
  readonly pythonBin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly model: AppConfig['firewall']['model'];
}

/**
 * Make sure the Horizon injection model is installed before the worker starts.
 * Only applies to the 'horizon' classifier backend; the 'ollama' backend is skipped.
 *
 * Present: read the manifest only (cheap) and enforce the pinned revision; the
 * worker still verifies every SHA-256 when it loads the model.
 * Missing: run input_guardrails.scripts.download_models, which downloads the
 * pinned revision into a staging directory, writes the checksum manifest, and
 * publishes it atomically.
 */
export async function ensureInjectionModel(
  options: ModelProvisionerOptions,
  logger: Logger,
): Promise<ModelProvisionResult> {
  const log = logger.child({ module: 'firewall.model' });
  const { model } = options;

  if (model.backend !== 'horizon') {
    log.info({ backend: model.backend }, 'injection classifier does not use a downloaded model; skipping model check');
    return { status: 'skipped' };
  }

  if (!model.autoDownload) {
    log.info('automatic model download disabled; skipping model check');
    return { status: 'skipped' };
  }

  if (model.path) {
    const manifest = readManifest(model.path);
    if (manifest) {
      if (model.revision && manifest.revision !== model.revision) {
        log.error({ installed: manifest.revision, pinned: model.revision, path: model.path }, 'installed model revision does not match the pinned revision');
        throw new FirewallStartupError(
          'MODEL_REVISION_MISMATCH',
          `Installed model ${manifest.revision} at ${model.path} does not match FIREWALL_MODEL_REVISION=${model.revision}. ` +
            'Remove the directory to re-download, or update the pin.',
          'injection_classifier',
        );
      }
      log.info({ path: model.path, revision: manifest.revision }, 'injection model present');
      return { status: 'present', revision: manifest.revision };
    }
  }

  return download(options, log);
}

function readManifest(dir: string): { revision: string } | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'));
    if (raw && typeof raw === 'object' && typeof (raw as { revision?: unknown }).revision === 'string') {
      return { revision: (raw as { revision: string }).revision };
    }
  } catch {
    /* missing or unreadable: treat as not installed; the download script decides */
  }
  return null;
}

function download(options: ModelProvisionerOptions, log: Logger): Promise<ModelProvisionResult> {
  const { pythonBin, cwd, env, model } = options;
  const args = ['-m', model.downloadModule];
  if (model.path) args.push('--output', model.path);
  if (model.revision) args.push('--revision', model.revision);
  else log.warn('FIREWALL_MODEL_REVISION is not set; downloading the latest revision (not reproducible)');

  const started = performance.now();
  log.info({ path: model.path ?? '(python default)', revision: model.revision ?? 'main', timeoutMs: model.downloadTimeoutMs }, 'injection model missing; downloading');

  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, args, { cwd, env: { ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = new NdjsonDecoder(OUTPUT_LINE_LIMIT);
    const stderr = new NdjsonDecoder(OUTPUT_LINE_LIMIT);
    let summary: { result?: string; revision?: string; reason_code?: string } | null = null;

    const timer = setTimeout(() => {
      log.error({ timeoutMs: model.downloadTimeoutMs }, 'model download timed out; terminating');
      child.kill('SIGTERM');
    }, model.downloadTimeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      for (const line of safePush(stdout, chunk)) {
        try {
          summary = JSON.parse(line) as typeof summary;
        } catch {
          log.debug({ line: line.slice(0, 500) }, 'download output');
        }
      }
    });
    // Hugging Face progress bars and warnings.
    child.stderr.on('data', (chunk: Buffer) => {
      for (const line of safePush(stderr, chunk)) log.debug({ line: line.slice(0, 500) }, 'download progress');
    });

    child.once('error', (cause) => {
      clearTimeout(timer);
      reject(new FirewallStartupError('MODEL_DOWNLOAD_FAILED', 'Could not run the model download script', 'injection_classifier', { cause }));
    });

    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - started);
      const result = summary as { result?: string; revision?: string; reason_code?: string } | null;
      if (code === 0 && result?.result === 'READY') {
        log.info({ revision: result.revision, durationMs }, 'injection model downloaded and verified');
        resolve({ status: 'downloaded', ...(result.revision ? { revision: result.revision } : {}) });
        return;
      }
      const reason = result?.reason_code ?? (signal ? 'MODEL_DOWNLOAD_TIMEOUT' : 'MODEL_DOWNLOAD_FAILED');
      log.error({ code, signal, reason, durationMs }, 'injection model download failed');
      reject(
        new FirewallStartupError(
          reason,
          `Injection model download failed (${reason}). Check network access to huggingface.co and free disk space (~1.3 GB).`,
          'injection_classifier',
        ),
      );
    });
  });
}

function safePush(decoder: NdjsonDecoder, chunk: Buffer): string[] {
  try {
    // Progress bars redraw with \r; treat them as line breaks for logging.
    return decoder.push(Buffer.from(chunk.toString('utf8').replaceAll('\r', '\n'))).filter((l) => l.trim());
  } catch {
    return [];
  }
}
