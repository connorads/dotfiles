import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import type { ThreadDocument, ThreadSummary, ThreadTurn } from '../core/domain.ts';
import type { ThreadSourcePort } from '../ports.ts';

const MAX_TIMELINE_PAGES = 200;

type TimelinePageResponse = Extract<
  Awaited<ReturnType<PluginBbSdk['threads']['timeline']>>,
  { rows: readonly unknown[] }
>;
type TimelineRowItem = TimelinePageResponse['rows'][number];

function resolveThreadTitle(title: string | null, titleFallback: string | null): string {
  const primary = title?.trim();
  if (primary !== undefined && primary.length > 0) {
    return primary;
  }
  const fallback = titleFallback?.trim();
  if (fallback !== undefined && fallback.length > 0) {
    return fallback;
  }
  return 'Untitled thread';
}

function collectTurnsFromRows(
  rows: readonly TimelineRowItem[],
  turnsBySeq: Map<number, ThreadTurn>,
): void {
  for (const row of rows) {
    if (row.kind === 'conversation') {
      const text = row.text.trim();
      if (text.length === 0) {
        continue;
      }
      turnsBySeq.set(row.messageSeq, {
        role: row.role,
        text,
        messageSeq: row.messageSeq,
        createdAt: row.createdAt,
      });
      continue;
    }

    if (row.kind === 'turn' && row.children !== null && row.children.length > 0) {
      collectTurnsFromRows(row.children, turnsBySeq);
    }
  }
}

export function createBbThreadSource(getSdk: () => PluginBbSdk): ThreadSourcePort {
  let projectNamesCache = new Map<string, string>();
  let projectsLoaded = false;

  const refreshProjectNames = async (): Promise<Map<string, string>> => {
    const projects = await getSdk().projects.list({ includePersonal: true });
    const next = new Map<string, string>();
    for (const project of projects) {
      next.set(project.id, project.name);
    }
    projectNamesCache = next;
    projectsLoaded = true;
    return next;
  };

  const resolveProjectName = async (projectId: string): Promise<string> => {
    if (!projectsLoaded) {
      await refreshProjectNames();
    }
    const cached = projectNamesCache.get(projectId);
    if (cached !== undefined) {
      return cached;
    }
    await refreshProjectNames();
    return projectNamesCache.get(projectId) ?? projectId;
  };

  const fetchTimelineTurns = async (threadId: string): Promise<ThreadTurn[]> => {
    const sdk = getSdk();
    const turnsBySeq = new Map<number, ThreadTurn>();
    const seenCursors = new Set<string>();
    let cursor: { anchorId: string; anchorSeq: number } | null = null;

    for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES; pageIndex += 1) {
      const response: TimelinePageResponse =
        cursor === null
          ? await sdk.threads.timeline({
              threadId,
              deferContent: false,
              includeNestedRows: true,
            })
          : await sdk.threads.timeline({
              threadId,
              beforeAnchorSeq: cursor.anchorSeq,
              beforeAnchorId: cursor.anchorId,
              deferContent: false,
              includeNestedRows: true,
            });

      collectTurnsFromRows(response.rows, turnsBySeq);

      const olderCursor = response.timelinePage.olderCursor;
      if (olderCursor === null) {
        break;
      }

      const cursorKey = `${olderCursor.anchorSeq}:${olderCursor.anchorId}`;
      if (seenCursors.has(cursorKey)) {
        break;
      }
      seenCursors.add(cursorKey);
      cursor = olderCursor;
    }

    const turns = Array.from(turnsBySeq.values());
    turns.sort((left, right) => left.messageSeq - right.messageSeq);
    return turns;
  };

  const loadThreadDocument = async (summary: ThreadSummary): Promise<ThreadDocument | null> => {
    try {
      const turns = await fetchTimelineTurns(summary.threadId);
      const bodyText = turns.map((turn) => turn.text).join('\n\n');
      return {
        ...summary,
        turns,
        bodyText,
      };
    } catch {
      return null;
    }
  };

  return {
    async listProjects() {
      const projects = await getSdk().projects.list({ includePersonal: true });
      const next = new Map<string, string>();
      const result: Array<{ id: string; name: string }> = [];
      for (const project of projects) {
        next.set(project.id, project.name);
        result.push({ id: project.id, name: project.name });
      }
      projectNamesCache = next;
      projectsLoaded = true;
      return result;
    },

    async listVisibleThreadSummaries({ archived, limit, offset }) {
      const sdk = getSdk();
      if (!projectsLoaded) {
        await refreshProjectNames();
      }
      const rows = await sdk.threads.list({
        archived,
        limit,
        offset,
        includeHidden: false,
      });

      const summaries: ThreadSummary[] = [];
      for (const row of rows) {
        if (row.visibility !== 'visible' || row.deletedAt !== null) {
          continue;
        }
        const projectName = await resolveProjectName(row.projectId);
        summaries.push({
          threadId: row.id,
          projectId: row.projectId,
          projectName,
          title: resolveThreadTitle(row.title, row.titleFallback),
          archivedAt: row.archivedAt,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        });
      }

      summaries.sort((left, right) => right.updatedAt - left.updatedAt);
      return summaries;
    },

    loadThreadDocument,

    async getThreadDocument(threadId) {
      let thread: Awaited<ReturnType<PluginBbSdk['threads']['get']>>;
      try {
        thread = await getSdk().threads.get({ threadId });
      } catch {
        return null;
      }

      if (thread.visibility !== 'visible' || thread.deletedAt !== null) {
        return null;
      }

      const projectName = await resolveProjectName(thread.projectId);
      const summary: ThreadSummary = {
        threadId: thread.id,
        projectId: thread.projectId,
        projectName,
        title: resolveThreadTitle(thread.title, thread.titleFallback),
        archivedAt: thread.archivedAt,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      };

      return loadThreadDocument(summary);
    },
  };
}
