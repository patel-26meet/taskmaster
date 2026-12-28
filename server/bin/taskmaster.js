#!/usr/bin/env node
// The `taskmaster` command. It runs the TypeScript source directly (tsx registers a loader for .ts files), so there is no build step.
import { register } from 'tsx/esm/api';

register();

// A reader that stops early (`taskmaster ledger query | head -1`) closes the pipe: that is a normal end, not an error.
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

const { main } = await import('../src/cli.ts');
process.exitCode = await main(process.argv.slice(2));
