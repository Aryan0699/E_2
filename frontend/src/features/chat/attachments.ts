export const MAX_PROMPT_ATTACHMENTS = 4;
const MAX_PROMPT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_ACCEPT = ".png,.jpg,.jpeg,.pdf,.txt,.md,.json,image/png,image/jpeg,application/pdf,text/plain,text/markdown,application/json";

const mimeByExtension: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
};

function expectedMime(name: string): string | undefined {
  const extension = /\.(png|jpe?g|pdf|txt|md|json)$/i.exec(name)?.[1];
  return extension ? mimeByExtension[extension.toLowerCase()] : undefined;
}

function matchesExpectedMime(fileType: string, expected: string): boolean {
  if (fileType === "" || fileType === "application/octet-stream" || fileType === expected) return true;
  return expected === "text/markdown" && (fileType === "text/plain" || fileType === "text/x-markdown");
}

export function resolveAttachmentMimeType(file: File): string {
  const expected = expectedMime(file.name);
  if (expected && matchesExpectedMime(file.type, expected)) return expected;
  return file.type || expected || "application/octet-stream";
}

/** Clipboard images may arrive without a filename or with a generic name. */
export function namePastedImage(file: File): File {
  const extension = file.type === "image/png" ? "png" : file.type === "image/jpeg" ? "jpg" : undefined;
  if (!extension || expectedMime(file.name) === file.type) return file;
  return new File([file], `pasted-image.${extension}`, { type: file.type, lastModified: file.lastModified });
}

export function attachmentValidationError(files: readonly File[]): string | undefined {
  if (files.some((file) => {
    const expected = expectedMime(file.name);
    return !expected || !matchesExpectedMime(file.type, expected);
  })) {
    return "Attach PNG, JPG, JPEG, PDF, TXT, MD, or JSON files.";
  }
  if (files.length > MAX_PROMPT_ATTACHMENTS) return `You can attach at most ${MAX_PROMPT_ATTACHMENTS} files per prompt.`;
  if (files.reduce((total, file) => total + file.size, 0) > MAX_PROMPT_ATTACHMENT_BYTES) {
    return "Total attachment size per prompt is limited to 10 MB.";
  }
}
