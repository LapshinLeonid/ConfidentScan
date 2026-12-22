/**
 * Turn a user-selected file into an in-memory snapshot.
 *
 * Files returned by the native picker are not backed by plain memory on every
 * platform: on Android Chrome the picker hands back a reference that is tied to
 * a temporary content provider permission. Reading such a reference a second
 * time, or reading it after the picker session ends, can fail with a
 * `NotReadableError` ("The requested file could not be read..."), which is
 * exactly the failure users see when recognition starts long after the file was
 * selected.
 *
 * Reading the bytes once, immediately, and copying them into a fresh in-memory
 * {@link File} removes that dependency: every later stage works on bytes that
 * are owned by the page and stay readable for the whole batch lifetime. The
 * snapshot keeps the original `name`, `type` and `lastModified` metadata and
 * the exact bytes, so it is never re-encoded or otherwise modified.
 *
 * Args:
 *   file: File selected or dropped by the user.
 *
 * Returns:
 *   A new {@link File} carrying the same metadata and the same bytes, but
 *   backed by memory owned by the page.
 *
 * Raises:
 *   DOMException: When the source file can no longer be read. The caller is
 *     expected to turn this into a rejected-file entry.
 */
export async function snapshotFile(file: File): Promise<File> {
  const bytes = await file.arrayBuffer()
  return new File([bytes], file.name, { type: file.type, lastModified: file.lastModified })
}
