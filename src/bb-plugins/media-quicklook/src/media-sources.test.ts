import { describe, expect, test } from 'vitest';
import { mediaKindOf, resolveAttachment, resolveLink, resolveMedia, storageUrl, type ThreadPlace, sameSource, fileAddress, workspacePageUrl } from './media-sources.ts';

const place: ThreadPlace = { threadId: 'thr_demo', projectId: 'proj_demo', environmentId: 'env_demo', root: '/work/demo' };

describe('resolveMedia', () => {
  test('serves a host file through the thread, encoding each segment', () => {
    expect(resolveMedia(place, '/work/demo/my shot#1.png')).toBe('/api/v1/threads/thr_demo/host-files/work/demo/my%20shot%231.png');
    expect(resolveMedia(place, 'file:///work/demo/my%20shot.png')).toBe('/api/v1/threads/thr_demo/host-files/work/demo/my%20shot.png');
  });
  test('resolves relative paths inside the workspace only', () => {
    expect(resolveMedia(place, './shots/a.png')).toBe('/api/v1/threads/thr_demo/host-files/work/demo/shots/a.png');
    expect(resolveMedia(place, '../secret/a.png')).toBeNull();
    expect(resolveMedia({ ...place, root: null }, 'shots/a.png')).toBeNull();
  });
  test('passes web, inline image and same-origin API sources through', () => {
    for (const source of ['https://example.com/a.png', 'data:image/png;base64,AA==', 'blob:https://example.com/1', '/api/v1/threads/thr_demo/host-files/a.png']) {
      expect(resolveMedia(place, source)).toBe(source);
    }
  });
  test('refuses anything that could run', () => {
    expect(resolveMedia(place, 'javascript:alert(1)')).toBeNull();
    expect(resolveMedia(place, 'data:text/html,<script>')).toBeNull();
    expect(resolveMedia(place, 'https://%zz')).toBeNull();
  });
});

describe('resolveLink', () => {
  const file = (path: string) => `/api/v1/threads/thr_demo/host-files/work/demo/${path}`;
  test('unescapes a destination once and drops its query and fragment', () => {
    expect(resolveLink(place, '/work/demo/my%20shot.png?raw=1#top')).toBe(file('my%20shot.png'));
    expect(resolveLink(place, 'shots/a%2520b.png')).toBe(file('shots/a%2520b.png'));
    expect(resolveLink(place, 'file:///work/demo/a%2520b.png#t=1')).toBe(file('a%2520b.png'));
    expect(resolveLink(place, 'shots/100%.png')).toBe(file('shots/100%25.png'));
  });
  test('checks the folder after it unescapes', () => {
    expect(resolveLink(place, '%2e%2e/secret.png')).toBeNull();
  });
  test('leaves web and BB sources whole', () => {
    for (const source of ['https://example.com/a%20b.png?x=1#y', '/api/v1/files/a%20b.png?x=1']) expect(resolveLink(place, source)).toBe(source);
    expect(resolveLink(place, 'data:text/html,<script>')).toBeNull();
    expect(resolveLink(place, 'javascript:alert(1)')).toBeNull();
  });
});

test('an uploaded attachment is read from its project', () => {
  expect(resolveAttachment(place, 'uploads/a b.png')).toBe('/api/v1/projects/proj_demo/attachments/content?path=uploads%2Fa+b.png');
  expect(resolveAttachment(place, '/work/demo/a.png')).toBe('/api/v1/threads/thr_demo/host-files/work/demo/a.png');
  expect(resolveAttachment({ ...place, projectId: null }, 'uploads/a.png')).toBeNull();
});

test('thread storage has its own route and stays inside it', () => {
  expect(storageUrl(place, 'reports/a b.html')).toBe('/api/v1/threads/thr_demo/thread-storage/files/reports/a%20b.html');
  expect(storageUrl(place, '../a.html')).toBeNull();
});

test('knows media by its extension', () => {
  expect(['a.PNG', 'b.webm', 'c.html?x=1', 'd.md', 'png'].map(mediaKindOf)).toEqual(['image', 'video', 'html', null, null]);
});

test('sameSource ignores escaping, fragments and the host of a relative URL', () => {
  expect(sameSource('/a/one%20two(1).png#t=0.001', 'http://localhost/a/one two%281%29.png')).toBe(true);
  expect(sameSource('/a?path=x+y.png', '/a?path=x%20y.png')).toBe(true);
  expect(sameSource('/a?path=x.png', '/a?path=y.png')).toBe(false);
  expect(sameSource('data:image/png;base64,AA', 'data:image/png;base64,AB')).toBe(false);
});

describe('fileAddress', () => {
  const base = 'http://localhost:4000/threads/thr_demo';
  test('knows every route this plugin gives a page', () => {
    for (const url of [storageUrl(place, 'a.html'), workspacePageUrl(place, 'a.html'), resolveLink(place, '/work/demo/a.html')]) {
      expect(url && fileAddress(url, base)).toBe(`http://localhost:4000${url}`);
    }
  });
  test.each([
    'https://example.com/api/v1/threads/thr_demo/host-files/a.html', '//example.com/api/v1/environments/env_demo/files/a.html',
    '/api/v1/threads/thr_demo?view=a.html', '/api/v1/threads/thr_demo/thread-storage/files?view=a.html', '/api/v1/threads/thr_demo/host-files/',
    '/api/v1/threads/thr_demo/host-files/../timeline?view=a.html', '/api/v1/threads/thr_demo/host-files/%2e%2e/timeline?view=a.html',
    '/other?next=/api/v1/threads/thr_demo/host-files/a.html', 'http://',
  ])('is null for %s', url => {
    expect(fileAddress(url, base)).toBeNull();
  });
});
