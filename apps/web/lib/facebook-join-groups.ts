import { facebookGroupId, facebookGroupLabel } from './facebook-group-label';

export interface JoinSourceGroup {
  accountId: string;
  groupUrl: string;
  groupName?: string | null;
  account: { id: string; username?: string };
}
export interface JoinGroupValues {
  joinSource?: 'MANUAL' | 'SYNCED';
  joinSourceAccountIds?: string[];
  joinSelectedGroupUrls?: string[];
  groupUrls?: string;
}

function canonicalUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new Error('Nhập link nhóm Facebook HTTPS hợp lệ, không phải link bài viết.'); }
  const match = /^\/groups\/([a-zA-Z0-9._-]+)\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || !['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(url.hostname)
    || url.username || url.password || url.port || !match || ['feed', 'joins', 'discover', 'create'].includes(match[1]!)) {
    throw new Error('Nhập link nhóm Facebook HTTPS hợp lệ, không phải link bài viết.');
  }
  return `https://www.facebook.com/groups/${match[1]}/`;
}

export function joinGroupOptions(groups: JoinSourceGroup[], sourceIds: string[]) {
  const sources = new Set(sourceIds);
  const inventory = new Map<string, { name: string; profiles: Map<string, string> }>();
  for (const group of groups) {
    if (!sources.has(group.accountId)) continue;
    let url: string;
    try { url = canonicalUrl(group.groupUrl); } catch { continue; }
    const name = facebookGroupLabel(group);
    const entry = inventory.get(url) ?? { name, profiles: new Map<string, string>() };
    if (entry.name === facebookGroupId(url)) entry.name = name;
    entry.profiles.set(group.accountId, group.account.username ?? group.accountId);
    inventory.set(url, entry);
  }
  return [...inventory].map(([value, entry]) => ({ value, label: `${entry.name} (${entry.profiles.size} profile nguồn)`,
    searchText: `${entry.name} ${value} ${[...entry.profiles.values()].join(' ')}`.toLocaleLowerCase(), title: value }))
    .sort((a, b) => a.label.localeCompare(b.label, 'vi'));
}

export const JOIN_GROUPS_MAX = 100;

export interface JoinGroupChunk {
  index: number;
  start: number;
  end: number;
  label: string;
  urls: string[];
}

export function joinGroupChunks(
  options: ReadonlyArray<{ value: string }>,
  chunkSize = JOIN_GROUPS_MAX,
): JoinGroupChunk[] {
  if (!options.length || chunkSize < 1) return [];
  const chunks: JoinGroupChunk[] = [];
  for (let offset = 0; offset < options.length; offset += chunkSize) {
    const slice = options.slice(offset, offset + chunkSize);
    const index = chunks.length + 1;
    const start = offset + 1;
    const end = offset + slice.length;
    chunks.push({
      index,
      start,
      end,
      label: `Phần ${index} (${start}–${end})`,
      urls: slice.map(option => option.value),
    });
  }
  return chunks;
}

export function matchingJoinGroupChunkIndex(
  selectedUrls: readonly string[] | undefined,
  chunks: readonly JoinGroupChunk[],
): number | undefined {
  if (!selectedUrls?.length) return undefined;
  const selected = new Set(selectedUrls);
  for (const chunk of chunks) {
    if (selected.size === chunk.urls.length && chunk.urls.every(url => selected.has(url))) {
      return chunk.index;
    }
  }
  return undefined;
}

export function resolveJoinGroupUrls(values: JoinGroupValues, groups: JoinSourceGroup[]): string[] {
  let urls: string[];
  if (values.joinSource === 'SYNCED') {
    if (!values.joinSourceAccountIds?.length) throw new Error('Chọn ít nhất một profile nguồn.');
    const available = new Set(joinGroupOptions(groups, values.joinSourceAccountIds).map(option => option.value));
    urls = [...new Set(values.joinSelectedGroupUrls ?? [])];
    if (urls.some(url => !available.has(url))) throw new Error('Một số nhóm không còn thuộc profile nguồn đã chọn. Hãy chọn lại nhóm.');
  } else {
    urls = [...new Set((values.groupUrls ?? '').split(/\r?\n/).map(url => url.trim()).filter(Boolean).map(canonicalUrl))];
  }
  if (!urls.length) throw new Error('Chọn hoặc nhập ít nhất một nhóm.');
  if (urls.length > JOIN_GROUPS_MAX) throw new Error(`Mỗi campaign tối đa ${JOIN_GROUPS_MAX} nhóm. Hãy chọn bớt hoặc chia thành nhiều campaign.`);
  return urls;
}
