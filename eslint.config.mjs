// @ts-check
import nest from '@kineticflux/eslint-config/nest';

export default [
  {
    ignores: ['eslint.config.mjs'],
  },
  ...nest,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
];
