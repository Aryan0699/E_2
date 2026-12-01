import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises";

import path from "node:path";
import { randomUUID } from "node:crypto";

export interface ResultStoreOptions {
  rootDirectory: string;
  prettyPrint?: boolean;
}

export interface StoredResultMetadata {
  key: string;
  namespace: string;
  filePath: string;
  sizeBytes: number;
  modifiedAt: string;
}

export class ResultStoreError extends Error {
  readonly code: string;
  readonly filePath?: string;

  constructor(
    message: string,
    options: {
      code: string;
      filePath?: string;
      cause?: unknown;
    }
  ) {
    super(message);
    this.name = "ResultStoreError";
    this.code = options.code;

    if (options.filePath !== undefined) {
      this.filePath = options.filePath;
    }

    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: options.cause,
        configurable: true
      });
    }
  }
}

export class ResultStore {
  private readonly rootDirectory: string;
  private readonly prettyPrint: boolean;

  constructor(options: ResultStoreOptions) {
    if (
      !options ||
      typeof options.rootDirectory !== "string" ||
      options.rootDirectory.trim().length === 0
    ) {
      throw new Error(
        "Result store root directory is required."
      );
    }

    this.rootDirectory = path.resolve(
      options.rootDirectory
    );

    this.prettyPrint = options.prettyPrint ?? true;
  }

  async initialize(): Promise<void> {
    try {
      await mkdir(this.rootDirectory, {
        recursive: true
      });
    } catch (error) {
      throw new ResultStoreError(
        "Failed to initialize result storage.",
        {
          code: "INITIALIZATION_FAILED",
          filePath: this.rootDirectory,
          cause: error
        }
      );
    }
  }

  async write<T>(
    namespace: string,
    key: string,
    value: T
  ): Promise<void> {
    const filePath = this.resolveFilePath(
      namespace,
      key
    );

    const directory = path.dirname(filePath);
    const temporaryPath = path.join(
      directory,
      `.${path.basename(filePath)}.${randomUUID()}.tmp`
    );

    try {
      await mkdir(directory, {
        recursive: true
      });

      const serialized = JSON.stringify(
        value,
        null,
        this.prettyPrint ? 2 : undefined
      );

      if (serialized === undefined) {
        throw new Error(
          "The supplied result could not be serialized."
        );
      }

      await writeFile(
        temporaryPath,
        serialized,
        {
          encoding: "utf8",
          flag: "wx"
        }
      );

      await rename(temporaryPath, filePath);
    } catch (error) {
      await rm(temporaryPath, {
        force: true
      }).catch(() => undefined);

      throw new ResultStoreError(
        `Failed to write result artifact "${key}".`,
        {
          code: "WRITE_FAILED",
          filePath,
          cause: error
        }
      );
    }
  }

  async read<T>(
    namespace: string,
    key: string
  ): Promise<T | undefined> {
    const filePath = this.resolveFilePath(
      namespace,
      key
    );

    try {
      const content = await readFile(
        filePath,
        "utf8"
      );

      return JSON.parse(content) as T;
    } catch (error) {
      if (
        this.isNodeError(error) &&
        error.code === "ENOENT"
      ) {
        return undefined;
      }

      throw new ResultStoreError(
        `Failed to read result artifact "${key}".`,
        {
          code: "READ_FAILED",
          filePath,
          cause: error
        }
      );
    }
  }

  async delete(
    namespace: string,
    key: string
  ): Promise<boolean> {
    const filePath = this.resolveFilePath(
      namespace,
      key
    );

    try {
      await rm(filePath, {
        force: false
      });

      return true;
    } catch (error) {
      if (
        this.isNodeError(error) &&
        error.code === "ENOENT"
      ) {
        return false;
      }

      throw new ResultStoreError(
        `Failed to delete result artifact "${key}".`,
        {
          code: "DELETE_FAILED",
          filePath,
          cause: error
        }
      );
    }
  }

  async list(
    namespace: string
  ): Promise<StoredResultMetadata[]> {
    const directory = this.resolveNamespacePath(
      namespace
    );

    let entries;

    try {
      entries = await readdir(directory, {
        withFileTypes: true
      });
    } catch (error) {
      if (
        this.isNodeError(error) &&
        error.code === "ENOENT"
      ) {
        return [];
      }

      throw new ResultStoreError(
        `Failed to list result artifacts in "${namespace}".`,
        {
          code: "LIST_FAILED",
          filePath: directory,
          cause: error
        }
      );
    }

    const metadata: StoredResultMetadata[] = [];

    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !entry.name.endsWith(".json")
      ) {
        continue;
      }

      const filePath = path.join(
        directory,
        entry.name
      );

      try {
        const fileStats = await import("node:fs/promises")
          .then((fs) => fs.stat(filePath));

        metadata.push({
          key: entry.name.slice(0, -5),
          namespace,
          filePath,
          sizeBytes: fileStats.size,
          modifiedAt: fileStats.mtime.toISOString()
        });
      } catch (error) {
        throw new ResultStoreError(
          `Failed to inspect result artifact "${entry.name}".`,
          {
            code: "METADATA_FAILED",
            filePath,
            cause: error
          }
        );
      }
    }

    return metadata.sort(
      (left, right) =>
        right.modifiedAt.localeCompare(left.modifiedAt)
    );
  }

  getRootDirectory(): string {
    return this.rootDirectory;
  }

  private resolveFilePath(
    namespace: string,
    key: string
  ): string {
    this.validatePathSegment(namespace, "namespace");
    this.validatePathSegment(key, "key");

    return path.join(
      this.resolveNamespacePath(namespace),
      `${key}.json`
    );
  }

  private resolveNamespacePath(
    namespace: string
  ): string {
    this.validatePathSegment(namespace, "namespace");

    const resolved = path.resolve(
      this.rootDirectory,
      namespace
    );

    const relative = path.relative(
      this.rootDirectory,
      resolved
    );

    if (
      relative.startsWith("..") ||
      path.isAbsolute(relative)
    ) {
      throw new ResultStoreError(
        "Result storage path escapes the configured root directory.",
        {
          code: "INVALID_STORAGE_PATH"
        }
      );
    }

    return resolved;
  }

  private validatePathSegment(
    value: string,
    label: string
  ): void {
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value === "." ||
      value === ".." ||
      value.includes("/") ||
      value.includes("\\") ||
      value.includes("\0")
    ) {
      throw new ResultStoreError(
        `Invalid result storage ${label}.`,
        {
          code: "INVALID_STORAGE_PATH"
        }
      );
    }
  }

  private isNodeError(
    error: unknown
  ): error is NodeJS.ErrnoException {
    return (
      error instanceof Error &&
      "code" in error
    );
  }
}