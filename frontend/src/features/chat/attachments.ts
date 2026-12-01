export const MAX_PROMPT_ATTACHMENTS = 4;
const MAX_PROMPT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_ACCEPT = ".png,.jpg,.jpeg,.pdf,image/png,image/jpeg,application/pdf";

const mimeByExtension: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  pdf: "application/pdf",
};

function expectedMime(name: string): string | undefined {
  const extension = /\.(png|jpe?g|pdf)$/i.exec(name)?.[1];
  return extension ? mimeByExtension[extension.toLowerCase()] : undefined;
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
    return !expected || (file.type !== "" && file.type !== "application/octet-stream" && file.type !== expected);
  })) {
    return "Attach PNG, JPG, JPEG, or PDF files.";
  }
  if (files.length > MAX_PROMPT_ATTACHMENTS) return `You can attach at most ${MAX_PROMPT_ATTACHMENTS} files per prompt.`;
  if (files.reduce((total, file) => total + file.size, 0) > MAX_PROMPT_ATTACHMENT_BYTES) {
    return "Total attachment size per prompt is limited to 10 MB.";
  }
}
