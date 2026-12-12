import { z } from 'zod';

// Zod 4 probes `new Function('')` to decide whether to JIT-compile parsers. Under the app's CSP
// (no 'unsafe-eval') that probe only logs a violation, but disabling JIT avoids it entirely.
// Every app module imports zod through this file so the setting applies before any parse.
z.config({ jitless: true });

export { z };
