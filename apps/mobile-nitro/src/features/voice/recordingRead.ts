/**
 * Whether the native reader found a missing or empty file. Any other failure, such as too little
 * memory, leaves the recorder's file as the only copy, and it must not be deleted.
 */
export const holdsNoAudio = (error: unknown): boolean =>
  /does not exist|is empty|no such file/i.test(String(error));
