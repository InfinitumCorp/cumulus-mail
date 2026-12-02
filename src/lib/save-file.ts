/**
 * Hand the viewer a file to save. The object URL is revoked a moment after the
 * click, not at once: Firefox and Safari start the download asynchronously and
 * cancel it when the URL is already gone. The link is attached while clicked,
 * which older Firefox needs.
 */
export function saveFile(blob: Blob, name: string, doc: Document = document): void {
  const url = URL.createObjectURL(blob);
  const link = doc.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  link.style.display = "none";
  doc.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}
