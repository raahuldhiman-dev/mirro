// `vite preview` serves the production build, which calls /api on its own origin (see src/api.ts).
export default {
  preview: { proxy: { '/api': 'http://localhost:4000' } },
};
