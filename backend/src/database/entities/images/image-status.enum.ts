export enum ImageStatus {
  // Row exists but its master file has not been committed yet.
  // Must never be visible in lists/counts and must not survive a failed upload.
  Pending = 'pending',
  // Master file written, image is fully available.
  Ready = 'ready',
}
