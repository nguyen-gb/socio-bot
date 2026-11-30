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
  if (urls.length > 100) throw new Error('Mỗi campaign tối đa 100 nhóm. Hãy chọn bớt hoặc chia thành nhiều campaign.');
  return urls;
}
