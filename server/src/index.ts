// The server's entry point, the one `npm run dev -w server` (tsx watch src/index.ts) runs. The boot itself is in server.ts, which
// `taskmaster serve` runs as well; this file only starts it and exits with its code (0 after SIGINT or SIGTERM, 1 when it cannot start).
import { runServer } from './server';

process.exitCode = await runServer();
