import { afterAll } from 'vitest';
import { removeTempDirs } from './temp-dirs.js';

// Card #97: the suite also runs from inside a Board execution (an agent run, the self-update), whose
// environment carries GIT_CONFIG_* pairs pointing core.hooksPath at the run's push guard. Every
// fixture repository the tests build would inherit it and refuse `git push origin main` ("main é
// uma branch protegida"), failing mirror, self-update and publish tests with no defect in the code.
// The fixtures are throwaway repositories: they must not see the guard. Tests of the guard itself
// pass their own env explicitly.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_CONFIG')) delete process.env[key];
}

// Card #237: runs in every test file (vitest setupFiles); see test/temp-dirs.ts.
afterAll(() => removeTempDirs());
