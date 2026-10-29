// airsim validate command.

/**
 * Runs the "validate" command.
 * @param {{ command: string | null, positionals: string[], options: Record<string, unknown> }} args Parsed arguments.
 * @param {{ api: object, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream, cwd: string, env: Record<string, string | undefined> }} ctx
 * @returns {Promise<number>} Process exit code.
 */
export async function run(args, ctx) {
  throw new Error('not implemented: validate');
}
