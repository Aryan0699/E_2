import { expect, test } from "vitest";
import { attachmentValidationError, namePastedImage } from "../attachments";

test("accepts supported extensions and rejects a mismatching or unsupported file", () => {
  const jpeg = new File(["photo"], "photo.JPEG", { type: "image/jpeg" });
  const pdf = new File(["document"], "document.pdf");
  const txt = new File(["notes"], "notes.txt", { type: "text/plain" });
  const md = new File(["# Title"], "readme.md", { type: "text/plain" });
  const json = new File(['{"a":1}'], "data.json", { type: "application/json" });
  expect(attachmentValidationError([jpeg, pdf, txt, md])).toBeUndefined();
  expect(attachmentValidationError([json])).toBeUndefined();
  expect(attachmentValidationError([new File(["archive"], "archive.zip")])).toMatch(/PNG/);
  expect(attachmentValidationError([new File(["gif"], "image.png", { type: "image/gif" })])).toMatch(/PNG/);
});

test("applies the four-file and 10 MB limits to all selected files together", () => {
  const file = new File(["photo"], "photo.png", { type: "image/png" });
  expect(attachmentValidationError(Array(4).fill(file))).toBeUndefined();
  expect(attachmentValidationError(Array(5).fill(file))).toMatch(/at most 4/);
  const largePdf = new File([new Uint8Array(10 * 1024 * 1024)], "document.pdf");
  expect(attachmentValidationError([largePdf])).toBeUndefined();
  expect(attachmentValidationError([largePdf, file])).toMatch(/10 MB/);
});

test("gives an unnamed clipboard image a supported filename without altering its bytes", async () => {
  const file = new File(["image bytes"], "", { type: "image/png" });
  const pasted = namePastedImage(file);
  expect(pasted.name).toBe("pasted-image.png");
  expect(await pasted.text()).toBe("image bytes");
  expect(attachmentValidationError([pasted])).toBeUndefined();
});
