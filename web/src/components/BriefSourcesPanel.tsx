import { useState } from 'react';
import type { ChangeBrief, EvidenceRef, WorkspaceStatus } from '../../../src/schemas/index';
import { useI18n } from '../lib/i18n/context';
import './BriefSourcesPanel.css';

interface BriefSourcesPanelProps {
  status: WorkspaceStatus;
  reports: ChangeBrief[];
  selectedReportId: string | null;
  onSelectReport: (runId: string) => void;
  onFocusModelId: (modelId: string) => void;
  onPlanSync: () => Promise<{ noOp: boolean; reason?: string }>;
}

function formatEvidence(ev: EvidenceRef): string {
  if (ev.kind === 'commit') return `${ev.repo}@${ev.sha.slice(0, 7)}`;
  if (ev.kind === 'file') return `${ev.repo}@${ev.sha.slice(0, 7)}:${ev.path}${ev.lines ? `#L${ev.lines}` : ''}`;
  return `${ev.path}@${ev.sha256.slice(0, 8)}`;
}

export function BriefSourcesPanel({
  status,
  reports,
  selectedReportId,
  onSelectReport,
  onFocusModelId,
  onPlanSync
}: BriefSourcesPanelProps) {
  const { messages: m, formatDate } = useI18n();
  const [tab, setTab] = useState<'brief' | 'sources'>('brief');
  const [planning, setPlanning] = useState(false);
  const [planMessage, setPlanMessage] = useState<string | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const activeReport =
    reports.find((r) => r.runId === selectedReportId) ?? reports[0] ?? null;

  async function handlePlanClick() {
    setPlanning(true);
    setPlanMessage(null);
    try {
      const res = await onPlanSync();
      if (res.noOp) {
        setPlanMessage(res.reason ?? m.brief.noChangesToPlan);
      }
    } catch (err) {
      setPlanMessage(err instanceof Error ? err.message : 'Failed to plan sync');
    } finally {
      setPlanning(false);
    }
  }

  async function handleCopyPrompt(prompt: string) {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      // Clipboard may be unavailable in insecure contexts
    }
  }

  return (
    <aside className="brief-panel">
      <div className="brief-tabs">
        <button
          type="button"
          className={tab === 'brief' ? 'active' : undefined}
          onClick={() => setTab('brief')}
        >
          {m.brief.tabBrief}
        </button>
        <button
          type="button"
          className={tab === 'sources' ? 'active' : undefined}
          onClick={() => setTab('sources')}
        >
          {m.brief.tabSources}
        </button>
      </div>

      {tab === 'brief' ? (
        <div className="brief-scroll">
          {reports.length > 1 && (
            <div className="report-selector">
              {reports.map((r) => (
                <button
                  key={r.runId}
                  type="button"
                  className={`run-chip${r.runId === activeReport?.runId ? ' active' : ''}`}
                  onClick={() => onSelectReport(r.runId)}
                >
                  {r.runId} ({r.kind})
                </button>
              ))}
            </div>
          )}

          {activeReport ? (
            <div className="brief-content">
              <div className="brief-meta">
                <span className="run-badge">{activeReport.runId}</span>
                <span className="kind-badge">{activeReport.kind}</span>
                <span className="date-text">{formatDate(activeReport.generatedAt)}</span>
              </div>

              <h2 className="brief-headline">{activeReport.headline}</h2>
              <p className="brief-summary">{activeReport.summary}</p>

              <div className="outcomes-row">
                {activeReport.inputOutcomes.map((o) => (
                  <div key={`${o.inputType}:${o.id}`} className={`outcome-pill ${o.status}`}>
                    <strong>{o.id}</strong>: {o.status}
                  </div>
                ))}
              </div>

              <div className="findings-list">
                {activeReport.findings.map((finding) => (
                  <div key={finding.id} className="finding-card">
                    <div className="finding-header">
                      <span className="finding-kind">{finding.kind}</span>
                      <h3>{finding.title}</h3>
                    </div>

                    <div className="finding-section">
                      <div className="section-label">{m.brief.observedFacts}</div>
                      <ul>
                        {finding.observedFacts.map((fact, idx) => (
                          <li key={idx}>{fact}</li>
                        ))}
                      </ul>
                    </div>

                    {finding.inferredImpact.length > 0 && (
                      <div className="finding-section">
                        <div className="section-label">{m.brief.inferredImpact}</div>
                        <ul>
                          {finding.inferredImpact.map((imp, idx) => (
                            <li key={idx}>{imp}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {finding.openQuestions.length > 0 && (
                      <div className="finding-section">
                        <div className="section-label">{m.brief.openQuestions}</div>
                        <ul>
                          {finding.openQuestions.map((q, idx) => (
                            <li key={idx}>{q}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {finding.affectedModelIds.length > 0 && (
                      <div className="finding-section">
                        <div className="section-label">{m.brief.inspectTargets}</div>
                        <div className="chip-row">
                          {finding.affectedModelIds.map((id) => (
                            <button
                              key={id}
                              type="button"
                              className="model-link-chip"
                              onClick={() => onFocusModelId(id)}
                            >
                              {id}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="finding-section">
                      <div className="section-label">{m.brief.evidence}</div>
                      <div className="chip-row">
                        {finding.evidence.map((ev, idx) => (
                          <code key={idx} className="evidence-chip" title={ev.note}>
                            {formatEvidence(ev)}
                          </code>
                        ))}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {activeReport.coverage.limits.length > 0 && (
                <div className="coverage-box">
                  <div className="section-label">{m.brief.coverageLimits}</div>
                  <ul>
                    {activeReport.coverage.limits.map((lim, idx) => (
                      <li key={idx}>{lim}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <div className="brief-empty">
              <h3>{m.brief.noReportTitle}</h3>
              <p>{m.brief.noReportBody}</p>
            </div>
          )}
        </div>
      ) : (
        <div className="brief-scroll">
          <div className="sources-actions">
            <button
              type="button"
              className="plan-btn"
              onClick={handlePlanClick}
              disabled={planning}
            >
              {planning ? m.brief.planningBtn : m.brief.planSyncBtn}
            </button>
            {planMessage && <div className="plan-msg">{planMessage}</div>}
          </div>

          {status.activeRun && (
            <div className="active-run-box">
              <div className="active-run-head">
                <span>{m.brief.activeRunLabel}: {status.activeRun.plan.runId}</span>
                <span className="run-state-pill">{status.activeRun.state.status}</span>
              </div>
              {status.activeRun.state.diagnostics.length > 0 && (
                <div className="active-run-diags">
                  <div className="section-label">{m.brief.activeRunDiagnosticsLabel}</div>
                  {status.activeRun.state.diagnostics.map((d, idx) => (
                    <div key={`${d.code}-${idx}`} className="active-run-diag-item">
                      <code>{d.code}</code>
                      <span>{d.message}</span>
                    </div>
                  ))}
                </div>
              )}
              <pre className="prompt-preview">{status.activeRun.plan.prompt}</pre>
              <button
                type="button"
                className="copy-btn"
                onClick={() => handleCopyPrompt(status.activeRun!.plan.prompt)}
              >
                {copiedPrompt ? m.brief.copiedPrompt : m.brief.copyPromptBtn}
              </button>
            </div>
          )}

          <div className="sources-section">
            <div className="section-label">{m.brief.sourcesHeading}</div>
            {status.repos.map((r) => (
              <div key={r.alias} className="source-card">
                <div className="source-top">
                  <strong>{r.alias}</strong>
                  <span className={`state-tag ${r.state}`}>{r.state}</span>
                </div>
                <div className="source-meta">
                  <code>{r.lastSyncedSha ? r.lastSyncedSha.slice(0, 7) : 'none'}</code>
                  <span>-&gt;</span>
                  <code>{r.targetSha ? r.targetSha.slice(0, 7) : r.configuredRef}</code>
                  {r.unmappedFilesCount > 0 && (
                    <span className="unmapped-tag">{m.brief.unmappedFilesCount(r.unmappedFilesCount)}</span>
                  )}
                </div>
                {r.localHeadBehindUpstream > 0 && r.upstreamRef && (
                  <div className="upstream-note">
                    HEAD behind {r.upstreamRef} by {r.localHeadBehindUpstream} commit(s)
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="sources-section">
            <div className="section-label">{m.brief.docsHeading}</div>
            {status.docs.length === 0 ? (
              <div className="empty-docs">(none)</div>
            ) : (
              status.docs.map((d) => (
                <div key={d.path} className="source-card">
                  <div className="source-top">
                    <code>{d.path}</code>
                    <span className={`state-tag ${d.status}`}>{d.status}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
