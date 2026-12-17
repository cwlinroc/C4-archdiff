export type Locale = 'en' | 'zh-TW';

export const DEFAULT_LOCALE: Locale = 'en';
export const LOCALE_COOKIE = 'c4ad_locale';

export interface LocaleOption {
  code: Locale;
  shortLabel: string;
  nativeLabel: string;
  htmlLang: string;
  dateLocale: string;
}

export const LOCALES: readonly LocaleOption[] = [
  {
    code: 'en',
    shortLabel: 'EN',
    nativeLabel: 'English',
    htmlLang: 'en',
    dateLocale: 'en-US'
  },
  {
    code: 'zh-TW',
    shortLabel: '繁中',
    nativeLabel: '繁體中文',
    htmlLang: 'zh-Hant-TW',
    dateLocale: 'zh-TW'
  }
];

export const LOCALE_MAP: Record<Locale, LocaleOption> = Object.fromEntries(
  LOCALES.map((opt) => [opt.code, opt])
) as Record<Locale, LocaleOption>;

export function parseLocale(value: string | null | undefined): Locale {
  return value === 'zh-TW' ? 'zh-TW' : 'en';
}

export interface Messages {
  app: {
    pageTitle: string;
    title: string;
    loading: string;
    modelUnavailable: string;
    staleModelBanner: string;
    unpublishedModelBanner: string;
    activeRunDiagnosticsBanner: (runId: string, count: number) => string;
  };
  language: {
    label: string;
  };
  topbar: {
    pendingIntent: (count: number) => string;
    viewsNavLabel: string;
    highlightChangesOnly: string;
    reposCount: (count: number) => string;
    pendingChangesBadge: string;
    inSyncBadge: string;
  };
  brief: {
    tabBrief: string;
    tabSources: string;
    noReportTitle: string;
    noReportBody: string;
    observedFacts: string;
    inferredImpact: string;
    openQuestions: string;
    evidence: string;
    inspectTargets: string;
    coverageLimits: string;
    sourcesHeading: string;
    docsHeading: string;
    planSyncBtn: string;
    planningBtn: string;
    copyPromptBtn: string;
    copiedPrompt: string;
    activeRunLabel: string;
    activeRunDiagnosticsLabel: string;
    noChangesToPlan: string;
    unmappedFilesCount: (count: number) => string;
  };
  canvas: {
    legendAdded: string;
    legendModified: string;
    legendNeedsIntent: string;
    modeExplorerSvg: string;
    modeNativeLikeC4: string;
    zoomOut: string;
    zoomIn: string;
    fit: string;
    fitDiagram: string;
    loadingWebComponent: string;
    diagramAriaLabel: string;
    sequenceStepFallback: (stepNumber: number) => string;
    sequenceParticipantFallback: string;
    badgeAdded: string;
    badgeModified: string;
    drillDown: string;
  };
  inspector: {
    title: string;
    subtitle: string;
    filterAll: (count: number) => string;
    filterNeedsIntent: (count: number) => string;
    filterDocumented: (count: number) => string;
    statusAdded: string;
    statusModified: string;
    kindEdge: string;
    needsIntentBadge: string;
    needsIntentTooltip: string;
    capturedBadge: string;
    capturedTooltip: string;
    modelFallback: string;
    emptyList: string;
    technicalChangeSummary: string;
    businessReason: string;
    edit: string;
    reasonPlaceholder: string;
    cancel: string;
    saving: string;
    saveRationale: string;
    recordedMeta: (updatedBy: string, formattedDate: string) => string;
    savedFeedback: string;
    saveFailedFallback: string;
    emptyDetail: string;
  };
}

const en: Messages = {
  app: {
    pageTitle: 'C4-archdiff Explorer',
    title: 'C4-archdiff Explorer',
    loading: 'Loading architecture workspace...',
    modelUnavailable: 'No verified diagram is available.',
    staleModelBanner: 'Model validation failed; showing last published diagram.',
    unpublishedModelBanner: 'Working model has unpublished edits; showing last published diagram.',
    activeRunDiagnosticsBanner: (runId, count) =>
      `Active run ${runId} has ${count} check diagnostic(s)`
  },
  language: {
    label: 'Interface language'
  },
  topbar: {
    pendingIntent: (count) => `${count} pending intent`,
    viewsNavLabel: 'Architecture views',
    highlightChangesOnly: 'Highlight Changes Only',
    reposCount: (count) => `${count} ${count === 1 ? 'repo' : 'repos'}`,
    pendingChangesBadge: 'Changes pending',
    inSyncBadge: 'In sync'
  },
  brief: {
    tabBrief: 'Change Brief',
    tabSources: 'Sources & Runs',
    noReportTitle: 'No finished sync brief yet',
    noReportBody: 'Plan a sync from Sources & Runs or via "c4ad sync plan" in your terminal.',
    observedFacts: 'Observed Facts',
    inferredImpact: 'Inferred Impact',
    openQuestions: 'Open Questions',
    evidence: 'Evidence',
    inspectTargets: 'Inspect in Model',
    coverageLimits: 'Coverage & Limits',
    sourcesHeading: 'Linked Repositories',
    docsHeading: 'Context Documents',
    planSyncBtn: 'Plan Sync',
    planningBtn: 'Planning...',
    copyPromptBtn: 'Copy Agent Prompt',
    copiedPrompt: 'Copied!',
    activeRunLabel: 'Active Run',
    activeRunDiagnosticsLabel: 'Check Diagnostics',
    noChangesToPlan: 'All repositories and documents are already in sync.',
    unmappedFilesCount: (count) => `${count} unmapped`
  },
  canvas: {
    legendAdded: '#added',
    legendModified: '#modified',
    legendNeedsIntent: '#needs-intent',
    modeExplorerSvg: 'Explorer SVG',
    modeNativeLikeC4: 'Native LikeC4',
    zoomOut: 'Zoom out',
    zoomIn: 'Zoom in',
    fit: 'Fit',
    fitDiagram: 'Fit diagram',
    loadingWebComponent: 'Loading Native LikeC4 view...',
    diagramAriaLabel: 'Interactive architecture diagram',
    sequenceStepFallback: (stepNumber) => `Step ${stepNumber}`,
    sequenceParticipantFallback: 'participant',
    badgeAdded: '+ADDED',
    badgeModified: '~MOD',
    drillDown: 'Drill down ->'
  },
  inspector: {
    title: 'Change & Intent Inspector',
    subtitle: 'Tagged architectural diffs & rationale overrides',
    filterAll: (count) => `All (${count})`,
    filterNeedsIntent: (count) => `Needs Intent (${count})`,
    filterDocumented: (count) => `Documented (${count})`,
    statusAdded: 'added',
    statusModified: 'modified',
    kindEdge: 'edge',
    needsIntentBadge: 'needs-intent',
    needsIntentTooltip: 'Needs business rationale',
    capturedBadge: 'captured',
    capturedTooltip: 'Rationale recorded',
    modelFallback: 'model',
    emptyList: 'No items match this filter.',
    technicalChangeSummary: 'Technical Change Summary',
    businessReason: 'Business / Architectural Reason',
    edit: 'Edit',
    reasonPlaceholder:
      'Explain why this architectural change was made (e.g., latency goal, security default, hardware support)...',
    cancel: 'Cancel',
    saving: 'Saving...',
    saveRationale: 'Save Rationale',
    recordedMeta: (updatedBy, formattedDate) => `Recorded by ${updatedBy} on ${formattedDate}`,
    savedFeedback: 'Saved to intent-overrides.json',
    saveFailedFallback: 'Failed to save intent',
    emptyDetail:
      'Select an element or relationship from the list, brief, or diagram to inspect its diff and record architectural intent.'
  }
};

const zhTW: Messages = {
  app: {
    pageTitle: 'C4-archdiff 架構探索器',
    title: 'C4-archdiff 架構探索器',
    loading: '正在載入架構工作區...',
    modelUnavailable: '目前沒有可用的已驗證圖表。',
    staleModelBanner: '模型驗證失敗；目前顯示上次已發布的圖表。',
    unpublishedModelBanner: '工作區模型有尚未發布的變更；目前顯示上次已發布的圖表。',
    activeRunDiagnosticsBanner: (runId, count) =>
      `進行中同步 ${runId} 有 ${count} 項檢查診斷`
  },
  language: {
    label: '介面語言'
  },
  topbar: {
    pendingIntent: (count) => `${count} 項待補意圖`,
    viewsNavLabel: '架構檢視',
    highlightChangesOnly: '僅標示變更',
    reposCount: (count) => `${count} 個儲存庫`,
    pendingChangesBadge: '有待同步變更',
    inSyncBadge: '已同步'
  },
  brief: {
    tabBrief: '變更簡報',
    tabSources: '來源與同步',
    noReportTitle: '尚無已完成的同步簡報',
    noReportBody: '請在「來源與同步」分頁或在終端機執行 "c4ad sync plan" 來規劃同步。',
    observedFacts: '觀察到的事實',
    inferredImpact: '推論影響',
    openQuestions: '待釐清問題',
    evidence: '證據來源',
    inspectTargets: '在模型中檢視',
    coverageLimits: '涵蓋範圍與限制',
    sourcesHeading: '已連結儲存庫',
    docsHeading: '設計文件',
    planSyncBtn: '規劃同步',
    planningBtn: '規劃中...',
    copyPromptBtn: '複製代理提示詞',
    copiedPrompt: '已複製！',
    activeRunLabel: '進行中同步',
    activeRunDiagnosticsLabel: '檢查診斷',
    noChangesToPlan: '所有儲存庫與文件皆已同步。',
    unmappedFilesCount: (count) => `${count} 未對應`
  },
  canvas: {
    legendAdded: '#added 新增',
    legendModified: '#modified 修改',
    legendNeedsIntent: '#needs-intent 待補意圖',
    modeExplorerSvg: '探索器 SVG',
    modeNativeLikeC4: '原生 LikeC4',
    zoomOut: '縮小',
    zoomIn: '放大',
    fit: '符合視窗',
    fitDiagram: '調整至符合畫面',
    loadingWebComponent: '正在載入原生 LikeC4 檢視...',
    diagramAriaLabel: '互動式架構圖表',
    sequenceStepFallback: (stepNumber) => `步驟 ${stepNumber}`,
    sequenceParticipantFallback: '參與者',
    badgeAdded: '+新增',
    badgeModified: '~修改',
    drillDown: '深入檢視 ->'
  },
  inspector: {
    title: '變更與意圖檢視器',
    subtitle: '架構差異標記與人工意圖覆寫',
    filterAll: (count) => `全部 (${count})`,
    filterNeedsIntent: (count) => `待補意圖 (${count})`,
    filterDocumented: (count) => `已記錄 (${count})`,
    statusAdded: '新增',
    statusModified: '修改',
    kindEdge: '關聯',
    needsIntentBadge: '待補意圖',
    needsIntentTooltip: '需要填寫業務或架構理由',
    capturedBadge: '已記錄',
    capturedTooltip: '已記錄理由',
    modelFallback: '模型',
    emptyList: '沒有符合此篩選條件的項目。',
    technicalChangeSummary: '技術變更摘要',
    businessReason: '業務／架構理由',
    edit: '編輯',
    reasonPlaceholder: '請說明進行此架構變更的原因（例如：延遲目標、安全預設值、硬體支援）...',
    cancel: '取消',
    saving: '儲存中...',
    saveRationale: '儲存理由',
    recordedMeta: (updatedBy, formattedDate) => `由 ${updatedBy} 記錄於 ${formattedDate}`,
    savedFeedback: '已儲存至 intent-overrides.json',
    saveFailedFallback: '無法儲存架構意圖',
    emptyDetail: '請從清單、簡報或圖表中選擇一個元素或關聯，以檢視其差異並記錄架構意圖。'
  }
};

export const MESSAGES: Record<Locale, Messages> = {
  en,
  'zh-TW': zhTW
};
