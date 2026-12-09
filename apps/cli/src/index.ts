import { ApiError, formatErrorDetails } from './client.js';
import { createProgram } from './program.js';
import { flushUpdateNotice } from './update.js';

const program = createProgram();

if (!(process.argv[2] === 'mcp' && process.argv[3] === 'serve')) {
  process.on('exit', flushUpdateNotice);
}

program.parseAsync().catch((err: unknown) => {
  if (err instanceof ApiError) {
    console.error(`错误(${err.code}): ${err.message}`);
    const details = formatErrorDetails(err.details);
    if (details) console.error(details);
  } else {
    console.error(`错误: ${(err as Error).message}`);
  }
  process.exit(1);
});
