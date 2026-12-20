// TODO 2025-01-15: Document the preview input format.
// FIXME 2025-02-03: Use a fixed clock in preview tests.
// @flaky Preview seed changes between test runs.
// @outdated-dependency Review the legacy preview adapter before upgrading.
export const preview = (title: string) => `Preview for ${title}`;
