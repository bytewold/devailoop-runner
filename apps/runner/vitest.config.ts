import { defineConfig } from 'vitest/config';

// The real-Docker tests (`*-docker.test.ts`) build images and start containers, which takes minutes, so they
// get a timeout that fits it instead of Vitest's 5 s default; the other tests keep the default, which catches a hang.
const dockerTimeout = 20 * 60 * 1000;

export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: 'unit', exclude: ['**/node_modules/**', '**/*-docker.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'docker',
          include: ['test/**/*-docker.test.ts'],
          testTimeout: dockerTimeout,
          hookTimeout: dockerTimeout,
        },
      },
    ],
  },
});
