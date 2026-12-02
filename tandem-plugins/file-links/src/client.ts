import type { Context } from '@deepseek-ai/cordis';
import type { ChatFileMentions } from '@deepseek-ai/dsh-client-ui-chat/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'workspace.file-links': 'open' }
}
import { fileResource, parseInlineFile } from './paths.js';

declare module '@deepseek-ai/cordis' {
  interface Context { chatPathMentions: ChatFileMentions }
}
export const inject = ['sidebarRight', 'sessions', 'locale'];
export function apply(ctx: Context) {
  ctx.effect(() => ctx.locale.register('workspace.file-links', {
    zh: { open: '预览文件：{path}' },
    en: { open: 'Preview file: {path}' },
  }));
  const t = ctx.locale.bind('workspace.file-links');
  const mentions: ChatFileMentions = {
    forClosing(_owner, sessionId) {
      // The viewed Session must still exist. Never fall back to the globally
      // active Session when rendering a historical or nested conversation.
      if (!ctx.sessions.list.getSnapshot().byId[sessionId]) return undefined;
      return {
        resolve(value: string) {
          const target = parseInlineFile(value);
          if (!target) return undefined;
          return {
            label: t('open', { path: value }),
            title: target.path,
            open: () => ctx.sidebarRight.openResourceIn(sessionId, fileResource(sessionId, target.path),
              target.line === undefined ? {} : { params: { line: target.line } }),
          };
        },
      };
    },
  };
  ctx.provide('chatPathMentions', mentions);
}
