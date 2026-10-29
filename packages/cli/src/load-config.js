// Loads a simulation config file: YAML parsing, variable substitution, extends, local file inlining.

/**
 * Loads a simulation config file.
 * @param {string} path Config file path.
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, set?: string[] }} [options]
 * @returns {Promise<{ config: object | null, errors: Array<{ path: string, message: string }>, warnings: string[], files: string[] }>}
 */
export async function loadConfigFile(path, options) {
  throw new Error('not implemented: loadConfigFile');
}
