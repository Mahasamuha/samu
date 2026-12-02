import { readFile } from "node:fs/promises";

/**
 * Reads a secret from a file, such as a compose secret under /run/secrets. A trailing line break (as left by
 * `echo` or an editor) is dropped; anything else is part of the secret.
 * @throws Error if the file can't be read or holds nothing.
 */
export async function readSecretFile(path: string): Promise<string> {
  const value = (await readFile(path, "utf8")).replace(/\r?\n$/, "");
  if (value === "") throw new Error(`secret file ${path} is empty`);
  return value;
}
