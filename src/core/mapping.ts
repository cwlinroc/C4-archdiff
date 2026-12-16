import type { ComponentRule, PlannedChangedFile } from '../schemas/index.js';

export function mapFilesWithRules(
  files: Array<{ status: string; path: string }>,
  rules: ComponentRule[]
): {
  changedFiles: PlannedChangedFile[];
  unmappedFiles: string[];
} {
  const compiled = rules.map((r) => ({
    regex: new RegExp(r.pattern),
    components: r.components
  }));

  const changedFiles: PlannedChangedFile[] = [];
  const unmappedFiles: string[] = [];

  for (const file of files) {
    const matched = new Set<string>();
    for (const rule of compiled) {
      if (rule.regex.test(file.path)) {
        for (const comp of rule.components) {
          matched.add(comp);
        }
      }
    }
    const components = Array.from(matched);
    if (components.length === 0) {
      unmappedFiles.push(file.path);
    }
    changedFiles.push({
      status: file.status,
      path: file.path,
      components
    });
  }

  return { changedFiles, unmappedFiles };
}
