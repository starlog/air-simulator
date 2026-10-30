// airsim replay <runId> <eventId>: re-sends a recorded event (feature task replaces this body).

/** Runs "replay <runId> <eventId>". */
export async function run(args, ctx) {
  ctx.stderr.write('사용법: replay <runId> <eventId>\n');
  return 2;
}
